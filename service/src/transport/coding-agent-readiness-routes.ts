/** HTTP access to cached coding-runtime readiness and explicit refresh. Runtime discovery details remain behind the redacted readiness port. */
import type { FastifyInstance } from "fastify";
import type { CodingAgentReadinessPort } from "../ports/index.js";

/**
 * Authenticated, redacted readiness projection for the built-in subscription agents.
 * The server authentication hook runs before both routes; no path or command output is
 * present in the port's public observation shape (ADR-066 §4).
 */
export function registerCodingAgentReadinessRoutes(
  server: FastifyInstance,
  readiness: CodingAgentReadinessPort,
): void {
  server.get("/runtime/coding-agents", async (_request, reply) => {
    await reply.send({ runtimes: readiness.snapshot(), discovering: readiness.discovering?.() ?? readiness.starting?.("codex-cli") ?? false });
  });
  server.post("/runtime/coding-agents/refresh", async (_request, reply) => {
    await reply.send({ runtimes: await readiness.refresh() });
  });
}
