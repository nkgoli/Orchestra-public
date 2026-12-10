/** Human cancellation of one queued chat input; active runtime and Task controls remain separate. */
import type { FastifyInstance } from "fastify";
import type { AgentInputDelivery } from "@orchestra/schemas/wire";
import type { AuthenticatedSubject } from "./auth.js";
import type { AgentAttemptControlRouteDependencies } from "./agent-attempt-control-routes.js";

export interface AgentInputControlRouteDependencies {
  readonly authorizer: AgentAttemptControlRouteDependencies["authorizer"];
  cancel(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
    readonly authority: AuthenticatedSubject;
  }): Promise<AgentInputDelivery>;
}

/** Version-fenced, idempotent queued-input commands require authenticated human project authority. */
export function registerAgentInputControlRoutes(server: FastifyInstance, dependencies: AgentInputControlRouteDependencies): void {
  server.post("/projects/:projectId/agent-inputs/:messageId/commands", async (request, reply) => {
    if (request.orchestraAuth.method !== "localSession" && request.orchestraAuth.method !== "oidc") {
      throw Object.assign(new Error("AGENT_INPUT_HUMAN_AUTHORITY_REQUIRED"), { statusCode: 403, orchestraReasonCode: "AGENT_INPUT_HUMAN_AUTHORITY_REQUIRED" });
    }
    const params = record(request.params);
    exactKeys(params, ["projectId", "messageId"]);
    const projectId = identifier(params["projectId"]);
    if (!await dependencies.authorizer.authorize({ tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId, projectId })) {
      throw Object.assign(new Error("AGENT_INPUT_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "AGENT_INPUT_NOT_FOUND" });
    }
    const body = record(request.body);
    exactKeys(body, ["action", "expectedVersion", "idempotencyKey"]);
    if (body["action"] !== "cancel" || !Number.isSafeInteger(body["expectedVersion"]) || (body["expectedVersion"] as number) < 1) throw invalid();
    const input = await dependencies.cancel({ tenantId: request.orchestraAuth.tenantId, projectId,
      sourceMessageId: identifier(params["messageId"]), expectedVersion: body["expectedVersion"] as number,
      idempotencyKey: identifier(body["idempotencyKey"]), authority: request.orchestraAuth });
    await reply.header("Cache-Control", "no-store").code(202).send({ accepted: true, input });
  });
}

/** Require object envelopes before extracting cancellation coordinates. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Cancellation never accepts redirect instructions or a different active runtime target. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length || keys.some((key, index) => key !== wanted[index])) throw invalid();
}

/** Bound opaque project, message and mutation identities without accepting paths. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Keep malformed command errors stable and free of supplied content. */
function invalid(): Error {
  return Object.assign(new Error("AGENT_INPUT_COMMAND_INVALID"), { statusCode: 400, orchestraReasonCode: "AGENT_INPUT_COMMAND_INVALID" });
}
