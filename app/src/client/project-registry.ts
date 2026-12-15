/** Transports project lifecycle and team commands over authenticated loopback HTTP. Registry and project versions fence mutations, while creation progress is observed separately. */
import type {
  ProjectRegistryProjection,
  ProjectWorkspaceTeam,
  RegisteredProject,
} from "../core/project-registry.js";
import type { ExecutionFailure } from "@orchestra/schemas/wire/runtime";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { serviceRequestFailure } from "./service-request-error.js";
import { readResponseBytes, serviceRead } from "./service-read.js";
import { parseProjectCreationProgress, type ProjectCreationProgress } from "../core/project-creation-progress.js";
import { watchProjectCreationProgress } from "./project-creation-progress.js";
import { parseProjectTeamPreview, parseWorkspaceTeam } from "@orchestra/schemas/wire/records";

type FetchPort = typeof fetch;

/** Contains the project definition and exact team selected by the caller. */
export interface CreateProjectInput {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly environment: string;
  readonly dataClassification: string;
  readonly definitionSchemaVersion: number;
  readonly team: ProjectWorkspaceTeam;
}

/** Refers to a previously admitted folder selection without sending a raw host path. */
export interface CreateProjectWorkspaceInput {
  readonly selectionId: string;
}

/** Validates registry responses and preserves typed lifecycle failures without choosing recovery or replacing team members. */
export class ProjectRegistryClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: FetchPort;

  /** Requires a plain loopback endpoint and a nonempty, header-safe session credential. */
  constructor(
    bootstrap: ConnectionBootstrap,
    fetchPort: FetchPort = globalThis.fetch.bind(globalThis),
  ) {
    this.#base = loopback(bootstrap.serviceBaseUrl);
    if (
      bootstrap.sessionAuthorization.length < 16 ||
      bootstrap.sessionAuthorization.includes("\r") ||
      bootstrap.sessionAuthorization.includes("\n")
    ) {
      throw new Error("PROJECT_REGISTRY_BOOTSTRAP_INVALID");
    }
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchPort;
  }

  /** Loads the current subject-scoped registry for display and subsequent version-checked commands. */
  async load(signal?: AbortSignal): Promise<ProjectRegistryProjection> {
    return await serviceRead(async readSignal => {
      const value = await this.#request("/projects", "GET", undefined, readSignal);
      return registry(object(value)["registry"]);
    }, "PROJECT_REGISTRY_TRANSPORT_FAILED", signal);
  }

  /** Submits one idempotent creation command and stops its optional progress observer on either success or failure. */
  async create(
    project: CreateProjectInput,
    expectedVersion: number,
    idempotencyKey: string,
    signal?: AbortSignal,
    workspace?: CreateProjectWorkspaceInput,
    onProgress?: (progress: ProjectCreationProgress | null) => void,
    progressSignal?: AbortSignal,
  ): Promise<ProjectRegistryProjection> {
    const stop = onProgress === undefined ? undefined : watchProjectCreationProgress(
      async (progressSignal) => parseProjectCreationProgress(await this.#request(
        `/projects/${encodeURIComponent(identifier(project.id))}/creation-progress/${encodeURIComponent(identifier(idempotencyKey))}`,
        "GET", undefined, progressSignal,
      )), onProgress, progressSignal ?? signal,
    );
    try {
      const value = await this.#request(
        "/projects",
        "POST",
        { project, expectedVersion, idempotencyKey,
          ...(workspace === undefined ? {} : { workspace: { selectionId: identifier(workspace.selectionId) } }) },
        signal,
      );
      return registry(object(value)["registry"]);
    } finally { stop?.(); }
  }

  /** Requests activation of the explicitly selected project through the service lifecycle route. */
  async activate(projectId: string, signal?: AbortSignal): Promise<void> {
    await this.#request(
      `/projects/${encodeURIComponent(identifier(projectId))}/activate`,
      "POST",
      undefined,
      signal,
    );
  }

  /** Opens the admitted folder through service-side project reuse or creation, then verifies the selected project exists in the returned registry. */
  async openFolder(project: CreateProjectInput, workspace: CreateProjectWorkspaceInput, expectedVersion: number, idempotencyKey: string,
    onProgress?: (progress: ProjectCreationProgress | null) => void, signal?: AbortSignal,
  ): Promise<{ readonly registry: ProjectRegistryProjection; readonly project: RegisteredProject; readonly created: boolean }> {
    const stop = onProgress === undefined ? undefined : watchProjectCreationProgress(async (progressSignal) =>
      parseProjectCreationProgress(await this.#request(`/projects/${encodeURIComponent(identifier(project.id))}/creation-progress/${encodeURIComponent(identifier(idempotencyKey))}`,
        "GET", undefined, progressSignal)), onProgress, signal);
    try {
      const value = object(await this.#request("/projects/open-folder", "POST", { project, workspace: { selectionId: identifier(workspace.selectionId) },
        expectedVersion, idempotencyKey }));
      const state = registry(value["registry"]);
      const selected = state.projects.find(entry => entry.id === value["projectId"]);
      if (selected === undefined || typeof value["created"] !== "boolean") throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
      return { registry: state, project: selected, created: value["created"] };
    } finally { stop?.(); }
  }

  /** Reads a bounded folder label for display, rejecting separators and control characters. */
  async readFolder(projectId: string, signal?: AbortSignal): Promise<{ readonly label: string }> {
    const value = object(await this.#request(`/projects/${encodeURIComponent(identifier(projectId))}/folder`, "GET", undefined, signal));
    if (typeof value["label"] !== "string" || value["label"].trim().length === 0 || value["label"].length > 255 || /[\\/\x00-\x1f\x7f]/u.test(value["label"])) throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    return { label: value["label"] };
  }

  /** Requests the service retry operation and validates its count, status and correlated failure evidence. */
  async retryManager(projectId: string, signal?: AbortSignal): Promise<{
    retried: number; status: "completed" | "failed" | "nothingToRetry" | "unknown"; reasonCode?: string; diagnosticId?: string; failure?: ExecutionFailure;
  }> {
    const value = await this.#request(
      `/projects/${encodeURIComponent(identifier(projectId))}/manager/retry`,
      "POST",
      undefined,
      signal,
    );
    const result = object(value);
    const retried = result["retried"];
    if (!Number.isSafeInteger(retried) || (retried as number) < 0) {
      throw new Error("PROJECT_MANAGER_RETRY_RESPONSE_INVALID");
    }
    const status = result["status"] ?? "unknown"; // Older sidecars only return a count.
    const reasonCode = result["reasonCode"];
    const diagnosticId = result["diagnosticId"];
    if (diagnosticId !== undefined && (typeof diagnosticId !== "string" || !/^diagnostic-[A-Za-z0-9-]{1,100}$/u.test(diagnosticId))) {
      throw new Error("PROJECT_MANAGER_RETRY_RESPONSE_INVALID");
    }
    if (!["completed", "failed", "nothingToRetry", "unknown"].includes(String(status)) ||
      (reasonCode !== undefined && (typeof reasonCode !== "string" || !/^[A-Z][A-Z0-9_]{0,127}$/u.test(reasonCode)))) {
      throw new Error("PROJECT_MANAGER_RETRY_RESPONSE_INVALID");
    }
    return { retried: retried as number, status: status as "completed" | "failed" | "nothingToRetry" | "unknown",
      ...(result["failure"] === undefined ? {} : { failure: (await import("@orchestra/schemas/wire/runtime")).parseExecutionFailure(result["failure"]) }),
      ...(reasonCode === undefined ? {} : { reasonCode: reasonCode as string }),
      ...(diagnosticId === undefined ? {} : { diagnosticId: diagnosticId as string }) };
  }

  /** Requests deletion against both the expected project revision and registry version. */
  async delete(
    projectId: string,
    expectedProjectRevision: number,
    expectedVersion: number,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ProjectRegistryProjection> {
    const value = await this.#request(
      `/projects/${encodeURIComponent(identifier(projectId))}`,
      "DELETE",
      {
        expectedProjectRevision,
        expectedVersion,
        idempotencyKey,
      },
      signal,
    );
    return registry(object(value)["registry"]);
  }

  /** Submits an explicit definition import with registry concurrency and idempotency coordinates. */
  async importDefinition(
    projectId: string,
    definition: string,
    expectedVersion: number,
    idempotencyKey: string,
    signal?: AbortSignal,
    team?: ProjectWorkspaceTeam,
  ): Promise<ProjectRegistryProjection> {
    const value = await this.#request(
      "/projects/import",
      "POST",
      { projectId, definition, expectedVersion, idempotencyKey, ...(team === undefined ? {} : { team }) },
      signal,
    );
    return registry(object(value)["registry"]);
  }

  /** Replaces the team with the caller's exact bindings under project and registry version checks. */
  async replaceTeam(
    projectId: string,
    team: ProjectWorkspaceTeam,
    expectedProjectRevision: number,
    expectedVersion: number,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ProjectRegistryProjection> {
    const value = await this.#request(
      `/projects/${encodeURIComponent(identifier(projectId))}/team`,
      "PUT",
      {
        team,
        expectedProjectRevision,
        expectedVersion,
        idempotencyKey,
      },
      signal,
    );
    return registry(object(value)["registry"]);
  }

  /** ADR-328: rename one project at the expected registry version; the service keeps its revision. */
  async rename(
    projectId: string,
    name: string,
    expectedVersion: number,
    idempotencyKey: string,
    signal?: AbortSignal,
  ): Promise<ProjectRegistryProjection> {
    const value = await this.#request(
      `/projects/${encodeURIComponent(identifier(projectId))}/name`,
      "PUT",
      { name, expectedVersion, idempotencyKey: identifier(idempotencyKey) },
      signal,
    );
    return registry(object(value)["registry"]);
  }

  /** Sends one request, preserves cancellation, caps the buffered JSON body and admits only closed error reasons for display. */
  async #request(
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    body: object | undefined,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetch(new URL(path, this.#base), {
        method,
        headers: {
          "x-orchestra-session": this.#session,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal,
      });
    } catch (error: unknown) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new Error("PROJECT_REGISTRY_TRANSPORT_FAILED", { cause: error });
    }
    if ([401, 502, 503, 504].includes(response.status) ||
      (method === "GET" && path === "/projects" && [429, 500].includes(response.status))) {
      void response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_REGISTRY_REQUEST_FAILED");
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > 2 * 1024 * 1024
    ) {
      throw new Error("PROJECT_REGISTRY_RESPONSE_TOO_LARGE");
    }
    const bytes = await readResponseBytes(response, 2 * 1024 * 1024, "PROJECT_REGISTRY_RESPONSE_TOO_LARGE", signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      if (error instanceof Error && error.message === "PROJECT_REGISTRY_RESPONSE_TOO_LARGE") throw error;
      throw new Error("PROJECT_REGISTRY_TRANSPORT_FAILED", { cause: error });
    });
    if (bytes.byteLength > 2 * 1024 * 1024) {
      throw new Error("PROJECT_REGISTRY_RESPONSE_TOO_LARGE");
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
    }
    if (!response.ok) {
      // Only exact creation conflicts are admitted; never relay arbitrary codes,
      // titles or details from an error body into the dialog or diagnostics.
      if ((path === "/projects" || path === "/projects/open-folder") && method === "POST" && response.status === 409 &&
          typeof value === "object" && value !== null) {
        const reason = (value as Record<string, unknown>)["code"];
        if (reason === "PROJECT_GIT_SECRET_MATERIAL" || reason === "PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS") throw serviceRequestFailure(response, reason);
      }
      if (response.status === 409 && typeof value === "object" && value !== null &&
          (value as Record<string, unknown>)["code"] === "PROJECT_TEAM_WORK_ACTIVE") {
        throw serviceRequestFailure(response, "PROJECT_TEAM_WORK_ACTIVE");
      }
      throw serviceRequestFailure(response, "PROJECT_REGISTRY_REQUEST_FAILED");
    }
    return value;
  }
}

/** ADR-353: the registry an import returns, validated exactly as every other registry response. */
export function parseProjectRegistryProjection(value: unknown): ProjectRegistryProjection {
  return registry(value);
}

/** Validates the registry envelope and bounded project collection before returning client state. */
function registry(value: unknown): ProjectRegistryProjection {
  const candidate = object(value);
  const projects = array(candidate["projects"], 1_000).map(project);
  return {
    id: identifier(candidate["id"]),
    tenantId: identifier(candidate["tenantId"]),
    subjectId: identifier(candidate["subjectId"]),
    version: positiveInteger(candidate["version"]),
    projects,
  };
}

/** Validates project metadata and delegates team contracts to shared wire parsers. */
function project(value: unknown): RegisteredProject {
  const candidate = object(value);
  const createdAt = instant(candidate["createdAt"]);
  const updatedAt = instant(candidate["updatedAt"]);
  return {
    id: identifier(candidate["id"]),
    name: text(candidate["name"], 256),
    organization: text(candidate["organization"], 256),
    environment: text(candidate["environment"], 128),
    dataClassification: text(candidate["dataClassification"], 128),
    definitionSchemaVersion: positiveInteger(
      candidate["definitionSchemaVersion"],
    ),
    team: parseWorkspaceTeam(candidate["team"]),
    ...(candidate["teamPreview"] === undefined ? {} : { teamPreview: parseProjectTeamPreview(candidate["teamPreview"]) }),
    revision: positiveInteger(candidate["revision"]),
    createdAt,
    updatedAt,
  };
}

/** Rejects non-loopback URLs, embedded credentials and query or fragment bootstrap data. */
function loopback(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("PROJECT_REGISTRY_BOOTSTRAP_INVALID");
  }
  return url;
}

/** Requires an object before reading a registry response envelope or project entry. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return value as Record<string, unknown>;
}

/** Rejects oversized or non-array collections before mapping project entries. */
function array(value: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return value;
}

/** Restricts registry and route identifiers to the bounded admitted character set. */
function identifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return value;
}

/** Checks display fields for nonblank bounded text without NUL characters. */
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max ||
    value.includes("\0")
  ) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return value;
}

/** Requires positive safe integers for registry, project and definition versions. */
function positiveInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return value as number;
}

/** Checks bounded timestamp text is parseable before exposing it in registry state. */
function instant(value: unknown): string {
  const result = text(value, 64);
  if (Number.isNaN(Date.parse(result))) {
    throw new Error("PROJECT_REGISTRY_RESPONSE_INVALID");
  }
  return result;
}
