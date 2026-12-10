/** Human interruption of one addressed runtime attempt through project authorization. Accepting an interrupt does not change the Task lifecycle or choose recovery. */
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { AgentAttemptControlPort } from "../ports/index.js";

export interface AgentAttemptControlRouteDependencies {
  readonly controls: AgentAttemptControlPort;
  readonly authorizer: {
    authorize(input: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
    }): Promise<boolean>;
  };
}

/** UI-120/151: exact active-turn interruption; no Jira or recovery mutation. */
export function registerAgentAttemptControlRoutes(
  server: FastifyInstance,
  dependencies: AgentAttemptControlRouteDependencies,
): void {
  server.post(
    "/projects/:projectId/agents/:agentId/attempt-commands",

    async (request, reply) => {
      const params = record(request.params);
      exactKeys(params, ["projectId", "agentId"]);
      const projectId = identifier(params["projectId"]);
      const agentId = identifier(params["agentId"]);
      await authorize(request, dependencies, projectId);

      const body = record(request.body);
      exactKeys(body, [
        "action",
        "agentAttemptId",
        "expectedVersion",
        "idempotencyKey",
      ]);
      if (body["action"] !== "interrupt" || body["expectedVersion"] !== 1) {
        throw invalid();
      }
      const control = await dependencies.controls.interrupt({
        tenantId: request.orchestraAuth.tenantId,
        projectId,
        agentId,
        agentAttemptId: identifier(body["agentAttemptId"]),
        expectedVersion: 1,
        idempotencyKey: identifier(body["idempotencyKey"]),
      });
      await reply.code(202).send({ accepted: true, control });
    },
  );
}

/** Hide attempts outside the caller’s authorized project with the same not-found response. */
async function authorize(
  request: FastifyRequest,
  dependencies: AgentAttemptControlRouteDependencies,
  projectId: string,
): Promise<void> {
  const allowed = await dependencies.authorizer.authorize({
    tenantId: request.orchestraAuth.tenantId,
    subjectId: request.orchestraAuth.subjectId,
    projectId,
  });
  if (!allowed) {
    throw Object.assign(new Error("AGENT_ATTEMPT_NOT_FOUND"), {
      statusCode: 404,
    });
  }
}

/** Require object command/path envelopes before extracting attempt coordinates. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid();
  }
  return value as Record<string, unknown>;
}

/** Reject both missing and extra fields so interruption targets remain explicit. */
function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) {
    throw invalid();
  }
}

/** Validate bounded project, agent, attempt and replay identifiers without accepting paths. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value)
  ) {
    throw invalid();
  }
  return value;
}

/** Return the stable invalid-attempt-command code for unsupported actions or malformed inputs. */
function invalid(): Error {
  return Object.assign(new Error("AGENT_ATTEMPT_COMMAND_INVALID"), {
    statusCode: 400,
    orchestraReasonCode: "AGENT_ATTEMPT_COMMAND_INVALID",
  });
}
