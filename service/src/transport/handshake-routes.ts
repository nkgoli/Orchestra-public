/** Authenticated service identity and explicit compatibility negotiation for clients reconnecting through the rendezvous record. */
import type { FastifyInstance } from "fastify";

/**
 * ADR-021 §6 — the authenticated handshake.
 *
 * Rendezvous presence alone is not health or identity proof. This endpoint is what the
 * shell and renderer call after validating the rendezvous record, and it reports the facts
 * the client needs to negotiate compatibility. The client never guesses a capability from
 * a version string, so capabilities are reported explicitly.
 */
export interface HandshakeIdentity {
  /** Process instance identity; changes on every start (defeats PID reuse). */
  readonly instanceId: string;
  /** Monotonic start generation for this installation. */
  readonly startGeneration: number;
  readonly serviceVersion: string;
  /** The contract version this service prefers to speak. */
  readonly contractVersion: string;
  /** Inclusive range of contract majors this service can serve. */
  readonly supportedContractRange: {
    readonly min: string;
    readonly max: string;
  };
  readonly schema: {
    readonly baseline: string;
    readonly version: string;
  };
  /**
   * Explicit capability flags. Additive: unknown flags are ignored by older clients per
   * the frozen contract rules, and absent flags mean "not available", never "assume yes".
   */
  readonly capabilities: Readonly<Record<string, boolean>>;
}

export interface HandshakeRouteOptions {
  readonly identity: () => HandshakeIdentity | Promise<HandshakeIdentity>;
}

/** Return the current process identity and caller principal without caching across service restarts. Authentication is installed by the server. */
export function registerHandshakeRoutes(
  server: FastifyInstance,
  options: HandshakeRouteOptions,
): void {
  server.get("/handshake", async (request, reply) => {
    const identity = await options.identity();
    // Authenticated: the onRequest hook has already rejected unauthenticated callers, so
    // reaching here means the session is valid. The handshake therefore proves identity,
    // not merely reachability.
    reply.header("cache-control", "no-store");
    return {
      instanceId: identity.instanceId,
      startGeneration: identity.startGeneration,
      serviceVersion: identity.serviceVersion,
      contractVersion: identity.contractVersion,
      supportedContractRange: identity.supportedContractRange,
      schema: identity.schema,
      capabilities: identity.capabilities,
      tenantId: request.orchestraAuth.tenantId,
      subjectId: request.orchestraAuth.subjectId,
      correlationId: request.orchestraCorrelationId,
    };
  });
}
