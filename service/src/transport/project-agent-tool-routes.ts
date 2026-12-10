/** ADR-346: the project's blocked servers and one Task's calls to the agents' own servers. Only the local human session reads or changes them. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { PROJECT_AGENT_TOOL_LIMITS, ProjectAgentToolsError } from "../domain/index.js";
import type { ProjectAgentToolsView as ProjectAgentToolsWire, TaskAgentToolCallsView as TaskAgentToolCallsWire } from "@orchestra/schemas/wire/agent-tools";
import type { AuthenticatedSubject } from "./auth.js";

/** The service-side views the routes publish with their bounds. */
export interface ProjectAgentToolRouteDependencies {
  view(projectId: string): Promise<Omit<ProjectAgentToolsWire, "limits">>;
  update(projectId: string, command: { readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string;
    readonly expectedVersion: number; readonly blocked: unknown }): Promise<Omit<ProjectAgentToolsWire, "limits">>;
  taskCalls(projectId: string, workItemId: string): Promise<TaskAgentToolCallsWire>;
  /** Local human session for a registered project. */
  authorize(subject: AuthenticatedSubject, projectId: string): boolean | Promise<boolean>;
}

/** Register the agent tool routes. */
export function registerProjectAgentToolRoutes(server: FastifyInstance, dependencies: ProjectAgentToolRouteDependencies): void {
  /** Agent endpoint credentials never read or change which servers the human allows. */
  const project = async (request: FastifyRequest, extra: readonly string[] = []): Promise<Record<string, string>> => {
    const params = object(request.params);
    if (Object.keys(params).some(key => key !== "projectId" && !extra.includes(key))) throw invalid();
    for (const key of ["projectId", ...extra]) if (!identifier(params[key])) throw invalid();
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, params["projectId"] as string)) {
      throw failure("AGENT_TOOLS_NOT_FOUND", 404);
    }
    return params as Record<string, string>;
  };
  /** The view with the bounds the editor shows. */
  const withLimits = (view: Omit<ProjectAgentToolsWire, "limits">): ProjectAgentToolsWire => ({ ...view,
    limits: { blocked: PROJECT_AGENT_TOOL_LIMITS.blocked, name: PROJECT_AGENT_TOOL_LIMITS.name } });
  server.get("/projects/:projectId/agent-tools", async (request) => {
    const { projectId } = await project(request);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return withLimits(await dependencies.view(projectId!));
  });
  server.put("/projects/:projectId/agent-tools", async (request) => {
    const { projectId } = await project(request);
    const body = object(request.body);
    if (Object.keys(body).some(key => !["expectedVersion", "idempotencyKey", "blocked"].includes(key))) throw invalid();
    if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0) throw invalid();
    try {
      return withLimits(await dependencies.update(projectId!, { subjectId: request.orchestraAuth.subjectId,
        correlationId: request.orchestraCorrelationId, idempotencyKey: replayKey(request, body),
        expectedVersion: Number(body["expectedVersion"]), blocked: body["blocked"] }));
    } catch (error) {
      // A refused list names its reason; the person's edits stay in their own form.
      if (error instanceof ProjectAgentToolsError) throw failure(error.code, 400);
      throw error;
    }
  });
  server.get("/projects/:projectId/tasks/:workItemId/agent-tool-calls", async (request) => {
    const { projectId, workItemId } = await project(request, ["workItemId"]);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return dependencies.taskCalls(projectId!, workItemId!);
  });
}

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** A bounded identifier. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** Typed request failure. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

/** Malformed requests are client errors. */
function invalid(): Error {
  return failure("AGENT_TOOLS_REQUEST_INVALID", 400);
}
