/** Only a local human in the owning project can answer native prompts or change its project consent settings. */
import type { FastifyInstance } from "fastify";
import { isToolPermissionDecision, isToolPermissionId, type ProjectToolAutoApproval, type ProjectToolPermission, type ToolPermissionDecision,
  type ProjectDecisionInbox, type ProjectToolApproval, type ToolPermissionReceipt } from "@orchestra/schemas/wire/tool-permissions";
import type { AuthenticatedSubject } from "./auth.js";

interface ProjectConsent {
  read(projectId: string): Promise<ProjectToolApproval | undefined>;
  set(projectId: string, subjectId: string,
    command: { enabled: boolean; expectedVersion: number; idempotencyKey: string }): Promise<ProjectToolApproval>;
}

interface ToolPermissionRoutes {
  readonly decisionInbox?: (tenantId: string, projectId: string) => Promise<ProjectDecisionInbox>;
  readonly projectApproval?: ProjectConsent;
  readonly managerTakeover?: ProjectConsent;
  readonly authorize: (subject: AuthenticatedSubject, projectId: string) => boolean | Promise<boolean>;
  readonly list: (tenantId: string, projectId: string) => Promise<readonly ProjectToolPermission[]>;
  readonly decide: (tenantId: string, projectId: string, permissionId: string,
    decision: ToolPermissionDecision) => Promise<ToolPermissionReceipt>;
  readonly autoApprovals: (tenantId: string, projectId: string) => readonly ProjectToolAutoApproval[];
  readonly stopAutoApproval: (tenantId: string, projectId: string, permissionId: string) => ToolPermissionReceipt;
}

/** Register authenticated project decisions. The route binds each setting to its own consent store. */
export function registerToolPermissionRoutes(server: FastifyInstance, dependencies: ToolPermissionRoutes): void {
  if (dependencies.decisionInbox) {
    const read = dependencies.decisionInbox;
    server.get<{ Params: { projectId: string } }>("/projects/:projectId/decision-inbox", async (request, reply) => {
      const { projectId } = request.params;
      if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
        throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
      }
      reply.header("Cache-Control", "no-store");
      return read(request.orchestraAuth.tenantId, projectId);
    });
  }
  const path = "/projects/:projectId/tool-permissions";
  server.get<{ Params: { projectId: string }; Querystring: { includeAutoApprovals?: string } }>(path, async (request, reply) => {
    const { projectId } = request.params;
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
    }
    reply.header("Cache-Control", "no-store");
    const { tenantId } = request.orchestraAuth;
    const requests = await dependencies.list(tenantId, projectId);
    if (request.query.includeAutoApprovals !== "1") return requests;
    const projectApproval = await dependencies.projectApproval?.read(projectId);
    return { requests, autoApprovals: dependencies.autoApprovals(tenantId, projectId),
      ...(projectApproval === undefined ? {} : { projectApproval }) };
  });
  const takeover = "/projects/:projectId/manager-takeover";
  server.get<{ Params: { projectId: string } }>(takeover, async (request, reply) => {
    const { projectId } = request.params;
    if (request.orchestraAuth.method !== "localSession" || !dependencies.managerTakeover ||
        !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
    }
    reply.header("Cache-Control", "no-store");
    return await dependencies.managerTakeover.read(projectId) ?? { enabled: false, version: 0 };
  });
  // The client never chooses a subject, tenant or grant purpose in the request body.
  for (const [route, consent] of [[path + "/project-approval", dependencies.projectApproval], [takeover, dependencies.managerTakeover]] as const) {
    server.post<{ Params: { projectId: string } }>(route, { bodyLimit: 1024 }, async (request, reply) => {
      const { projectId } = request.params;
      if (request.orchestraAuth.method !== "localSession" || !consent ||
          !await dependencies.authorize(request.orchestraAuth, projectId)) {
        throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
      }
      const body = request.body as { enabled?: unknown; expectedVersion?: unknown } | undefined;
      const idempotencyKey = request.headers["idempotency-key"];
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 2 ||
          typeof body.enabled !== "boolean" || typeof body.expectedVersion !== "number" ||
          !Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 0 || !isToolPermissionId(idempotencyKey)) {
        throw failure("TOOL_PERMISSION_DECISION_INVALID", 400);
      }
      reply.header("Cache-Control", "no-store");
      return consent.set(projectId, request.orchestraAuth.subjectId,
        { enabled: body.enabled, expectedVersion: body.expectedVersion, idempotencyKey });
    });
  }
  server.post<{ Params: { projectId: string; permissionId: string } }>(
    path + "/:permissionId/decision", { bodyLimit: 1024 }, async (request, reply) => {
      const { projectId, permissionId } = request.params;
      if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
        throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
      }
      const body = request.body as { decision?: unknown } | null | undefined;
      if (!body || typeof body !== "object" || Object.keys(body).length !== 1 || !isToolPermissionDecision(body.decision) ||
          !isToolPermissionId(permissionId) || request.headers["idempotency-key"] !== permissionId) {
        throw failure("TOOL_PERMISSION_DECISION_INVALID", 400);
      }
      reply.header("Cache-Control", "no-store");
      const status = await dependencies.decide(request.orchestraAuth.tenantId, projectId, permissionId, body.decision);
      return { status };
    });
  server.post<{ Params: { projectId: string; permissionId: string } }>(
    path + "/:permissionId/auto-approval/stop", { bodyLimit: 1024 }, async (request, reply) => {
      const { projectId, permissionId } = request.params;
      if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
        throw failure("TOOL_PERMISSION_PROJECT_NOT_FOUND", 404);
      }
      if (!isToolPermissionId(permissionId) || request.headers["idempotency-key"] !== permissionId || request.body !== undefined) {
        throw failure("TOOL_PERMISSION_DECISION_INVALID", 400);
      }
      reply.header("Cache-Control", "no-store");
      return { status: dependencies.stopAutoApproval(request.orchestraAuth.tenantId, projectId, permissionId) };
    });
}

function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { orchestraReasonCode: code, statusCode });
}
