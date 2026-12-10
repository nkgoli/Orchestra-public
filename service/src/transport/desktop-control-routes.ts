/** Desktop lease commands for the exact authenticated execution attempt. The supervisor owns contention, renewal and release; these routes cannot select another owner. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AgentBridgeTaskPacket, DesktopControlSupervisorPort } from "../ports/index.js";

export interface DesktopControlRouteDependencies {
  readonly supervisor: DesktopControlSupervisorPort;
  readonly executionTask: (subjectId: string) => AgentBridgeTaskPacket;
}

/** One controlling agent per interactive Windows desktop; others queue. */
export function registerDesktopControlRoutes(server: FastifyInstance, dependencies: DesktopControlRouteDependencies): void {

  /** Resolve and verify the attempt packet before accepting any desktop lease command. */
  const agent = async (request: FastifyRequest) => {
    if (request.orchestraAuth.method !== "agentAttempt") throw denied();
    const packet = dependencies.executionTask(request.orchestraAuth.subjectId);
    // The desktop relay authenticates as the attempt's agent-attempt subject, so
    // the exact subject must own the resolved execution packet. Compare against
    // the derived subject, not the bare attempt id (NFR-SEC-001, ADR-113).
    if (request.orchestraAuth.subjectId !== `agent-attempt:${packet.attemptId}`) throw denied();
    return packet;
  };
  for (const operation of ["acquire", "renew", "release"] as const) {
    server.post(`/agent/v1/desktop/lease/${operation}`, async (request, reply) => {
      const packet = await agent(request);
      const body = object(request.body);
      exactKeys(body, operation === "acquire"
        ? ["idempotencyKey"]
        : []);
      const idempotencyKey = operation === "acquire" ? identifier(body["idempotencyKey"]) : "desktop-lease";
      if (request.headers["idempotency-key"] !== idempotencyKey) throw invalid();
      const result = operation === "acquire"
        ? await dependencies.supervisor.acquire({
          attemptId: packet.attemptId,
          agentId: packet.agentId,
          taskTitle: packet.task.workItemKey,
          idempotencyKey,
        })
        : operation === "renew"
          ? await dependencies.supervisor.renew({ attemptId: packet.attemptId })
          : await dependencies.supervisor.release({ attemptId: packet.attemptId });
      await reply.header("Cache-Control", "no-store").send(result);
    });
  }
}

/** Require an object envelope before validating desktop command fields. */
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require precisely the fields for this lease operation, including an empty renew/release body. */
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) throw invalid();
}

/** Validate a bounded acquisition replay key before comparing it with the request header. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Expose malformed desktop commands as a stable, nonretryable request error. */
function invalid(): Error {
  return Object.assign(new Error("DESKTOP_CONTROL_REQUEST_INVALID"), {
    statusCode: 400,
    orchestraReasonCode: "DESKTOP_CONTROL_REQUEST_INVALID",
  });
}

/** Distinguish missing desktop attempt authority from contention or backend availability. */
function denied(): Error {
  return Object.assign(new Error("DESKTOP_CONTROL_AUTHORITY_REQUIRED"), {
    statusCode: 403,
    orchestraReasonCode: "DESKTOP_CONTROL_AUTHORITY_REQUIRED",
  });
}
