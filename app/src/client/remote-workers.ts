/** Manage explicit remote-worker discovery, pairing, enrollment and revocation through the local service; validate remote inventories before exposing capabilities to Settings. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { serviceRequestFailure } from "./service-request-error.js";

/** Runtime and capability identities observed for a remote worker, with nullable model/version metadata. */
export interface RemoteWorkerRuntime {
  readonly runtimeId: string;
  readonly capabilityId: string;
  readonly runtimeKind: string;
  readonly displayName: string;
  readonly configuredModel: string | null;
  readonly version: string | null;
}

/** Separate enrollment and connection state from the worker advertised runtime profiles. */
export interface RemoteWorker {
  readonly nodeId: string;
  readonly displayName: string;
  readonly enrollmentStatus: string;
  readonly connectionState: string;
  readonly runtimeProfiles: readonly RemoteWorkerRuntime[];
  readonly lastConnectedAt: string | null;
}

/** An observed discovery advertisement; proximity alone does not enroll or authorize the worker. */
export interface NearbyRemoteWorker {
  readonly discoveryId: string;
  readonly displayName: string;
  readonly address: string;
  readonly lastSeenAt: string;
}

/** Pair the local discovery identity with the bounded nearby advertisement inventory. */
export interface NearbyRemoteWorkerScan {
  readonly localDiscoveryId: string;
  readonly nearby: readonly NearbyRemoteWorker[];
}

/** Attach qualification state and timestamps to a shareable runtime without deriving qualification locally. */
export interface RemoteSharingProfile extends RemoteWorkerRuntime {
  readonly qualificationStatus:
    | "qualificationRequired"
    | "qualified"
    | "failed"
    | "stale";
  readonly reasonCode: string | null;
  readonly evaluatedAt: string | null;
  readonly expiresAt: string | null;
}

/** Explicit discovery and sharing controls; none select a worker for project execution. */
export interface RemoteWorkerClientPort {
  list(signal?: AbortSignal): Promise<readonly RemoteWorker[]>;
  sharingProfiles(signal?: AbortSignal): Promise<readonly RemoteSharingProfile[]>;
  scanNearby(signal?: AbortSignal): Promise<NearbyRemoteWorkerScan>;
  pairingCode(advertiseHost?: string, signal?: AbortSignal): Promise<string>;
  enroll(pairingCode: string, signal?: AbortSignal): Promise<RemoteWorker>;
  revoke(nodeId: string, signal?: AbortSignal): Promise<void>;
  stopSharing(signal?: AbortSignal): Promise<void>;
}

/** Authenticate local-service requests and parse the remote-worker management contracts. */
export class RemoteWorkerClient implements RemoteWorkerClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Require the IPv4 HTTP loopback bootstrap and minimum-length session credential. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    if (this.#base.protocol !== "http:" || this.#base.hostname !== "127.0.0.1" ||
      bootstrap.sessionAuthorization.length < 16) {
      throw new Error("REMOTE_WORKER_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Validate a bounded worker inventory with unique node identities. */
  async list(signal?: AbortSignal): Promise<readonly RemoteWorker[]> {
    const envelope = record(await this.#request("/runtime/remote-workers", "GET", undefined, signal));
    exactKeys(envelope, ["workers"]);
    if (!Array.isArray(envelope["workers"])) throw invalid();
    if (envelope["workers"].length > 256) throw invalid();
    const workers = envelope["workers"].map(worker);
    if (new Set(workers.map(({ nodeId }) => nodeId)).size !== workers.length) throw invalid();
    return workers;
  }

  /** Read qualified/shareable profile observations and reject duplicate capability identities. */
  async sharingProfiles(signal?: AbortSignal): Promise<readonly RemoteSharingProfile[]> {
    const envelope = record(await this.#request(
      "/runtime/remote-workers/sharing-profiles",
      "GET",
      undefined,
      signal,
    ));
    exactKeys(envelope, ["profiles"]);
    if (!Array.isArray(envelope["profiles"]) || envelope["profiles"].length > 256) {
      throw invalid();
    }
    const profiles = envelope["profiles"].map(sharingProfile);
    if (new Set(profiles.map(({ capabilityId }) => capabilityId)).size !== profiles.length) {
      throw invalid();
    }
    return profiles;
  }

  /** Request discovery explicitly and validate the returned local identity and unique nearby advertisements. */
  async scanNearby(signal?: AbortSignal): Promise<NearbyRemoteWorkerScan> {
    const envelope = record(await this.#request(
      "/runtime/remote-workers/nearby-scan",
      "POST",
      {},
      signal,
    ));
    exactKeys(envelope, ["localDiscoveryId", "nearby"]);
    const localDiscoveryId = discoveryId(envelope["localDiscoveryId"]);
    if (!Array.isArray(envelope["nearby"]) || envelope["nearby"].length > 64) throw invalid();
    const nearby = envelope["nearby"].map(nearbyWorker);
    if (new Set(nearby.map((item) => item.discoveryId)).size !== nearby.length) throw invalid();
    return { localDiscoveryId, nearby };
  }

  /** Request an opaque pairing payload for the optional advertised host, rejecting empty or oversized responses. */
  async pairingCode(advertiseHost?: string, signal?: AbortSignal): Promise<string> {
    const envelope = record(await this.#request(
      "/runtime/remote-workers/pairing-code",
      "POST",
      { advertiseHost: advertiseHost ?? null },
      signal,
    ));
    exactKeys(envelope, ["pairingCode"]);
    const code = envelope["pairingCode"];
    if (typeof code !== "string" || code.length < 16 || code.length > 512 * 1024) throw invalid();
    return code;
  }

  /** Submit the human-provided pairing code and validate the resulting worker record. */
  async enroll(pairingCode: string, signal?: AbortSignal): Promise<RemoteWorker> {
    const envelope = record(await this.#request(
      "/runtime/remote-workers/enroll",
      "POST",
      { pairingCode },
      signal,
    ));
    exactKeys(envelope, ["worker"]);
    return worker(envelope["worker"]);
  }

  /** Request revocation of the exact worker identity; an empty successful response carries no replacement worker. */
  async revoke(nodeId: string, signal?: AbortSignal): Promise<void> {
    await this.#request(
      `/runtime/remote-workers/${encodeURIComponent(nodeId)}/revoke`,
      "POST",
      undefined,
      signal,
      true,
    );
  }

  /** Request that the local host stop sharing without altering project assignments in the client. */
  async stopSharing(signal?: AbortSignal): Promise<void> {
    await this.#request(
      "/runtime/remote-workers/stop-sharing",
      "POST",
      undefined,
      signal,
      true,
    );
  }

  /** Apply session authorization, reject service errors and cap buffered JSON responses at 2 MiB before decoding. */
  async #request(
    path: string,
    method: "GET" | "POST",
    body?: object,
    signal?: AbortSignal,
    empty = false,
  ): Promise<unknown> {
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    });
    if (!response.ok) throw serviceRequestFailure(response, "REMOTE_WORKER_REQUEST_REFUSED");
    if (empty || response.status === 204) return {};
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("REMOTE_WORKER_RESPONSE_TOO_LARGE");
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw invalid();
    }
  }
}

/** Validate exact worker fields, supported lifecycle states, unique capability IDs and optional connection time. */
function worker(value: unknown): RemoteWorker {
  const item = record(value);
  exactKeys(item, [
    "nodeId",
    "displayName",
    "enrollmentStatus",
    "connectionState",
    "runtimeProfiles",
    "lastConnectedAt",
  ]);
  if (!Array.isArray(item["runtimeProfiles"])) throw invalid();
  if (item["runtimeProfiles"].length > 256) throw invalid();
  const lastConnectedAt = item["lastConnectedAt"];
  const nodeId = string(item["nodeId"]);
  const enrollmentStatus = string(item["enrollmentStatus"]);
  const connectionState = string(item["connectionState"]);
  const runtimeProfiles = item["runtimeProfiles"].map(runtime);
  if (
    !/^worker:[A-Za-z0-9-]{1,128}$/u.test(nodeId) ||
    !["discovered", "pendingApproval", "enrolled", "suspended", "revoked"].includes(enrollmentStatus) ||
    !["offline", "online", "degraded"].includes(connectionState) ||
    new Set(runtimeProfiles.map(({ capabilityId }) => capabilityId)).size !== runtimeProfiles.length ||
    (lastConnectedAt !== null && !Number.isFinite(Date.parse(string(lastConnectedAt))))
  ) throw invalid();
  return {
    nodeId,
    displayName: string(item["displayName"]),
    enrollmentStatus,
    connectionState,
    runtimeProfiles,
    lastConnectedAt: lastConnectedAt === null ? null : string(lastConnectedAt),
  };
}

/** Validate the closed runtime descriptor while preserving nullable configured model and version. */
function runtime(value: unknown): RemoteWorkerRuntime {
  const item = record(value);
  exactKeys(item, [
    "runtimeId",
    "capabilityId",
    "runtimeKind",
    "displayName",
    "configuredModel",
    "version",
  ]);
  const configuredModel = item["configuredModel"];
  const version = item["version"];
  return {
    runtimeId: string(item["runtimeId"]),
    capabilityId: string(item["capabilityId"]),
    runtimeKind: string(item["runtimeKind"]),
    displayName: string(item["displayName"]),
    configuredModel: configuredModel === null ? null : string(configuredModel),
    version: version === null ? null : string(version),
  };
}

/** Validate qualification status and optional reason/timestamps separately from the base runtime descriptor. */
function sharingProfile(value: unknown): RemoteSharingProfile {
  const item = record(value);
  exactKeys(item, [
    "runtimeId",
    "capabilityId",
    "runtimeKind",
    "displayName",
    "configuredModel",
    "version",
    "qualificationStatus",
    "reasonCode",
    "evaluatedAt",
    "expiresAt",
  ]);
  const base = runtime(Object.fromEntries(
    Object.entries(item).filter(([key]) => ![
      "qualificationStatus",
      "reasonCode",
      "evaluatedAt",
      "expiresAt",
    ].includes(key)),
  ));
  const qualificationStatus = string(item["qualificationStatus"]);
  const reasonCode = item["reasonCode"];
  const evaluatedAt = item["evaluatedAt"];
  const expiresAt = item["expiresAt"];
  if (
    !["qualificationRequired", "qualified", "failed", "stale"].includes(
      qualificationStatus,
    ) ||
    (reasonCode !== null && !/^[A-Z][A-Z0-9_]{1,127}$/u.test(string(reasonCode))) ||
    (evaluatedAt !== null && !Number.isFinite(Date.parse(string(evaluatedAt)))) ||
    (expiresAt !== null && !Number.isFinite(Date.parse(string(expiresAt))))
  ) throw invalid();
  return {
    ...base,
    qualificationStatus: qualificationStatus as RemoteSharingProfile["qualificationStatus"],
    reasonCode: reasonCode === null ? null : string(reasonCode),
    evaluatedAt: evaluatedAt === null ? null : string(evaluatedAt),
    expiresAt: expiresAt === null ? null : string(expiresAt),
  };
}

/** Validate bounded address text and observation time for one discovery advertisement. */
function nearbyWorker(value: unknown): NearbyRemoteWorker {
  const item = record(value);
  exactKeys(item, ["discoveryId", "displayName", "address", "lastSeenAt"]);
  const lastSeenAt = string(item["lastSeenAt"]);
  const address = string(item["address"]);
  if (address.length > 64 || !Number.isFinite(Date.parse(lastSeenAt))) throw invalid();
  return {
    discoveryId: discoveryId(item["discoveryId"]),
    displayName: string(item["displayName"]),
    address,
    lastSeenAt,
  };
}

/** Require the fixed lowercase 12-hex discovery identifier. */
function discoveryId(value: unknown): string {
  const id = string(value);
  if (!/^[a-f0-9]{12}$/u.test(id)) throw invalid();
  return id;
}

/** Reject scalar, null and array values before parsing remote records. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Admit nonblank, bounded text without NUL characters. */
function string(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length < 1 ||
    value.length > 512 ||
    value.includes("\0")
  ) throw invalid();
  return value;
}

/** Require exactly the fields in the remote record contract, rejecting missing or unexpected data. */
function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length ||
    actual.some((key, index) => key !== wanted[index])
  ) throw invalid();
}

/** Return the shared remote-response contract error without copying remote content. */
function invalid(): Error {
  return new Error("REMOTE_WORKER_RESPONSE_INVALID");
}
