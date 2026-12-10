/** Persist exact Task-attempt bindings to admitted remote lease routes. Revocation is retained and does not silently authorize a replacement route for the same binding. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type {
  AgentTaskBinding,
} from "../../domain/index.js";
import type {
  RemoteAgentBackendAuthorityPort,
  RemoteAgentBackendRoute,
} from "../../ports/index.js";

const SCHEMA_VERSION = "orchestra.remote-agent-route-authority.v1";
const MAX_BYTES = 4 * 1024 * 1024;

interface RouteRecord {
  readonly binding: AgentTaskBinding;
  readonly route: RemoteAgentBackendRoute;
  readonly state: "active" | "revoked";
  readonly registeredAt: string;
  readonly revokedAt: string | null;
}

interface RouteDocument {
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly records: readonly RouteRecord[];
}

/** Identify route-authority storage and admission failures by a stable error message. */
export class FileRemoteAgentRouteAuthorityError extends Error {
  override readonly name = "FileRemoteAgentRouteAuthorityError";
}

/** Durable exact binding->Lease route authority shared by origin and worker roles. */
export class FileRemoteAgentRouteAuthority
  implements RemoteAgentBackendAuthorityPort
{
  readonly #path: string;
  #queue: Promise<unknown> = Promise.resolve();

  /** Bind the authority document to a configured nonempty path. */
  constructor(path: string) {
    if (!path.trim()) throw new FileRemoteAgentRouteAuthorityError("REMOTE_ROUTE_AUTHORITY_PATH_INVALID");
    this.#path = path;
  }

  /** Validate and persist a new active binding; accept the same active route as duplicate and reject changed or revoked bindings. */
  async register(input: {
    readonly binding: AgentTaskBinding;
    readonly route: RemoteAgentBackendRoute;
    readonly registeredAt: string;
  }): Promise<"saved" | "duplicate" | "conflict"> {
    return this.#exclusive(async () => {
      validateBinding(input.binding);
      validateRoute(input.route);
      if (!Number.isFinite(Date.parse(input.registeredAt))) fail("REMOTE_ROUTE_AUTHORITY_TIME_INVALID");
      const document = await this.#read();
      const index = document.records.findIndex(({ binding }) => sameBinding(binding, input.binding));
      const prior = index < 0 ? undefined : document.records[index]!;
      if (prior !== undefined) {
        if (sameRoute(prior.route, input.route) && prior.state === "active") return "duplicate";
        return "conflict";
      }
      await this.#write({
        ...document,
        records: [
          ...document.records,
          {
            binding: structuredClone(input.binding),
            route: structuredClone(input.route),
            state: "active",
            registeredAt: input.registeredAt,
            revokedAt: null,
          },
        ],
      });
      return "saved";
    });
  }

  /** Return a cloned route only when the exact Task binding is active and its capability matches the request. */
  async authorize(input: Parameters<RemoteAgentBackendAuthorityPort["authorize"]>[0]): Promise<RemoteAgentBackendRoute> {
    const document = await this.#read();
    const record = document.records.find(
      ({ binding }) => sameBinding(binding, input.binding),
    );
    if (
      record === undefined ||
      record.state !== "active" ||
      record.route.capabilityId !== input.capabilityId
    ) fail("REMOTE_ROUTE_NOT_AUTHORIZED");
    return structuredClone(record.route);
  }

  /** Check whether this exact serialized route still has an active authority record. */
  async authorizeRoute(route: RemoteAgentBackendRoute): Promise<"authorized" | "revoked"> {
    const document = await this.#read();
    return document.records.some(
      (record) => record.state === "active" && sameRoute(record.route, route),
    )
      ? "authorized"
      : "revoked";
  }

  /** Retain the binding with revoked state and timestamp; return absent when no binding was registered. */
  async revoke(input: {
    readonly binding: AgentTaskBinding;
    readonly revokedAt: string;
  }): Promise<"revoked" | "absent"> {
    return this.#exclusive(async () => {
      const document = await this.#read();
      const index = document.records.findIndex(
        ({ binding }) => sameBinding(binding, input.binding),
      );
      if (index < 0) return "absent";
      const records = [...document.records];
      records[index] = {
        ...records[index]!,
        state: "revoked",
        revokedAt: input.revokedAt,
      };
      await this.#write({ ...document, records });
      return "revoked";
    });
  }

  /** Serialize mutations within this authority instance, allowing later work after a failed mutation. */
  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation, operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Read bounded route records and validate their bindings, route coordinates, states and timestamps; absence yields an empty document. */
  async #read(): Promise<RouteDocument> {
    try {
      const bytes = await readFile(this.#path);
      if (bytes.byteLength > MAX_BYTES) fail("REMOTE_ROUTE_AUTHORITY_BOUNDS");
      const value: unknown = JSON.parse(bytes.toString("utf8"));
      if (
        !isRecord(value) ||
        value.schemaVersion !== SCHEMA_VERSION ||
        !Array.isArray(value.records) ||
        value.records.length > 2_048
      ) fail("REMOTE_ROUTE_AUTHORITY_INVALID");
      const records = value.records.map((candidate) => {
        if (!isRecord(candidate) || !isRecord(candidate.binding) || !isRecord(candidate.route)) {
          fail("REMOTE_ROUTE_AUTHORITY_INVALID");
        }
        const record = candidate as unknown as RouteRecord;
        validateBinding(record.binding);
        validateRoute(record.route);
        if (
          !["active", "revoked"].includes(record.state) ||
          !Number.isFinite(Date.parse(record.registeredAt)) ||
          (record.revokedAt !== null && !Number.isFinite(Date.parse(record.revokedAt)))
        ) fail("REMOTE_ROUTE_AUTHORITY_INVALID");
        return structuredClone(record);
      });
      return { schemaVersion: SCHEMA_VERSION, records };
    } catch (error) {
      if (
        isRecord(error) &&
        error.code === "ENOENT"
      ) return { schemaVersion: SCHEMA_VERSION, records: [] };
      if (error instanceof FileRemoteAgentRouteAuthorityError) throw error;
      fail("REMOTE_ROUTE_AUTHORITY_INVALID");
    }
  }

  /** Bound serialized authority bytes and replace the document using a unique temporary file. */
  async #write(document: RouteDocument): Promise<void> {
    const bytes = Buffer.from(JSON.stringify(document), "utf8");
    if (bytes.byteLength > MAX_BYTES) fail("REMOTE_ROUTE_AUTHORITY_BOUNDS");
    await mkdir(dirname(this.#path), { recursive: true });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporary, this.#path);
  }
}

/** Compare all tenant, project, Task, attempt and work-receipt coordinates that identify execution authority. */
function sameBinding(left: AgentTaskBinding, right: AgentTaskBinding): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.projectId === right.projectId &&
    left.taskId === right.taskId &&
    left.attemptId === right.attemptId &&
    left.workReceiptId === right.workReceiptId
  );
}

/** Require exact JSON serialization equality for lease-route identity, including property order. */
function sameRoute(left: RemoteAgentBackendRoute, right: RemoteAgentBackendRoute): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Require every coordinate of the Task-attempt authority binding to be nonempty. */
function validateBinding(binding: AgentTaskBinding): void {
  if (
    !binding.tenantId?.trim() ||
    !binding.projectId?.trim() ||
    !binding.taskId?.trim() ||
    !binding.attemptId?.trim() ||
    !binding.workReceiptId?.trim()
  ) fail("REMOTE_ROUTE_BINDING_INVALID");
}

/** Validate required route coordinates, a positive lease generation and prefixed context/configuration digests. */
function validateRoute(route: RemoteAgentBackendRoute): void {
  if (
    !route.organizationId?.trim() ||
    !route.projectId?.trim() ||
    !route.workerNodeId?.trim() ||
    !route.workerPeerId?.trim() ||
    !route.runtimeId?.trim() ||
    !route.leaseId?.trim() ||
    !Number.isSafeInteger(route.leaseGeneration) ||
    route.leaseGeneration < 1 ||
    !route.contextGrantSha256?.startsWith("sha256:") ||
    !route.capabilityId?.trim() ||
    !route.runtimeConfigurationSha256?.startsWith("sha256:")
  ) fail("REMOTE_ROUTE_INVALID");
}

/** Recognize record-shaped values before reading stored authority fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return route-authority failures as stable typed errors. */
function fail(code: string): never {
  throw new FileRemoteAgentRouteAuthorityError(code);
}
