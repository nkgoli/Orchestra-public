/** Persist origin-side remote sessions, route bindings and committed event cursors. Operations serialize within one store instance; version checks fence updates against the last persisted record. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

import {
  validateAgentSession,
} from "../../domain/index.js";
import type {
  RemoteAgentBackendRoute,
  RemoteAgentBackendSessionRecord,
  RemoteAgentBackendSessionStorePort,
} from "../../ports/index.js";

const FORMAT = "orchestra.remote-agent-backend-sessions.v1";
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 10_000;

interface PersistedState {
  readonly format: typeof FORMAT;
  readonly records: readonly RemoteAgentBackendSessionRecord[];
}

/** Expose stable session-store refusal codes without embedding stored records in errors. */
export class FileRemoteAgentBackendSessionStoreError extends Error {
  override readonly name = "FileRemoteAgentBackendSessionStoreError";
  readonly code: string;

  /** Preserve the stable failure code as both the error message and typed code property. */
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Restart-durable origin cursor/session state for the remote AgentBackend.
 *
 * The store contains provider-neutral identifiers and event cursors only. Enrollment
 * secrets, prompts, model output, source bytes, and worker endpoints never enter it.
 */
export class FileRemoteAgentBackendSessionStore
  implements RemoteAgentBackendSessionStorePort
{
  readonly #path: string;
  #tail: Promise<void> = Promise.resolve();

  /** Require an absolute store path and defer file reads until an operation needs session state. */
  constructor(path: string) {
    if (!isAbsolute(path)) fail("REMOTE_AGENT_SESSION_STORE_PATH_INVALID");
    this.#path = resolve(path);
  }

  /** Read a cloned session record by its validated provider-neutral session identity. */
  load(sessionId: string): Promise<RemoteAgentBackendSessionRecord | null> {
    return this.#exclusive(async () => {
      validateId(sessionId);
      const state = await this.#read();
      return clone(state.records.find(({ session }) => session.sessionId === sessionId) ?? null);
    });
  }

  /** Find a prior session only when both the request ID and its idempotency key match. */
  loadByRequest(input: {
    readonly requestId: string;
    readonly idempotencyKey: string;
  }): Promise<RemoteAgentBackendSessionRecord | null> {
    return this.#exclusive(async () => {
      validateId(input.requestId);
      validateId(input.idempotencyKey);
      const state = await this.#read();
      return clone(state.records.find((record) =>
        record.requestId === input.requestId &&
        record.requestIdempotencyKey === input.idempotencyKey
      ) ?? null);
    });
  }

  /** Reject conflicting session/request reuse, recognize an exact serialized replay, and enforce record capacity before replacement. */
  create(record: RemoteAgentBackendSessionRecord): Promise<"saved" | "duplicate" | "conflict"> {
    return this.#exclusive(async () => {
      validateRecord(record);
      const state = await this.#read();
      const bySession = state.records.find(({ session }) =>
        session.sessionId === record.session.sessionId
      );
      const byRequest = state.records.find((candidate) =>
        candidate.requestId === record.requestId
      );
      if (bySession !== undefined || byRequest !== undefined) {
        const existing = bySession ?? byRequest!;
        return same(existing, record) ? "duplicate" : "conflict";
      }
      if (state.records.length >= MAX_RECORDS) {
        fail("REMOTE_AGENT_SESSION_STORE_CAPACITY");
      }
      await this.#write({ format: FORMAT, records: [...state.records, clone(record)] });
      return "saved";
    });
  }

  /** Advance exactly one version while preserving request identity and route binding; stale callers receive a version conflict. */
  save(input: {
    readonly record: RemoteAgentBackendSessionRecord;
    readonly expectedVersion: number;
  }): Promise<"saved" | "versionConflict"> {
    return this.#exclusive(async () => {
      validateRecord(input.record);
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
        fail("REMOTE_AGENT_SESSION_EXPECTED_VERSION_INVALID");
      }
      const state = await this.#read();
      const index = state.records.findIndex(({ session }) =>
        session.sessionId === input.record.session.sessionId
      );
      const current = state.records[index];
      if (current === undefined || current.version !== input.expectedVersion) {
        return "versionConflict";
      }
      if (
        input.record.version !== input.expectedVersion + 1 ||
        current.requestId !== input.record.requestId ||
        current.requestIdempotencyKey !== input.record.requestIdempotencyKey ||
        !sameRoute(current.route, input.record.route)
      ) {
        fail("REMOTE_AGENT_SESSION_MUTATION_INVALID");
      }
      const records = [...state.records];
      records[index] = clone(input.record);
      await this.#write({ format: FORMAT, records });
      return "saved";
    });
  }

  /** Load bounded session state, validate each record and reject duplicate session or request identities; absence starts an empty store. */
  async #read(): Promise<PersistedState> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.#path);
    } catch (error) {
      if (isCode(error, "ENOENT")) return { format: FORMAT, records: [] };
      throw error;
    }
    if (bytes.byteLength > MAX_STORE_BYTES) fail("REMOTE_AGENT_SESSION_STORE_BOUNDS");
    try {
      const value = JSON.parse(bytes.toString("utf8")) as unknown;
      if (!isRecord(value) || value["format"] !== FORMAT || !Array.isArray(value["records"])) {
        fail("REMOTE_AGENT_SESSION_STORE_INVALID");
      }
      const records = value["records"] as RemoteAgentBackendSessionRecord[];
      if (records.length > MAX_RECORDS) fail("REMOTE_AGENT_SESSION_STORE_BOUNDS");
      records.forEach(validateRecord);
      const sessionIds = new Set(records.map(({ session }) => session.sessionId));
      const requestIds = new Set(records.map(({ requestId }) => requestId));
      if (sessionIds.size !== records.length || requestIds.size !== records.length) {
        fail("REMOTE_AGENT_SESSION_STORE_INVALID");
      }
      return { format: FORMAT, records: clone(records) };
    } catch (error) {
      if (error instanceof FileRemoteAgentBackendSessionStoreError) throw error;
      return fail("REMOTE_AGENT_SESSION_STORE_INVALID");
    }
  }

  /** Enforce the serialized byte limit and replace the file through a unique create-new temporary path. */
  async #write(state: PersistedState): Promise<void> {
    const bytes = Buffer.from(`${JSON.stringify(state)}\n`, "utf8");
    if (bytes.byteLength > MAX_STORE_BYTES) fail("REMOTE_AGENT_SESSION_STORE_BOUNDS");
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await rename(temporary, this.#path);
  }

  /** Serialize this instance’s reads and writes without carrying a failed operation into subsequent requests. */
  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Validate the session, route, request identities and nonnegative event cursor before persistence or replay. */
function validateRecord(record: RemoteAgentBackendSessionRecord): void {
  if (!isRecord(record)) fail("REMOTE_AGENT_SESSION_RECORD_INVALID");
  validateAgentSession(record.session);
  validateRoute(record.route);
  validateId(record.requestId);
  validateId(record.requestIdempotencyKey);
  if (
    !Number.isSafeInteger(record.lastCommittedEventSequence) ||
    record.lastCommittedEventSequence < 0 ||
    !Number.isSafeInteger(record.version) ||
    record.version < 1
  ) fail("REMOTE_AGENT_SESSION_RECORD_INVALID");
}

/** Require bounded route coordinates and a positive lease generation. */
function validateRoute(route: RemoteAgentBackendRoute): void {
  if (!isRecord(route)) fail("REMOTE_AGENT_SESSION_ROUTE_INVALID");
  for (const key of [
    "organizationId", "projectId", "workerNodeId", "workerPeerId", "runtimeId",
    "leaseId", "contextGrantSha256", "capabilityId", "runtimeConfigurationSha256",
  ] as const) validateId(route[key]);
  if (!Number.isSafeInteger(route.leaseGeneration) || route.leaseGeneration < 1) {
    fail("REMOTE_AGENT_SESSION_ROUTE_INVALID");
  }
}

/** Bound an opaque stored identity and exclude control characters. */
function validateId(value: string): void {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || /[\u0000-\u001f]/u.test(value)) {
    fail("REMOTE_AGENT_SESSION_ID_INVALID");
  }
}

/** Recognize an exact JSON-serialized session-record replay, including property order. */
function same(left: RemoteAgentBackendSessionRecord, right: RemoteAgentBackendSessionRecord): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Compare the serialized route binding exactly rather than treating a changed route as an ordinary cursor update. */
function sameRoute(left: RemoteAgentBackendRoute, right: RemoteAgentBackendRoute): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Detach returned or retained state so callers cannot mutate the store’s in-flight record. */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/** Recognize non-null object records while excluding arrays. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Match Node error codes when distinguishing an absent store from an I/O failure. */
function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** Throw a stable typed session-store refusal. */
function fail(code: string): never {
  throw new FileRemoteAgentBackendSessionStoreError(code);
}
