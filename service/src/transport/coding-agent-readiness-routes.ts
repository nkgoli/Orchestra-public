/** HTTP access to cached coding-runtime readiness and explicit refresh. Runtime discovery details remain behind the redacted readiness port. */
import type { FastifyInstance } from "fastify";
import type { CodingAgentReadinessPort } from "../ports/index.js";

/**
 * Authenticated, redacted readiness projection for the built-in subscription agents.
 * The server authentication hook runs before each route; no path or command output is
 * present in the port's public observation shape (ADR-066 §4).
 */
export function registerCodingAgentReadinessRoutes(
  server: FastifyInstance,
  readiness: CodingAgentReadinessPort,
): void {
  server.get("/runtime/coding-agents", async (_request, reply) => {
    await reply.send({ runtimes: readiness.snapshot(), discovering: readiness.discovering?.() ?? readiness.starting?.("codex-cli") ?? false });
  });
  // Reopening the desktop can reuse a service that predates a CLI update. Only
  // recheck installed tools here. A full provider refresh belongs to Settings.
  server.post("/runtime/coding-agents/reconnect", async (request, reply) => {
    if (request.orchestraAuth.method !== "localSession") {
      throw reconnectError("RUNTIME_RECONNECT_AUTHORITY_REQUIRED", 403);
    }
    if (request.body !== undefined) throw reconnectError("RUNTIME_RECONNECT_INVALID", 400);
    await readiness.recheckInstalled?.();
    await reply.code(204).send();
  });
  server.post("/runtime/coding-agents/refresh", async (_request, reply) => {
    await reply.send({ runtimes: await readiness.refresh() });
  });
}

function reconnectError(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { orchestraReasonCode: code, statusCode });
}
