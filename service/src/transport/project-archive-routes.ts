/**
 * ADR-353: export a settled project to a file the human picked, and import one through a staged preview the human
 * confirms with the folder holding the project's code, cloned or pulled with Git. Only the local human session reaches
 * these routes; the renderer holds grant IDs, never paths or files.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { projectStorageCategories, type ProjectStorageCategory, type ProjectStorageView } from "@orchestra/schemas/wire/project-archive";
import type {
  ProjectArchiveExportReceiptView, ProjectArchiveImportPreviewView, ProjectArchiveImportReceiptView, ProjectArchiveProjectView,
  ProjectArchiveReadinessView, ProjectArchiveSelectionView,
} from "@orchestra/schemas/wire/project-archive";
import { projectRegistryNavigationProjection, type ProjectRegistryAuthority } from "../application/index.js";
import type { ProjectRegistryState } from "../domain/index.js";

type ArchiveSelectionMode = ProjectArchiveSelectionView["mode"];

export interface ProjectArchiveRouteDependencies {
  readonly storage?: {
    readonly instanceId: string;
    measure(projectId: string, category: ProjectStorageCategory, signal: AbortSignal): Promise<ProjectStorageView>;
    requestCleanup(projectId: string): boolean;
  };
  readonly archives: {
    readiness(projectId: string): Promise<ProjectArchiveReadinessView>;
    export(projectId: string, target: string): Promise<Omit<ProjectArchiveExportReceiptView, "fileLabel">>;
    stageImport(source: string): Promise<ProjectArchiveImportPreviewView>;
    commitImport(importId: string, authority: ProjectRegistryAuthority, folder: (projectId: string) => string): Promise<{
      readonly project: ProjectArchiveProjectView; readonly registry?: ProjectRegistryState }>;
    discardImport(importId: string): Promise<void>;
  };
  readonly selections: {
    select(input: { readonly tenantId: string; readonly subjectId: string; readonly mode: ArchiveSelectionMode; readonly selectedPath: string }):
      Promise<ProjectArchiveSelectionView>;
    claim(selectionId: string, tenantId: string, subjectId: string, mode: ArchiveSelectionMode): string;
  };
  /** Native folder picks (ADR-027 §6): the import binds the human's clone of the code, claimed once for its project. */
  readonly workspaceSelections: {
    claim(selectionId: string, tenantId: string, subjectId: string, projectId: string): { readonly mode: string; readonly selectedPath: string };
  };
  /** The local human's registry authority, for the import's registry entry. */
  readonly authority: () => ProjectRegistryAuthority;
  /** Local human session, and a registered project when one is named. */
  authorize(subject: { readonly tenantId: string; readonly subjectId: string }, projectId?: string): boolean | Promise<boolean>;
  /** Create the arrived project's shells and projections. */
  reconcile(registry: ProjectRegistryState): Promise<void>;
}

const MAX_REMEMBERED_EXPORTS = 32;

/** Register the readiness, export, staged import and native pick routes. */
export function registerProjectArchiveRoutes(server: FastifyInstance, dependencies: ProjectArchiveRouteDependencies): void {
  // A replayed export (a lost response) returns the first outcome instead of spending a second grant.
  const exports = new Map<string, { readonly selectionId: string; readonly outcome: Promise<ProjectArchiveExportReceiptView> }>();

  const subject = async (request: FastifyRequest, projectId?: string) => {
    if (request.orchestraAuth.method !== "localSession") throw failure("PROJECT_ARCHIVE_NOT_FOUND", 404);
    const authority = { tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId };
    if (!await dependencies.authorize(authority, projectId)) throw failure("PROJECT_ARCHIVE_NOT_FOUND", 404);
    return authority;
  };

  const storage = dependencies.storage;
  if (storage !== undefined) {
    const requests = new Set<string>();
    let scanning = false;
    server.get("/projects/:projectId/storage", async (request, reply) => {
      const projectId = projectParam(request);
      await subject(request, projectId);
      const query = object(request.query ?? {});
      keys(query, ["category"], ["category"]);
      const category = projectStorageCategories.find(item => item === query["category"]);
      if (category === undefined) throw invalid();
      if (scanning) throw failure("PROJECT_STORAGE_BUSY", 409);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once("close", cancel);
      scanning = true;
      try { return await storage.measure(projectId, category, controller.signal); }
      finally { scanning = false; reply.raw.off("close", cancel); }
    });
    server.post("/projects/:projectId/storage/cleanup", async (request, reply) => {
      const projectId = projectParam(request);
      await subject(request, projectId);
      const body = object(request.body);
      keys(body, ["instanceId", "idempotencyKey"], ["instanceId", "idempotencyKey"]);
      const key = projectId + "\0" + replayKey(request, body);
      if (body["instanceId"] !== storage.instanceId) throw failure("SERVICE_INSTANCE_CHANGED", 409);
      if (!requests.has(key)) {
        if (requests.size >= 256) throw failure("SERVICE_MAINTENANCE_RECEIPT_CAPACITY", 429);
        if (!storage.requestCleanup(projectId)) throw failure("SERVICE_MAINTENANCE_UNAVAILABLE", 409);
        requests.add(key);
      }
      return reply.code(202).send({ projectId, status: "queued" });
    });
  }

  server.post("/native/project-archive-selections", async (request, reply) => {
    const authority = await subject(request);
    const body = object(request.body);
    keys(body, ["mode", "selectedPath"], ["mode", "selectedPath"]);
    if ((body["mode"] !== "exportArchive" && body["mode"] !== "importArchive") || typeof body["selectedPath"] !== "string") throw invalid();
    await reply.code(201).send(await dependencies.selections.select({ ...authority, mode: body["mode"], selectedPath: body["selectedPath"] }));
  });

  server.get("/projects/:projectId/archive/readiness", async (request): Promise<ProjectArchiveReadinessView> => {
    const projectId = projectParam(request);
    await subject(request, projectId);
    if (Object.keys(object(request.query ?? {})).length !== 0) throw invalid();
    return dependencies.archives.readiness(projectId);
  });

  server.post("/projects/:projectId/archive/export", async (request): Promise<ProjectArchiveExportReceiptView> => {
    const projectId = projectParam(request);
    const authority = await subject(request, projectId);
    const body = object(request.body);
    keys(body, ["selectionId", "idempotencyKey"], ["selectionId", "idempotencyKey"]);
    const key = replayKey(request, body);
    const selectionId = text(body["selectionId"]);
    const remembered = exports.get(`${projectId}\0${key}`);
    if (remembered !== undefined) {
      if (remembered.selectionId !== selectionId) throw failure("PROJECT_ARCHIVE_IDEMPOTENCY_CONFLICT", 409);
      return remembered.outcome;
    }
    const target = dependencies.selections.claim(selectionId, authority.tenantId, authority.subjectId, "exportArchive");
    const outcome = dependencies.archives.export(projectId, target)
      .then((receipt): ProjectArchiveExportReceiptView => ({ ...receipt, fileLabel: target.split(/[\\/]/u).at(-1) ?? "" }));
    exports.set(`${projectId}\0${key}`, { selectionId, outcome });
    outcome.catch(() => exports.delete(`${projectId}\0${key}`));
    while (exports.size > MAX_REMEMBERED_EXPORTS) exports.delete(exports.keys().next().value!);
    return outcome;
  });

  server.post("/project-archives/imports", async (request, reply) => {
    const authority = await subject(request);
    const body = object(request.body);
    keys(body, ["selectionId"], ["selectionId"]);
    const source = dependencies.selections.claim(text(body["selectionId"]), authority.tenantId, authority.subjectId, "importArchive");
    await reply.code(201).send(await dependencies.archives.stageImport(source));
  });

  server.post("/project-archives/imports/:importId/commit", async (request): Promise<ProjectArchiveImportReceiptView> => {
    const importId = importParam(request);
    const authority = await subject(request);
    const body = object(request.body);
    keys(body, ["idempotencyKey", "workspace"], ["idempotencyKey", "workspace"]);
    replayKey(request, body);
    const workspace = object(body["workspace"]);
    keys(workspace, ["selectionId"], ["selectionId"]);
    const selectionId = text(workspace["selectionId"]);
    const result = await dependencies.archives.commitImport(importId, dependencies.authority(), (projectId) => {
      const selection = dependencies.workspaceSelections.claim(selectionId, authority.tenantId, authority.subjectId, projectId);
      if (selection.mode !== "useFolder") throw invalid();
      return selection.selectedPath;
    });
    if (result.registry !== undefined) await dependencies.reconcile(result.registry);
    return { project: result.project, ...(result.registry === undefined ? {} : { registry: projectRegistryNavigationProjection(result.registry) }) };
  });

  server.delete("/project-archives/imports/:importId", async (request, reply) => {
    const importId = importParam(request);
    await subject(request);
    await dependencies.archives.discardImport(importId);
    await reply.code(204).send();
  });
}

function projectParam(request: FastifyRequest): string {
  const params = object(request.params);
  keys(params, ["projectId"], ["projectId"]);
  const projectId = params["projectId"];
  if (typeof projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(projectId)) throw invalid();
  return projectId;
}

function importParam(request: FastifyRequest): string {
  const params = object(request.params);
  keys(params, ["importId"], ["importId"]);
  const importId = params["importId"];
  if (typeof importId !== "string" || !/^project-import:[A-Za-z0-9-]{1,64}$/u.test(importId)) throw invalid();
  return importId;
}

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw invalid();
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Require exactly the required fields and nothing outside the allowed ones. */
function keys(value: Record<string, unknown>, required: readonly string[], allowed: readonly string[]): void {
  if (required.some((key) => !(key in value)) || Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
}

function invalid(): Error {
  return failure("PROJECT_ARCHIVE_REQUEST_INVALID", 400);
}
