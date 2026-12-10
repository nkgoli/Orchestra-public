/** HTTP access to the bound project folder, Git snapshots and candidate diffs. Human reads/selections use local-session authority; agent upstream refresh uses its separately fenced attempt authority. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ProjectWorkspaceAuthority, ProjectWorkspaceSelectionPort, ProjectWorkspaceService, TaskGitUpstreamCommitFence } from "../application/index.js";
import type { ProjectGitWorkspacePort } from "../ports/index.js";
import { PROJECT_FOLDER_FILE_WRITE_BYTES } from "../ports/index.js";
import { parseProjectGitUpstreamRefreshCommand } from "../domain/index.js";

/** Register explicit folder/Git operations; revision and path checks precede delegation to the workspace service. */
export function registerProjectWorkspaceRoutes(server: FastifyInstance, dependencies: {
  readonly workspaces: ProjectWorkspaceService;
  readonly selections: ProjectWorkspaceSelectionPort;
  readonly git: ProjectGitWorkspacePort;
  readonly authorize: (request: { readonly tenantId: string; readonly subjectId: string; readonly projectId?: string }) => Promise<ProjectWorkspaceAuthority | undefined>;
  readonly upstreamAuthority?: (subjectId: string) => Promise<(ProjectWorkspaceAuthority & {
    readonly projectId: string; readonly validate: () => Promise<void>; readonly taskFence?: TaskGitUpstreamCommitFence;
  }) | undefined>;
}): void {

  /** Require local-human authentication and resolve the installation or project workspace grant. */
  const authorize = async (request: FastifyRequest, projectId?: string) => {
    if (request.orchestraAuth.method !== "localSession") throw denied();
    const authority = await dependencies.authorize({
      tenantId: request.orchestraAuth.tenantId, subjectId: request.orchestraAuth.subjectId,
      ...(projectId === undefined ? {} : { projectId }),
    });
    if (authority === undefined) throw denied();
    return authority;
  };

  server.post("/native/project-workspace-selections", async (request, reply) => {
    const authority = await authorize(request);
    const body = object(request.body);
    if (Object.keys(body).sort().join(",") !== "mode,selectedPath" ||
        (body["mode"] !== "useFolder" && body["mode"] !== "importFolder") ||
        typeof body["selectedPath"] !== "string") throw invalid();
    const result = await dependencies.selections.select({
      tenantId: authority.tenantId, subjectId: authority.subjectId,
      mode: body["mode"], selectedPath: body["selectedPath"],
    });
    await reply.code(201).send(result);
  });

  server.get("/projects/:projectId/workspace", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    const workspace = await dependencies.workspaces.sourceStatus(projectId, authority.tenantId);
    await reply.send({ workspace: workspace ?? null });
  });

  server.get("/projects/:projectId/folder", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    if (Object.keys(object(request.query)).length !== 0) throw invalid();
    await reply.header("Cache-Control", "no-store").send(await dependencies.workspaces.folder(projectId, authority.tenantId));
  });

  server.post("/agent/v1/git-upstream/refresh", async (request, reply) => {
    if (request.orchestraAuth.method !== "agentAttempt") throw denied();
    const authority = await dependencies.upstreamAuthority?.(request.orchestraAuth.subjectId);
    if (authority === undefined || authority.tenantId !== request.orchestraAuth.tenantId) throw denied();
    let command;
    try { command = parseProjectGitUpstreamRefreshCommand(request.body); } catch { throw invalid(); }
    if (request.headers["idempotency-key"] !== command.refreshKey) throw invalid();
    const receipt = await dependencies.workspaces.refreshUpstream(authority.projectId, command, authority, authority.validate, authority.taskFence);
    await reply.header("Cache-Control", "no-store").send(receipt);
  });

  server.post("/projects/:projectId/workspace/upstream/connect", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    const body = object(request.body);
    if (Object.keys(body).sort().join(",") !== "repositoryGeneration,repositoryId,selectionId" ||
      !Number.isSafeInteger(body["repositoryGeneration"]) || (body["repositoryGeneration"] as number) < 1) throw invalid();
    const workspace = await dependencies.workspaces.connectUpstream(projectId, {
      selectionId: identifier(body["selectionId"]), repositoryId: identifier(body["repositoryId"]),
      repositoryGeneration: body["repositoryGeneration"] as number,
    }, authority);
    await reply.header("Cache-Control", "no-store").send({ workspace });
  });

  server.get("/projects/:projectId/workspace/branches", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    if (Object.keys(object(request.query)).length !== 0) throw invalid();
    const revisions = await dependencies.workspaces.branches(projectId, authority.tenantId);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(revisions);
  });

  server.get("/projects/:projectId/workspace/tree", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    const query = object(request.query);
    if (Object.keys(query).some((key) => key !== "commit" && key !== "prefix")) throw invalid();
    const commit = query["commit"] === undefined ? undefined : commitSha(query["commit"]);
    const prefix = query["prefix"] === undefined ? undefined : path(query["prefix"]);
    await reply.send(await dependencies.workspaces.readTree(projectId, authority.tenantId, commit, prefix));
  });

  server.get("/projects/:projectId/workspace/folder/tree", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), query = object(request.query);
    if (Object.keys(query).some((key) => !["revision", "prefix"].includes(key))) throw invalid();
    const revision = query["revision"] === undefined ? undefined : folderRevision(query["revision"]);
    const prefix = query["prefix"] === undefined ? undefined : path(query["prefix"]);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .send(await dependencies.workspaces.readFolderTree(projectId, authority.tenantId, revision, prefix));
  });

  server.get("/projects/:projectId/workspace/folder/file", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), query = object(request.query);
    const keys = Object.keys(query).sort().join(",");
    if (keys !== "path,revision" && keys !== "path") throw invalid();
    // ADR-387: without a revision, the file as it is now; an open editor names a file, not a folder snapshot.
    const bytes = query["revision"] === undefined
      ? await dependencies.workspaces.readCurrentFolderFile(projectId, authority.tenantId, path(query["path"]))
      : await dependencies.workspaces.readFolderFile(projectId, authority.tenantId, folderRevision(query["revision"]), path(query["path"]));
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .type("application/octet-stream").send(Buffer.from(bytes));
  });

  // ADR-387: the human saves one current file. The fence is the SHA-256 of the bytes the editor opened, or null for a new file.
  server.put("/projects/:projectId/workspace/folder/file", { bodyLimit: FOLDER_FILE_BODY_BYTES }, async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), body = object(request.body);
    if (Object.keys(body).sort().join(",") !== "content,expectedSha256,idempotencyKey,path") throw invalid();
    replayKey(request, body);
    const content = folderText(body["content"]);
    const expectedSha256 = body["expectedSha256"] === null ? null : sha256(body["expectedSha256"]);
    const receipt = await dependencies.workspaces.writeFolderFile(projectId, authority.tenantId, { path: path(body["path"]), content, expectedSha256 });
    await reply.header("Cache-Control", "no-store").send({ path: receipt.path, sha256: receipt.sha256 });
  });

  server.delete("/projects/:projectId/workspace/folder/file", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), body = object(request.body);
    if (Object.keys(body).sort().join(",") !== "expectedSha256,idempotencyKey,path") throw invalid();
    replayKey(request, body);
    const receipt = await dependencies.workspaces.deleteFolderFile(projectId, authority.tenantId, { path: path(body["path"]), expectedSha256: sha256(body["expectedSha256"]) });
    await reply.header("Cache-Control", "no-store").send({ path: receipt.path, deleted: true });
  });

  for (const snapshot of [false, true]) server.get(`/projects/:projectId/workspace/${snapshot ? "search" : "folder/search"}`, async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), query = object(request.query);
    // ADR-387: a definitions search may name where it was asked from, as a path with a one-based line and column.
    const keys = Object.keys(query).sort().join(","), sited = query["kind"] === "definitions" && "path" in query;
    if (keys !== (snapshot ? sited ? "column,commit,kind,line,path,query" : "commit,kind,query" : sited ? "column,kind,line,path,query" : "kind,query") ||
        (query["kind"] !== "files" && query["kind"] !== "symbols" && query["kind"] !== "functions" && query["kind"] !== "references" &&
          query["kind"] !== "definitions") ||
        typeof query["query"] !== "string" || query["query"].trim().length === 0 || query["query"].length > 128 ||
        /[\u0000-\u001f\u007f]/u.test(query["query"])) throw invalid();
    const site = sited ? { path: path(query["path"]), line: sourceCoordinate(query["line"]), column: sourceCoordinate(query["column"]) } : undefined;
    const kind = query["kind"], text = query["query"].trim();
    const result = snapshot
      ? site === undefined ? await dependencies.workspaces.searchRevision(projectId, authority.tenantId, commitSha(query["commit"]), kind, text)
        : await dependencies.workspaces.searchRevision(projectId, authority.tenantId, commitSha(query["commit"]), kind, text, site)
      : site === undefined ? await dependencies.workspaces.searchFolder(projectId, authority.tenantId, kind, text)
        : await dependencies.workspaces.searchFolder(projectId, authority.tenantId, kind, text, site);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(result);
  });

  server.get("/projects/:projectId/workspace/file", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId);
    const query = object(request.query);
    if (Object.keys(query).sort().join(",") !== "commit,path") throw invalid();
    const bytes = await dependencies.workspaces.readFile(projectId, authority.tenantId, commitSha(query["commit"]), path(query["path"]));
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff")
      .type("application/octet-stream").send(Buffer.from(bytes));
  });

  server.get("/projects/:projectId/workspace/candidates/:candidateId/changes", async (request, reply) => {
    const params = object(request.params);
    const projectId = identifier(params["projectId"]);
    const authority = await authorize(request, projectId);
    if (Object.keys(object(request.query)).length !== 0) throw invalid();
    const result = await dependencies.workspaces.candidateChanges(projectId, identifier(params["candidateId"]), authority.tenantId);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(result);
  });

  server.get("/projects/:projectId/workspace/history", async (request, reply) => {
    const projectId = identifier(object(request.params)["projectId"]);
    const authority = await authorize(request, projectId), query = object(request.query);
    if (Object.keys(query).some(key => !["revision", "path", "offset"].includes(key))) throw invalid();
    const offset = query["offset"] === undefined ? 0 : Number(query["offset"]);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000 ||
        (query["offset"] !== undefined && !/^\d{1,7}$/u.test(String(query["offset"])))) throw invalid();
    const result = await dependencies.workspaces.history(projectId, authority.tenantId,
      query["revision"] === undefined ? undefined : commitSha(query["revision"]),
      query["path"] === undefined ? undefined : path(query["path"]), offset);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(result);
  });

  server.get("/projects/:projectId/workspace/history/:commit/diff", async (request, reply) => {
    const params = object(request.params), projectId = identifier(params["projectId"]);
    const authority = await authorize(request, projectId), query = object(request.query);
    if (Object.keys(query).some(key => !["revision", "path"].includes(key))) throw invalid();
    const result = await dependencies.workspaces.historyDiff(projectId, authority.tenantId,
      commitSha(query["revision"]), commitSha(params["commit"]), query["path"] === undefined ? undefined : path(query["path"]));
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(result);
  });

  server.get("/projects/:projectId/workspace/candidates/:candidateId/diff", async (request, reply) => {
    const params = object(request.params);
    const projectId = identifier(params["projectId"]);
    const authority = await authorize(request, projectId);
    const query = object(request.query);
    if (Object.keys(query).some((key) => key !== "path")) throw invalid();
    const selected = query["path"] === undefined ? undefined : path(query["path"]);
    const result = await dependencies.workspaces.candidateDiff(projectId, identifier(params["candidateId"]), authority.tenantId, selected);
    await reply.header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff").send(result);
  });
}

/** ADR-387: the saved text, JSON-escaped: at most twice its bytes for line breaks, tabs, quotes and backslashes, plus the envelope. */
const FOLDER_FILE_BODY_BYTES = 2 * PROJECT_FOLDER_FILE_WRITE_BYTES + 16 * 1024;

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/**
 * ADR-387: text Code mode can open again: well-formed Unicode within the write bound, with no control characters but tab
 * and line breaks, encoded as UTF-8. A byte-order mark the file had travels as U+FEFF at the start.
 */
function folderText(value: unknown): Uint8Array {
  if (typeof value !== "string") throw invalid();
  // With the u flag a surrogate range matches only an unpaired half, which UTF-8 cannot hold.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(value)) {
    throw Object.assign(new Error("PROJECT_WORKSPACE_TEXT_UNSUPPORTED"), { statusCode: 400, orchestraReasonCode: "PROJECT_WORKSPACE_TEXT_UNSUPPORTED" });
  }
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > PROJECT_FOLDER_FILE_WRITE_BYTES) {
    throw Object.assign(new Error("PROJECT_WORKSPACE_FILE_TOO_LARGE"), { statusCode: 400, orchestraReasonCode: "PROJECT_WORKSPACE_FILE_TOO_LARGE" });
  }
  return bytes;
}

/** A full lowercase SHA-256 content digest. */
function sha256(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) throw invalid();
  return value;
}

/** Require an object envelope for workspace route parameters, queries and commands. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Accept a bounded project, candidate, repository or native-selection identifier. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) throw invalid();
  return value;
}

/** Require a complete lowercase SHA-1 or SHA-256 object ID rather than a mutable branch name. */
function commitSha(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) throw invalid();
  return value;
}

/** Require the folder snapshot token format so it cannot be confused with a Git commit. */
function folderRevision(value: unknown): string {
  if (typeof value !== "string" || !/^folder:[a-f0-9]{64}$/u.test(value)) throw invalid();
  return value;
}

/** Accept slash-separated relative paths while rejecting traversal, control characters and internal Git/Orchestra directories. */
function path(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048 || value.length === 0 ||
      value.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git" || part.toLowerCase() === ".orchestra") ||
      /[\\:\0-\x1f\x7f]/u.test(value)) throw invalid();
  return value;
}

/** ADR-387: a one-based source line or column, as query text of at most seven digits. */
function sourceCoordinate(value: unknown): number {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,6}$/u.test(value)) throw invalid();
  return Number(value);
}

/** Conceal workspace existence when the caller lacks the required authority. */
function denied(): Error { return Object.assign(new Error("PROJECT_WORKSPACE_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "PROJECT_WORKSPACE_NOT_FOUND" }); }

/** Expose malformed workspace coordinates as a stable request-validation error. */
function invalid(): Error { return Object.assign(new Error("PROJECT_WORKSPACE_REQUEST_INVALID"), { statusCode: 400, orchestraReasonCode: "PROJECT_WORKSPACE_REQUEST_INVALID" }); }
