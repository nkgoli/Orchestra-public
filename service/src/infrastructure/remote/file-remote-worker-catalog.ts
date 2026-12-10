/** Store enrolled worker records and transport coordinates with native-vault references. Initialize invalidates old secret-bearing endpoint records before route restoration; mutations serialize within this catalog instance. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { WorkerNode } from "../../domain/index.js";
import type {
  RemoteWorkerConnectionCredential,
  RemoteWorkerEndpointCatalogPort,
  RemoteWorkerRegistryPort,
} from "../../ports/index.js";

const SCHEMA_VERSION = "orchestra.remote-worker-catalog.v2";
const LEGACY_SCHEMA_VERSION = "orchestra.remote-worker-catalog.v1";
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

interface StoredWorker {
  readonly tenantId: string;
  readonly worker: WorkerNode;
}

type StoredEndpoint = RemoteWorkerConnectionCredential;

interface CatalogDocument {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly workers: readonly StoredWorker[];
  readonly endpoints: readonly StoredEndpoint[];
}

/** Identify invalid catalog state, endpoint metadata or version transitions without echoing their contents. */
export class FileRemoteWorkerCatalogError extends Error {
  override readonly name = "FileRemoteWorkerCatalogError";
}

/**
 * Restart-durable local custody for enrolled WorkerNode truth and its private
 * transport coordinate. Only an opaque native-vault handle is persisted; secret
 * bytes never enter this document or a Worker projection.
 */
export class FileRemoteWorkerCatalog
  implements
    RemoteWorkerRegistryPort,
    RemoteWorkerEndpointCatalogPort
{
  readonly #path: string;
  #queue: Promise<unknown> = Promise.resolve();

  /** Accept an explicit JSON path or derive remote-workers.json beneath the configured catalog root. */
  constructor(rootOrPath: string) {
    if (!rootOrPath.trim()) throw new FileRemoteWorkerCatalogError("REMOTE_WORKER_CATALOG_PATH_INVALID");
    this.#path = rootOrPath.endsWith(".json")
      ? rootOrPath
      : join(rootOrPath, "remote-workers.json");
  }

  /** Rewrite v1 secret-bearing endpoints out of the catalog before route restore. */
  initialize(): Promise<{ readonly invalidatedLegacyEndpoints: number }> {
    return this.#exclusive(async () => {
      const state = await this.#readState();
      if (state.legacyDocument) {
        await this.#write(state.document);
      }
      return { invalidatedLegacyEndpoints: state.invalidatedLegacyEndpoints };
    });
  }

  /** Return a detached worker only for the requested tenant, organization and node. */
  async loadWorker(input: {
    readonly tenantId: string;
    readonly organizationId: string;
    readonly nodeId: string;
  }): Promise<WorkerNode | null> {
    const document = await this.#read();
    const found = document.workers.find(
      ({ tenantId, worker }) =>
        tenantId === input.tenantId &&
        worker.organizationId === input.organizationId &&
        worker.nodeId === input.nodeId,
    );
    return found === undefined ? null : structuredClone(found.worker);
  }

  /** Filter workers by tenant and organization, clone their projections and sort by display name. */
  async listWorkers(input: {
    readonly tenantId: string;
    readonly organizationId: string;
  }): Promise<readonly WorkerNode[]> {
    const document = await this.#read();
    return document.workers
      .filter(
        ({ tenantId, worker }) =>
          tenantId === input.tenantId &&
          worker.organizationId === input.organizationId,
      )
      .map(({ worker }) => structuredClone(worker))
      .sort((left, right) => left.displayName.localeCompare(right.displayName));
  }

  /** Compare the stored organization/node version and persist exactly the next version with the supplied tenant association. */
  saveWorker(input: {
    readonly tenantId: string;
    readonly worker: WorkerNode;
    readonly expectedVersion: number;
  }): Promise<
    | { readonly status: "saved"; readonly version: number }
    | { readonly status: "versionConflict"; readonly actualVersion: number }
  > {
    return this.#exclusive(async () => {
      validateWorker(input.worker);
      const document = await this.#read();
      const index = document.workers.findIndex(
        ({ worker }) =>
          worker.organizationId === input.worker.organizationId &&
          worker.nodeId === input.worker.nodeId,
      );
      const actualVersion = index < 0 ? 0 : document.workers[index]!.worker.version;
      if (actualVersion !== input.expectedVersion) {
        return { status: "versionConflict", actualVersion } as const;
      }
      if (input.worker.version !== input.expectedVersion + 1) {
        throw new FileRemoteWorkerCatalogError("REMOTE_WORKER_VERSION_INVALID");
      }
      const workers = [...document.workers];
      const stored = {
        tenantId: input.tenantId,
        worker: structuredClone(input.worker),
      } satisfies StoredWorker;
      if (index < 0) workers.push(stored);
      else workers[index] = stored;
      await this.#write({ ...document, workers });
      return { status: "saved", version: input.worker.version } as const;
    });
  }

  /** Resolve private transport coordinates for an organization/node separately from the public worker projection. */
  async loadEndpoint(input: {
    readonly organizationId: string;
    readonly nodeId: string;
  }): Promise<RemoteWorkerConnectionCredential | null> {
    const document = await this.#read();
    const endpoint = document.endpoints.find(
      (candidate) =>
        candidate.organizationId === input.organizationId &&
        candidate.nodeId === input.nodeId,
    );
    return endpoint === undefined ? null : decodeEndpoint(endpoint);
  }

  /** Replace endpoint metadata only if its current peer identity matches the expected peer. */
  saveEndpoint(input: {
    readonly endpoint: RemoteWorkerConnectionCredential;
    readonly expectedPeerId: string | null;
  }): Promise<"saved" | "conflict"> {
    return this.#exclusive(async () => {
      validateEndpoint(input.endpoint);
      const document = await this.#read();
      const index = document.endpoints.findIndex(
        (candidate) =>
          candidate.organizationId === input.endpoint.organizationId &&
          candidate.nodeId === input.endpoint.nodeId,
      );
      const current = index < 0 ? undefined : document.endpoints[index]!;
      if ((current?.workerPeerId ?? null) !== input.expectedPeerId) return "conflict";
      const endpoints = [...document.endpoints];
      const stored = encodeEndpoint(input.endpoint);
      if (index < 0) endpoints.push(stored);
      else endpoints[index] = stored;
      await this.#write({ ...document, endpoints });
      return "saved";
    });
  }

  /** Serialize this instance’s catalog mutations and keep the queue usable after failures. */
  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Return the current normalized catalog document without persisting migration by itself. */
  async #read(): Promise<CatalogDocument> {
    return (await this.#readState()).document;
  }

  /** Read a byte-bounded catalog or initialize empty state on absence, retaining whether legacy endpoints need invalidation. */
  async #readState(): Promise<{
    readonly document: CatalogDocument;
    readonly legacyDocument: boolean;
    readonly invalidatedLegacyEndpoints: number;
  }> {
    try {
      const bytes = await readFile(this.#path);
      if (bytes.byteLength > MAX_CATALOG_BYTES) fail("REMOTE_WORKER_CATALOG_BOUNDS");
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      return parseDocument(value);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return {
          document: { schemaVersion: SCHEMA_VERSION, workers: [], endpoints: [] },
          legacyDocument: false,
          invalidatedLegacyEndpoints: 0,
        };
      }
      if (error instanceof FileRemoteWorkerCatalogError) throw error;
      fail("REMOTE_WORKER_CATALOG_INVALID");
    }
  }

  /** Enforce the catalog byte limit and replace the file via a unique private-mode temporary file. */
  async #write(document: CatalogDocument): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(document), "utf8");
    if (bytes.byteLength > MAX_CATALOG_BYTES) fail("REMOTE_WORKER_CATALOG_BOUNDS");
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporary, this.#path);
  }
}

/** Validate catalog shape and entry counts; preserve legacy workers while discarding all legacy endpoint credentials. */
function parseDocument(value: unknown): {
  readonly document: CatalogDocument;
  readonly legacyDocument: boolean;
  readonly invalidatedLegacyEndpoints: number;
} {
  if (
    !isRecord(value) ||
    (value.schemaVersion !== SCHEMA_VERSION &&
      value.schemaVersion !== LEGACY_SCHEMA_VERSION) ||
    !Array.isArray(value.workers) ||
    !Array.isArray(value.endpoints) ||
    value.workers.length > 256 ||
    value.endpoints.length > 256
  ) fail("REMOTE_WORKER_CATALOG_INVALID");
  const workers = parseWorkers(value.workers);
  if (value.schemaVersion === LEGACY_SCHEMA_VERSION) {
    return {
      document: { schemaVersion: SCHEMA_VERSION, workers, endpoints: [] },
      legacyDocument: true,
      invalidatedLegacyEndpoints: value.endpoints.length,
    };
  }
  const endpoints = value.endpoints.map((stored) => {
    if (!isRecord(stored)) fail("REMOTE_WORKER_CATALOG_INVALID");
    const decoded = decodeEndpoint(stored as unknown as StoredEndpoint);
    validateEndpoint(decoded);
    return encodeEndpoint(decoded);
  });
  return {
    document: { schemaVersion: SCHEMA_VERSION, workers, endpoints },
    legacyDocument: false,
    invalidatedLegacyEndpoints: 0,
  };
}

/** Validate tenant and minimum worker identity/version fields before cloning stored projections. */
function parseWorkers(values: readonly unknown[]): StoredWorker[] {
  return values.map((stored) => {
    if (!isRecord(stored) || typeof stored.tenantId !== "string" || !isRecord(stored.worker)) {
      fail("REMOTE_WORKER_CATALOG_INVALID");
    }
    validateWorker(stored.worker as unknown as WorkerNode);
    return {
      tenantId: stored.tenantId,
      worker: structuredClone(stored.worker as unknown as WorkerNode),
    };
  });
}

/** Require node, organization, peer identity and a positive worker version. */
function validateWorker(worker: WorkerNode): void {
  if (
    !worker.nodeId?.trim() ||
    !worker.organizationId?.trim() ||
    !worker.identity?.peerId?.trim() ||
    !Number.isSafeInteger(worker.version) ||
    worker.version < 1
  ) fail("REMOTE_WORKER_CATALOG_INVALID");
}

/** Validate endpoint coordinates, vault UUID references, peer signing metadata, optional runtime profiles and timestamps. */
function validateEndpoint(endpoint: RemoteWorkerConnectionCredential): void {
  if (
    !endpoint.organizationId.trim() ||
    !endpoint.nodeId.trim() ||
    !endpoint.workerPeerId.trim() ||
    !endpoint.originPeerId.trim() ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      endpoint.credentialId,
    ) ||
    !endpoint.host.trim() ||
    !Number.isSafeInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65_535 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      endpoint.credentialRef,
    ) ||
    !Number.isSafeInteger(endpoint.vaultVersion) ||
    endpoint.vaultVersion < 1 ||
    !endpoint.workerSigningPublicKeyId.trim() ||
    !endpoint.workerSigningPublicKeyPem.includes("PUBLIC KEY") ||
    (endpoint.runtimeProfiles !== undefined && (
      endpoint.runtimeProfiles.length > 256 ||
      endpoint.runtimeProfiles.some((profile) =>
        !profile.runtimeId.trim() ||
        !profile.capabilityId.trim() ||
        !profile.runtimeKind.trim() ||
        !profile.displayName.trim() ||
        (profile.configuredModel !== null && !profile.configuredModel.trim()) ||
        (profile.version !== null && !profile.version.trim())
      )
    )) ||
    !Number.isFinite(Date.parse(endpoint.importedAt)) ||
    (endpoint.revokedAt !== null && !Number.isFinite(Date.parse(endpoint.revokedAt)))
  ) fail("REMOTE_WORKER_ENDPOINT_INVALID");
}

/** Clone the credential-reference endpoint for persistence; native secret bytes are outside this type. */
function encodeEndpoint(endpoint: RemoteWorkerConnectionCredential): StoredEndpoint {
  return structuredClone(endpoint);
}

/** Detach stored endpoint metadata before returning it to transport callers. */
function decodeEndpoint(endpoint: StoredEndpoint): RemoteWorkerConnectionCredential {
  return structuredClone(endpoint);
}

/** Reject null and array values where catalog records are required. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throw a stable catalog error at the persistence boundary. */
function fail(code: string): never {
  throw new FileRemoteWorkerCatalogError(code);
}
