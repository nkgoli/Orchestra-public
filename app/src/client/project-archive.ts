/** ADR-353/P10ARCHIVE-01: authenticated client for project export and import. Responses are parsed by the shared wire contract; a refusal names only its typed reason. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import {
  parseProjectArchiveExportReceipt, parseProjectArchiveImportPreview, parseProjectArchiveImportReceipt, parseProjectArchiveReadiness,
  parseProjectStorage, type ProjectStorageCategory, type ProjectStorageView,
  type ProjectArchiveExportReceiptView, type ProjectArchiveImportPreviewView, type ProjectArchiveReadinessView,
} from "@orchestra/schemas/wire/project-archive";
import type { ProjectRegistryProjection } from "../core/project-registry.js";
import { parseProjectRegistryProjection } from "./project-registry.js";
import { serviceRequestFailure } from "./service-request-error.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

/** Loopback HTTP implementation of export readiness, export and the staged import. */
export class ProjectArchiveClient {
  readonly #base: URL;
  readonly #session: string;
  readonly #instanceId: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#instanceId = bootstrap.instanceId;
    this.#fetch = fetchImplementation;
  }

  /** Only totals for one known category leave the local service. */
  async storage(projectId: string, category: ProjectStorageCategory, signal: AbortSignal): Promise<ProjectStorageView> {
    const path = "/projects/" + encodeURIComponent(projectId) + "/storage?category=" + encodeURIComponent(category);
    return parseProjectStorage(await this.#request(path, "GET", undefined, signal), projectId, category);
  }

  /** A queued pass always uses the service's retention and active-work guards. */
  async queueCleanup(projectId: string, idempotencyKey: string = crypto.randomUUID()): Promise<void> {
    const result = await this.#request("/projects/" + encodeURIComponent(projectId) + "/storage/cleanup", "POST",
      { instanceId: this.#instanceId, idempotencyKey });
    if (!result || typeof result !== "object" || !("projectId" in result) || result.projectId !== projectId ||
        !("status" in result) || result.status !== "queued") throw new Error("PROJECT_STORAGE_RESPONSE_INVALID");
  }

  /** What still keeps the project from leaving. */
  async readiness(projectId: string, signal?: AbortSignal): Promise<ProjectArchiveReadinessView> {
    return parseProjectArchiveReadiness(await this.#request(`/projects/${encodeURIComponent(projectId)}/archive/readiness`, "GET", undefined, signal), projectId);
  }

  /** Write the project to the file the native dialog granted; a lost response is replayed under the same key. */
  async exportProject(projectId: string, selectionId: string, idempotencyKey: string = crypto.randomUUID()): Promise<ProjectArchiveExportReceiptView> {
    return parseProjectArchiveExportReceipt(await this.#request(`/projects/${encodeURIComponent(projectId)}/archive/export`, "POST",
      { selectionId, idempotencyKey }), projectId);
  }

  /** Copy the granted file into the service's quarantine, check it and return what it would bring and change. */
  async stageImport(selectionId: string): Promise<ProjectArchiveImportPreviewView> {
    return parseProjectArchiveImportPreview(await this.#request("/project-archives/imports", "POST", { selectionId }));
  }

  /** Bring the previewed project in, working in the folder grant's clone of its code; returns it with its registry. */
  async commitImport(preview: ProjectArchiveImportPreviewView, workspaceSelectionId: string, idempotencyKey: string = crypto.randomUUID()):
    Promise<{ readonly project: { readonly id: string; readonly name: string }; readonly registry: ProjectRegistryProjection }> {
    const receipt = parseProjectArchiveImportReceipt(await this.#request(`/project-archives/imports/${encodeURIComponent(preview.importId)}/commit`, "POST",
      { idempotencyKey, workspace: { selectionId: workspaceSelectionId } }), preview.project.id);
    const registry = parseProjectRegistryProjection(receipt.registry);
    if (!registry.projects.some(({ id }) => id === receipt.project.id)) throw new Error("PROJECT_ARCHIVE_IMPORT_RECEIPT_INVALID");
    return { project: receipt.project, registry };
  }

  /** Forget a preview and its quarantine. */
  async discardImport(importId: string): Promise<void> {
    await this.#request(`/project-archives/imports/${encodeURIComponent(importId)}`, "DELETE");
  }

  /** Send one authenticated request, refusing redirects and caching, with a bounded response. */
  async #request(path: string, method: "GET" | "POST" | "DELETE", body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const key = body?.["idempotencyKey"];
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(typeof key === "string" ? { "Idempotency-Key": key } : {}),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, await refusalCode(response, path));
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("PROJECT_ARCHIVE_RESPONSE_TOO_LARGE");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("PROJECT_ARCHIVE_RESPONSE_INVALID");
    }
  }
}

/** Only the archive's own typed refusal names the failure; an unknown or expired preview reads as expired. */
async function refusalCode(response: Response, path: string): Promise<string> {
  if (response.status === 404 && path.startsWith("/project-archives/imports/")) return "PROJECT_ARCHIVE_IMPORT_EXPIRED";
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^PROJECT_(?:GIT_)?ARCHIVE_[A-Z_]{2,64}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "PROJECT_ARCHIVE_REFUSED";
}
