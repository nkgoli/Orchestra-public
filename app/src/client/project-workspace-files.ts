/** Adapt authenticated repository and artifact reads for the Code pane. Bind pagination to exact revisions and keep file bytes inert and bounded. */
import {
  MAX_PROJECT_DIRECTORY_ENTRIES,
  projectRelativePath,
  validateProjectWorkspaceDirectory,
  validateProjectWorkspaceBranches,
  validateProjectWorkspaceSearchResponse,
  type ProjectWorkspaceEditing,
  type ProjectWorkspaceEntry,
  type ProjectWorkspaceFilesPort,
  type ProjectWorkspaceTextFile,
} from "../core/project-workspace-files.js";
import type { OutputFileContent, OutputMediaContent } from "../core/workspace-tabs.js";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseProjectArtifactList, parseProjectArtifactRead } from "@orchestra/schemas/wire/artifacts";
import { serviceRequestFailure } from "./service-request-error.js";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
/** ADR-387: the refusals a save or delete keeps by name, each with the status the service sends it with. */
const WRITE_PROBLEM_CODES = new Map<string, number>([
  ["PROJECT_WORKSPACE_FILE_CHANGED", 409], ["PROJECT_WORKSPACE_FILE_BUSY", 409], ["PROJECT_WORKSPACE_FILE_REFUSED", 403],
  ["PROJECT_WORKSPACE_FILE_TOO_LARGE", 400], ["PROJECT_WORKSPACE_FILE_CREDENTIAL", 400], ["PROJECT_WORKSPACE_TEXT_UNSUPPORTED", 400],
  ["PROJECT_WORKSPACE_REQUEST_INVALID", 400], ["PROJECT_WORKSPACE_FILE_WRITE_FAILED", 503],
]);
const MAX_TREE_ENTRIES = 10_000;
const MAX_TREE_BYTES = 16 * 1_048_576;
const MAX_FILE_BYTES = 16 * 1_048_576;
const MAX_PREVIEW_BYTES = 1_048_576;
const MAX_SEARCH_BYTES = 512 * 1_024;
const MAX_PROBLEM_BYTES = 4_096;
// ADR-316 step 2: an artifact page, a text read and a media preview; the service applies the human's limits within these.
const MAX_ARTIFACT_LIST_BYTES = 4 * 1_048_576;
const MAX_ARTIFACT_READ_BYTES = 8 * 1_048_576;
const MAX_ARTIFACT_MEDIA_BYTES = 128 * 1_048_576;
// The largest authorized text preview (16 MiB), including worst-case JSON escaping and fixed metadata.
const MAX_LINKED_FILE_RESPONSE_BYTES = MAX_FILE_BYTES * 6 + 8_192;
const ARTIFACT_MEDIA_TYPES: readonly OutputMediaContent["mediaType"][] = ["image/png", "image/jpeg", "image/gif", "application/pdf"];
const READ_PROBLEM_CODES = new Map([
  ["PROJECT_WORKSPACE_REVISION_UNAVAILABLE", { status: 409, code: "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" }],
  ["PROJECT_GIT_REVISION_UNAVAILABLE", { status: 409, code: "PROJECT_WORKSPACE_REVISION_UNAVAILABLE" }],
  ["PROJECT_GIT_FILE_UNAVAILABLE", { status: 409, code: "PROJECT_WORKSPACE_FILE_UNAVAILABLE" }],
  ["PROJECT_GIT_FILE_LIMIT", { status: 409, code: "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE" }],
  ["PROJECT_GIT_FILE_HIDDEN", { status: 409, code: "PROJECT_WORKSPACE_FILE_HIDDEN" }],
  ["PROJECT_GIT_UNAVAILABLE", { status: 503, code: "PROJECT_WORKSPACE_UNAVAILABLE" }],
  ["DESIGN_RENDER_UNAVAILABLE", { status: 503, code: "DESIGN_RENDER_UNAVAILABLE" }],
  ["DESIGN_RENDER_FAILED", { status: 503, code: "DESIGN_RENDER_FAILED" }],
]);

/**
 * FR-GIT-001/UI-159/160: adapt authorized immutable Git reads to the Code view.
 * Paging preserves service order; a cursor is presentation state, not authority.
 * File bytes are inert UTF-8 text only, never the separate project-output/media workflow.
 */
export function createProjectWorkspaceFilesClient(
  service: ConnectionBootstrap,
  fetchPort: typeof fetch = globalThis.fetch.bind(globalThis),
): ProjectWorkspaceFilesPort {
  const base = new URL(service.serviceBaseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" ||
      base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "" || base.pathname !== "/" ||
      typeof service.sessionAuthorization !== "string" || service.sessionAuthorization.length < 16 ||
      /[\r\n]/u.test(service.sessionAuthorization)) throw failure("PROJECT_WORKSPACE_BOOTSTRAP_INVALID");

  /** Fetch one bounded response of an accepted media type with session authority; preserve cancellation and only recognized problem codes. */
  const fetchBounded = async (url: URL, signal: AbortSignal, accepted: readonly string[], limit: number): Promise<{ readonly bytes: Uint8Array<ArrayBuffer>; readonly mediaType: string }> => {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetchPort(url, { method: "GET", headers: {
        Accept: accepted.join(", "), "X-Orchestra-Session": service.sessionAuthorization,
      }, credentials: "omit", cache: "no-store", redirect: "error", signal });
    } catch (error: unknown) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      throw failure("PROJECT_WORKSPACE_TRANSPORT_FAILED");
    }
    if (!response.ok) {
      let code = [401, 403, 404, 503].includes(response.status) ? "PROJECT_WORKSPACE_UNAVAILABLE"
        : response.status === 413 ? "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE" : "PROJECT_WORKSPACE_REQUEST_FAILED";
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/problem+json") {
        try {
          const bytes = await boundedBytes(response, signal, MAX_PROBLEM_BYTES);
          const problem = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
          if (problem["status"] === response.status && typeof problem["code"] === "string") {
            const recognized = READ_PROBLEM_CODES.get(problem["code"]);
            if (recognized?.status === response.status) code = recognized.code;
          }
        } catch (error: unknown) {
          if (signal.aborted) throw error;
          // Only closed codes from a bounded envelope are admitted; never exception/title text.
        }
      } else await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, code);
    }
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType === undefined || !accepted.includes(mediaType)) {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    return { bytes: await boundedBytes(response, signal, limit), mediaType };
  };
  /** Fetch one bounded response of exactly one media type. */
  const request = async (url: URL, signal: AbortSignal, mediaType: string, limit: number): Promise<Uint8Array<ArrayBuffer>> =>
    (await fetchBounded(url, signal, [mediaType], limit)).bytes;
  /** Parse a bounded JSON body; a body that is not JSON is an invalid response. */
  const json = (bytes: Uint8Array<ArrayBuffer>): unknown => {
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
  };

  const client: ProjectWorkspaceFilesPort = {
    /** ADR-316 step 2: page the project's artifacts of one type, or all of them, checked against the artifact wire. */
    async listArtifacts(input) {
      const url = new URL(`/projects/${encodeURIComponent(identifier(input.projectId))}/artifacts`, base);
      for (const [key, value] of [["type", input.type], ["text", input.text], ["media", input.media], ["after", input.after]] as const) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
      const value = json(await request(url, input.signal, "application/json", MAX_ARTIFACT_LIST_BYTES));
      input.signal.throwIfAborted();
      try { return parseProjectArtifactList(value, input.type); }
      catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
    },
    /** Read one artifact, or one file a deliverable holds, checked against the artifact wire. */
    async readArtifact(input) {
      const url = new URL(`/projects/${encodeURIComponent(identifier(input.projectId))}/artifacts/read`, base);
      url.searchParams.set("id", input.id);
      if (input.path !== undefined) url.searchParams.set("path", input.path);
      // ADR-327: up to the largest text read a person can set (1 MiB), with room for JSON escaping.
      const value = json(await request(url, input.signal, "application/json", MAX_ARTIFACT_READ_BYTES));
      input.signal.throwIfAborted();
      try {
        const alias = /^report-file:([a-f0-9]{64})$/u.exec(input.id);
        const read = parseProjectArtifactRead(value, alias === null ? input.id : undefined);
        if (read.path !== input.path) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
        if (alias !== null && (!read.artifact.id.startsWith("report:") || read.artifact.type !== "research" ||
            read.artifact.mediaType !== "text/markdown" || read.artifact.sha256 !== alias[1] ||
            typeof read.content !== "string" || read.path !== undefined || input.path !== undefined)) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
        return read;
      }
      catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
    },
    /** A link is only an opaque selector; the authenticated service owns retained-checkout containment. */
    async readLinkedFile(input) {
      const projectId = identifier(input.projectId), reference = linkedReference(input.reference);
      const url = new URL("/projects/linked-file", base);
      url.searchParams.set("projectId", projectId);
      url.searchParams.set("ref", reference);
      const value = json(await request(url, input.signal, "application/json", MAX_LINKED_FILE_RESPONSE_BYTES));
      input.signal.throwIfAborted();
      try { return linkedFile(value); } catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
    },
    /** The service checks the format. Accept video only for an explicitly selected MP4 in a deliverable. */
    async readArtifactMedia(input) {
      const url = new URL(`/projects/${encodeURIComponent(identifier(input.projectId))}/artifacts/media`, base);
      url.searchParams.set("id", input.id);
      if (input.path !== undefined) url.searchParams.set("path", input.path);
      const video = input.id.startsWith("deliverable:") && /\.mp4$/iu.test(input.path ?? "");
      const { bytes, mediaType } = await fetchBounded(url, input.signal, video ? ["video/mp4"] : ARTIFACT_MEDIA_TYPES, MAX_ARTIFACT_MEDIA_BYTES);
      if (bytes.byteLength === 0) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
      return { kind: "media", relativePath: input.path ?? input.id, mediaType: mediaType as OutputMediaContent["mediaType"], bytes,
        byteLength: bytes.byteLength, truncated: false };
    },

    /** Read the live folder projection rather than an admitted Git revision. */
    async listFolderDirectory(input) { return listDirectory(input, true); },
    /** Choose live-folder or commit-scoped search and validate the result against the requested query. */
    async searchFolder(input) {
      const projectId = identifier(input.projectId), query = searchQuery(input.query);
      if (!(["files", "symbols", "functions", "references", "definitions"] as const).includes(input.kind)) throw failure("PROJECT_WORKSPACE_SEARCH_INVALID");
      const revision = input.workspaceRevision, site = input.site;
      if (revision !== undefined && !SHA.test(revision)) throw failure("PROJECT_WORKSPACE_SEARCH_INVALID");
      // ADR-387: only a definitions search names where it was asked from.
      if (site !== undefined && (input.kind !== "definitions" || !sourceCoordinate(site.line) || !sourceCoordinate(site.column))) {
        throw failure("PROJECT_WORKSPACE_SEARCH_INVALID");
      }
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/${revision === undefined ? "folder/search" : "search"}`, base);
      if (revision !== undefined) url.searchParams.set("commit", revision);
      url.searchParams.set("kind", input.kind);
      url.searchParams.set("query", query);
      if (site !== undefined) {
        url.searchParams.set("path", relative(site.relativePath));
        url.searchParams.set("line", String(site.line));
        url.searchParams.set("column", String(site.column));
      }
      const bytes = await request(url, input.signal, "application/json", MAX_SEARCH_BYTES);
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch { throw failure("PROJECT_WORKSPACE_SEARCH_INVALID"); }
      input.signal.throwIfAborted();
      return validateProjectWorkspaceSearchResponse(parsed, { kind: input.kind, query, ...(revision === undefined ? {} : { workspaceRevision: revision }) });
    },

    /** Read bounded repository revision choices for the branch selector. */
    async listBranches(input) {
      const projectId = identifier(input.projectId);
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/branches`, base);
      const bytes = await request(url, input.signal, "application/json", 4 * 1_048_576);
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
      input.signal.throwIfAborted();
      return validateProjectWorkspaceBranches(parsed);
    },

    /** Route folder revisions to the live directory projection and commit hashes to immutable Git reads. */
    async listDirectory(input) { return listDirectory(input, input.workspaceRevision?.startsWith("folder:") === true); },

    /** Validate source identity, reject non-text bytes and bound the preview while retaining the observed file length. */
    async readFile(input) {
      const projectId = identifier(input.projectId);
      const relativePath = relative(input.relativePath);
      const folder = input.workspaceRevision.startsWith("folder:");
      const workspaceRevision = folder ? folderRevision(input.workspaceRevision) : commit(input.workspaceRevision);
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/${folder ? "folder/" : ""}file`, base);
      url.searchParams.set(folder ? "revision" : "commit", workspaceRevision);
      url.searchParams.set("path", relativePath);
      return textFile(relativePath, await request(url, input.signal, "application/octet-stream", MAX_FILE_BYTES), input.signal, folder);
    },

    /** ADR-387: the current file as it is now, for an editor that names a file rather than a folder snapshot. */
    async readCurrentFile(input) {
      const projectId = identifier(input.projectId);
      const relativePath = relative(input.relativePath);
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/folder/file`, base);
      url.searchParams.set("path", relativePath);
      return textFile(relativePath, await request(url, input.signal, "application/octet-stream", MAX_FILE_BYTES), input.signal, true);
    },

    /** ADR-387: save one current file under the fence of the bytes the editor opened; a refusal keeps its named reason. */
    async writeFile(input) {
      const projectId = identifier(input.projectId);
      const relativePath = relative(input.relativePath);
      if (typeof input.content !== "string" || (input.expectedSha256 !== null && !SHA256.test(input.expectedSha256))) throw failure("PROJECT_WORKSPACE_REQUEST_INVALID");
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/folder/file`, base);
      const receipt = object(await command("PUT", url, { path: relativePath, content: input.content, expectedSha256: input.expectedSha256 }, input.signal));
      if (receipt["path"] !== relativePath || typeof receipt["sha256"] !== "string" || !SHA256.test(receipt["sha256"])) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
      return { relativePath, sha256: receipt["sha256"] };
    },

    /** ADR-387: delete one current file under the same fence. */
    async deleteFile(input) {
      const projectId = identifier(input.projectId);
      const relativePath = relative(input.relativePath);
      if (!SHA256.test(input.expectedSha256)) throw failure("PROJECT_WORKSPACE_REQUEST_INVALID");
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/folder/file`, base);
      const receipt = object(await command("DELETE", url, { path: relativePath, expectedSha256: input.expectedSha256 }, input.signal));
      if (receipt["path"] !== relativePath || receipt["deleted"] !== true) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
      return { relativePath };
    },
  };
  return client;

  /**
   * ADR-387: send one file command as the local human with a fresh replay key. A refusal keeps only a closed reason code
   * from a bounded problem envelope, never response text.
   */
  async function command(method: "PUT" | "DELETE", url: URL, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    const idempotencyKey = `code-edit:${globalThis.crypto.randomUUID()}`;
    let response: Response;
    try {
      response = await fetchPort(url, { method, headers: { Accept: "application/json", "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey, "X-Orchestra-Session": service.sessionAuthorization },
        body: JSON.stringify({ ...body, idempotencyKey }), credentials: "omit", cache: "no-store", redirect: "error",
        ...(signal === undefined ? {} : { signal }) });
    } catch (error: unknown) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      throw failure("PROJECT_WORKSPACE_TRANSPORT_FAILED");
    }
    const bounded = signal ?? new AbortController().signal;
    if (!response.ok) {
      let code = [401, 404].includes(response.status) ? "PROJECT_WORKSPACE_UNAVAILABLE" : "PROJECT_WORKSPACE_REQUEST_FAILED";
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/problem+json") {
        try {
          const problem = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await boundedBytes(response, bounded, MAX_PROBLEM_BYTES))));
          if (problem["status"] === response.status && typeof problem["code"] === "string" && WRITE_PROBLEM_CODES.get(problem["code"]) === response.status) code = problem["code"];
        } catch (error: unknown) {
          if (signal?.aborted) throw error;
        }
      } else await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, code);
    }
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      await response.body?.cancel().catch(() => undefined);
      throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_INVALID");
    }
    return json(await boundedBytes(response, bounded, MAX_PROBLEM_BYTES));
  }

  /** Validate immediate children and object identities, then page in service order with a revision-bound cursor. */
  async function listDirectory(input: Parameters<ProjectWorkspaceFilesPort["listDirectory"]>[0], folder: boolean) {
      const projectId = identifier(input.projectId);
      const relativePath = relative(input.relativePath, true);
      const revision = input.workspaceRevision === undefined ? undefined : folder ? folderRevision(input.workspaceRevision) : commit(input.workspaceRevision);
      const offset = input.cursor === undefined ? 0 : await cursorOffset(input.cursor, projectId, relativePath, revision);
      const url = new URL(`/projects/${encodeURIComponent(projectId)}/workspace/${folder ? "folder/" : ""}tree`, base);
      if (relativePath !== "") url.searchParams.set("prefix", relativePath);
      if (revision !== undefined) url.searchParams.set(folder ? "revision" : "commit", revision);
      const bytes = await request(url, input.signal, "application/json", MAX_TREE_BYTES);
      let tree: Record<string, unknown>;
      try { tree = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
      catch { throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID"); }
      const workspaceRevision = folder ? folderRevision(tree["commitSha"]) : commit(tree["commitSha"]);
      if (revision !== undefined && workspaceRevision !== revision) throw failure("PROJECT_WORKSPACE_REVISION_UNAVAILABLE");
      const raw = tree["entries"];
      if (!Array.isArray(raw) || raw.length > MAX_TREE_ENTRIES || (offset > 0 && offset >= raw.length)) {
        throw failure("PROJECT_WORKSPACE_DIRECTORY_INVALID");
      }
      const paths = new Set<string>();
      const entries = raw.map((value): ProjectWorkspaceEntry => {
        const entry = object(value);
        const path = relative(entry["path"]);
        const name = path.slice(relativePath === "" ? 0 : relativePath.length + 1);
        if (!path.startsWith(relativePath === "" ? "" : `${relativePath}/`) || name.length === 0 || name.length > 255 ||
            name.includes("/") || (entry["kind"] !== "file" && entry["kind"] !== "directory") ||
            commit(entry["objectId"]).length !== (folder ? 64 : workspaceRevision.length) ||
            // A size is a label here: a large asset is listed, and opening it reports its size (ADR-336).
            !Number.isSafeInteger(entry["sizeBytes"]) || (entry["sizeBytes"] as number) < 0 ||
            paths.has(path)) throw failure("PROJECT_WORKSPACE_DIRECTORY_INVALID");
        paths.add(path);
        return { name, relativePath: path, kind: entry["kind"] };
      });
      const page = entries.slice(offset, offset + MAX_PROJECT_DIRECTORY_ENTRIES);
      const nextOffset = offset + page.length;
      const result = {
        projectId, relativePath, workspaceRevision, entries: page,
        ...(nextOffset >= entries.length ? {} : {
          nextCursor: await cursor(projectId, relativePath, workspaceRevision, nextOffset),
        }),
      };
      input.signal.throwIfAborted();
      return validateProjectWorkspaceDirectory(result, input);
    }
}

/**
 * Decode bounded UTF-8 text, rejecting binary bytes, and say whether Code mode may edit it (ADR-387): only a current file
 * read whole, with one kind of line ending. Its fence is the SHA-256 of exactly the bytes read.
 */
async function textFile(relativePath: string, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal, current: boolean): Promise<ProjectWorkspaceTextFile> {
  let content: string;
  const truncated = bytes.byteLength > MAX_PREVIEW_BYTES;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(decoded)) throw failure("unsupported");
    content = truncated ? new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, MAX_PREVIEW_BYTES), { stream: true }) : decoded;
  } catch { throw failure("PROJECT_WORKSPACE_TEXT_UNSUPPORTED"); }
  signal.throwIfAborted();
  const language = await import("../core/source-language-registry.js").then(
    ({ sourceLanguageForPath }) => sourceLanguageForPath(relativePath), () => "text");
  signal.throwIfAborted();
  if (!current) return { relativePath, content, mediaType: "text/plain", language, byteLength: bytes.byteLength, truncated,
    editing: { editable: false, reason: "snapshot" } };
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  signal.throwIfAborted();
  return { relativePath, content, mediaType: "text/plain", language, byteLength: bytes.byteLength, truncated,
    editing: editing(bytes, content, truncated), sha256: Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") };
}

/** ADR-387: what writing a current file back needs, or why it stays read-only. */
function editing(bytes: Uint8Array<ArrayBuffer>, content: string, truncated: boolean): ProjectWorkspaceEditing {
  if (truncated) return { editable: false, reason: "truncated" };
  const crlf = content.split("\r\n").length - 1;
  const lf = content.split("\n").length - 1 - crlf, cr = content.split("\r").length - 1 - crlf;
  if (cr > 0 || (crlf > 0 && lf > 0)) return { editable: false, reason: "lineEndings" };
  return { editable: true, lineSeparator: crlf > 0 ? "\r\n" : "\n", byteOrderMark: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf };
}

/** Require the service folder-snapshot prefix and SHA-256 digest. */
function folderRevision(value: unknown): string {
  if (typeof value !== "string" || !/^folder:[a-f0-9]{64}$/u.test(value)) throw failure("PROJECT_WORKSPACE_REVISION_INVALID");
  return value;
}

/** Enforce both Content-Length and streamed byte bounds, always releasing the reader. */
async function boundedBytes(response: Response, signal: AbortSignal, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const header = response.headers.get("content-length");
  const expected = header === null ? undefined : Number(header);
  if (header !== null && (!/^\d+$/u.test(header) || !Number.isSafeInteger(expected) || expected! < 0 || expected! > limit)) {
    await response.body?.cancel().catch(() => undefined);
    throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE");
  }
  if (response.body === null) {
    if (expected !== undefined && expected > 0) throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_INVALID");
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit || (expected !== undefined && size > expected)) {
        throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_TOO_LARGE");
      }
      chunks.push(part.value);
    }
    if (expected !== undefined && size !== expected) throw serviceRequestFailure(response, "PROJECT_WORKSPACE_RESPONSE_INVALID");
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    return result;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Bind pagination state to project, path, revision and offset; the hash is consistency data, not authorization. */
async function cursor(projectId: string, path: string, revision: string, offset: number): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([projectId, path, revision, offset])));
  const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `git-page-v1:${revision}:${offset}:${digest}`;
}

/** Reject cursors for another view, non-page offsets or a mismatched consistency digest. */
async function cursorOffset(value: unknown, projectId: string, path: string, revision: string | undefined): Promise<number> {
  if (typeof value !== "string" || value.length > 2_048 || revision === undefined) throw failure("PROJECT_WORKSPACE_CURSOR_INVALID");
  const matched = /^git-page-v1:([a-f0-9]{40}|[a-f0-9]{64}|folder:[a-f0-9]{64}):([1-9][0-9]{0,4}):([a-f0-9]{64})$/u.exec(value);
  const offset = Number(matched?.[2]);
  if (matched === null || matched[1] !== revision || offset >= MAX_TREE_ENTRIES ||
      offset % MAX_PROJECT_DIRECTORY_ENTRIES !== 0 || value !== await cursor(projectId, path, revision, offset)) {
    throw failure("PROJECT_WORKSPACE_CURSOR_INVALID");
  }
  return offset;
}

/** Validate project-relative paths and exclude Git internals and Orchestra control directories. */
function relative(value: unknown, allowRoot = false): string {
  const path = projectRelativePath(value, allowRoot);
  if (path.split("/").some((part) => [".git", ".orchestra"].includes(part.toLowerCase()))) throw failure("PROJECT_WORKSPACE_PATH_INVALID");
  return path;
}

/** Accept only full SHA-1 or SHA-256 Git object IDs. */
function commit(value: unknown): string {
  if (typeof value !== "string" || !SHA.test(value)) throw failure("PROJECT_WORKSPACE_REVISION_INVALID");
  return value;
}

/** Validate a bounded project ID before constructing the request path. */
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u.test(value)) throw failure("PROJECT_WORKSPACE_PROJECT_INVALID");
  return value;
}

/** Bound opaque selectors without interpreting them as URLs or resolving local paths in the client. */
function linkedReference(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    throw failure("PROJECT_WORKSPACE_REQUEST_INVALID");
  }
  return value;
}

/** Keep one complete inert text-file DTO within the existing maximum preview bound. */
function linkedFile(value: unknown): OutputFileContent {
  const file = object(value);
  const keys = ["relativePath", "content", "mediaType", "language", "byteLength", "truncated"];
  if (Object.keys(file).length !== keys.length || Object.keys(file).some(key => !keys.includes(key))) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
  const relativePath = relative(file["relativePath"]), markdown = /\.(?:md|markdown)$/iu.test(relativePath);
  const mediaType = markdown ? "text/markdown" : "text/plain", language = markdown ? "markdown" : "text";
  if (!/\.(?:md|markdown|txt)$/iu.test(relativePath) || typeof file["content"] !== "string" || file["content"].includes("\0") ||
      file["content"].length > MAX_FILE_BYTES || file["mediaType"] !== mediaType ||
      file["language"] !== language || file["truncated"] !== false ||
      typeof file["byteLength"] !== "number" || !Number.isSafeInteger(file["byteLength"]) || file["byteLength"] < 0 ||
      file["byteLength"] > MAX_FILE_BYTES || new TextEncoder().encode(file["content"]).byteLength !== file["byteLength"]) {
    throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
  }
  return { relativePath, content: file["content"], mediaType, language, byteLength: file["byteLength"], truncated: false };
}
/** ADR-387: a one-based line or column the route accepts (at most seven digits). */
function sourceCoordinate(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 9_999_999; }

/** Trim the search text and reject empty, oversized or control-character queries. */
function searchQuery(value: unknown): string {
  if (typeof value !== "string") throw failure("PROJECT_WORKSPACE_SEARCH_INVALID");
  const query = value.trim();
  if (query.length === 0 || query.length > 128 || /[\u0000-\u001f\u007f]/u.test(query)) throw failure("PROJECT_WORKSPACE_SEARCH_INVALID");
  return query;
}

/** Require a JSON record before reading untrusted response fields. */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw failure("PROJECT_WORKSPACE_RESPONSE_INVALID");
  return value as Record<string, unknown>;
}

/** Return a stable workspace error code without embedding paths or server response text. */
function failure(code: string): Error { return new Error(code); }
