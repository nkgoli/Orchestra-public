/** Human-controlled remote-worker enrollment, discovery and sharing settings. The administration port owns pairing validation and trust changes; HTTP routes expose bounded projections. */
import type { FastifyInstance } from "fastify";
import type { AuthenticatedSubject } from "./auth.js";

export interface RemoteWorkerRuntimeProjection {
  readonly runtimeId: string;
  readonly capabilityId: string;
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly configuredModel: string | null;
  readonly version: string | null;
}

export interface RemoteWorkerProjection {
  readonly nodeId: string;
  readonly displayName: string;
  readonly enrollmentStatus: string;
  readonly connectionState: string;
  readonly runtimeProfiles: readonly RemoteWorkerRuntimeProjection[];
  readonly lastConnectedAt: string | null;
}

export interface NearbyRemoteWorkerProjection {
  readonly discoveryId: string;
  readonly displayName: string;
  readonly address: string;
  readonly lastSeenAt: string;
}

export interface NearbyRemoteWorkerScanProjection {
  readonly localDiscoveryId: string;
  readonly nearby: readonly NearbyRemoteWorkerProjection[];
}

export interface RemoteSharingProfileProjection extends RemoteWorkerRuntimeProjection {
  readonly qualificationStatus:
    | "qualificationRequired"
    | "qualified"
    | "failed"
    | "stale";
  readonly reasonCode: string | null;
  readonly evaluatedAt: string | null;
  readonly expiresAt: string | null;
}

export interface RemoteWorkerAdministrationPort {
  pairingCode(advertiseHost?: string): Promise<string>;
  importAndApprove(pairingCode: string): Promise<RemoteWorkerProjection>;
  listWorkers(): Promise<readonly RemoteWorkerProjection[]>;
  sharingProfiles(): Promise<readonly RemoteSharingProfileProjection[]>;
  scanNearbyWorkers(): Promise<NearbyRemoteWorkerScanProjection>;
  revoke(nodeId: string): Promise<void>;
  stopSharing(): Promise<void>;
}

export interface RemoteWorkerRouteAuthorizer {
  authorize(subject: AuthenticatedSubject): boolean;
}

/**
 * Human-only enrollment surface for Phase 9. Pairing changes trust and is never an
 * agent command; authenticated local UI intent is required for every mutation.
 */
export function registerRemoteWorkerRoutes(
  server: FastifyInstance,
  workers: RemoteWorkerAdministrationPort,
  authorizer: RemoteWorkerRouteAuthorizer,
): void {

  /** Apply the injected enrollment authorizer to every route and conceal denied settings access. */
  const humanOnly = async (request: { readonly orchestraAuth: AuthenticatedSubject }): Promise<void> => {
    if (!authorizer.authorize(request.orchestraAuth)) throw http("RESOURCE_NOT_FOUND", 404);
  };

  server.get("/runtime/remote-workers", { preHandler: humanOnly }, async (_request, reply) => {
    await reply.send({ workers: await workers.listWorkers() });
  });

  server.get("/runtime/remote-workers/sharing-profiles", { preHandler: humanOnly }, async (_request, reply) => {
    await reply.send({ profiles: await workers.sharingProfiles() });
  });

  server.post("/runtime/remote-workers/nearby-scan", { preHandler: humanOnly }, async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, []);
    try {
      await reply.send(await workers.scanNearbyWorkers());
    } catch (error) {
      throw mapped(error);
    }
  });

  server.post("/runtime/remote-workers/pairing-code", { preHandler: humanOnly }, async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["advertiseHost"]);
    const advertiseHost = body["advertiseHost"];
    // Bounded at the boundary like every other field here. validateHost still enforces
    // per-label DNS syntax downstream; this stops an unbounded string reaching it at all.
    if (
      advertiseHost !== null &&
      (typeof advertiseHost !== "string" ||
        advertiseHost.length === 0 ||
        advertiseHost.length > 253)
    ) {
      throw invalid();
    }
    try {
      await reply.send({
        pairingCode: await workers.pairingCode(advertiseHost ?? undefined),
      });
    } catch (error) {
      throw mapped(error);
    }
  });

  server.post("/runtime/remote-workers/enroll", { preHandler: humanOnly }, async (request, reply) => {
    const body = object(request.body);
    exactKeys(body, ["pairingCode"]);
    const pairingCode = body["pairingCode"];
    if (typeof pairingCode !== "string" || pairingCode.length < 16 || pairingCode.length > 512 * 1024) {
      throw invalid();
    }
    try {
      await reply.code(201).send({ worker: await workers.importAndApprove(pairingCode) });
    } catch (error) {
      throw mapped(error);
    }
  });

  server.post("/runtime/remote-workers/:nodeId/revoke", { preHandler: humanOnly }, async (request, reply) => {
    const params = object(request.params);
    exactKeys(params, ["nodeId"]);
    const nodeId = params["nodeId"];
    if (typeof nodeId !== "string" || !/^worker:[A-Za-z0-9-]{1,128}$/u.test(nodeId)) {
      throw invalid();
    }
    try {
      await workers.revoke(nodeId);
      await reply.code(204).send();
    } catch (error) {
      throw mapped(error);
    }
  });

  server.post("/runtime/remote-workers/stop-sharing", { preHandler: humanOnly }, async (_request, reply) => {
    try {
      await workers.stopSharing();
      await reply.code(204).send();
    } catch (error) {
      throw mapped(error);
    }
  });
}

/** Require object enrollment bodies and worker path coordinates. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Reject missing or extra fields for the selected pairing/discovery operation. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    throw invalid();
  }
}

/** Classify remote-worker reason families as missing, conflicting, invalid or unavailable; preserve unrecognized Error failures. */
function mapped(error: unknown): Error {
  const code = error instanceof Error ? error.message : "REMOTE_WORKER_REQUEST_FAILED";
  if (code.includes("NOT_FOUND")) return http(code, 404);
  if (code.includes("EXPIRED") || code.includes("CONFLICT") || code.includes("CHANGED")) {
    return http(code, 409);
  }
  if (code.includes("INVALID") || code.includes("MISMATCH") || code.includes("BOUNDS")) {
    return http(code, 400);
  }
  if (
    code.includes("NOT_READY") ||
    code.includes("UNAVAILABLE") ||
    code.includes("NO_AVAILABLE") ||
    code.includes("NO_QUALIFIED")
  ) {
    return http(code, 503);
  }
  return error instanceof Error ? error : http(code, 500);
}

/** Return the stable malformed-worker-request error. */
function invalid(): Error {
  return http("REMOTE_WORKER_REQUEST_INVALID", 400);
}

/** Attach the selected status and reason code for the shared transport error mapper. */
function http(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}
