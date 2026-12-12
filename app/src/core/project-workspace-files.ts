/** Client contracts for bounded, revision-fenced workspace browsing and search; native source access remains service-owned. */
import type { OutputFileContent, OutputMediaContent } from "./workspace-tabs.js";
import type { ProjectArtifactList, ProjectArtifactRead, ProjectArtifactType } from "@orchestra/schemas/wire/artifacts";

/** UI-160: project-relative, service-authorized file coordinates, never host paths. */
export interface ProjectWorkspaceEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly kind: "directory" | "file";
}

/** One page of immediate children at an exact workspace binding/revision. */
export interface ProjectWorkspaceDirectory {
  readonly projectId: string;
  readonly relativePath: string;
  /** Opaque workspace binding/revision fence; reads must reject a superseded binding. */
  readonly workspaceRevision: string;
  /** Immediate children in service order. No recursive host enumeration in the client. */
  readonly entries: readonly ProjectWorkspaceEntry[];
  readonly nextCursor?: string;
}

/** Immutable, admitted Git observations; names do not grant checkout authority. */
export interface ProjectWorkspaceBranch {
  readonly name: string;
  readonly commitSha: string;
  readonly kind: "integrated" | "candidate" | "source";
}
/** Bounded set of admitted source and submitted Git snapshots for the branch/revision picker. */
export interface ProjectWorkspaceBranches { readonly branches: readonly ProjectWorkspaceBranch[] }

export type ProjectWorkspaceSearchKind = "files" | "symbols" | "functions" | "references" | "definitions";

/** One-based source coordinates used when opening search results. */
export interface ProjectWorkspaceFileLocation {
  readonly line: number;
  readonly column: number;
}

/** Selected searchable workspace revision and service-observed availability. */
export interface ProjectCodeSearchScope {
  readonly workspaceRevision?: string;
  readonly label: string;
  readonly ready: boolean;
}

/** File or source-location result with explicit semantic, syntax or textual resolution quality. */
export type ProjectWorkspaceSearchResult =
  | { readonly kind: "file"; readonly relativePath: string; readonly name: string }
  | (ProjectWorkspaceFileLocation & { readonly kind: "symbol"; readonly relativePath: string; readonly name: string;
      readonly snippet: string; readonly resolution: "semantic" | "textual" })
  | (ProjectWorkspaceFileLocation & { readonly kind: "function"; readonly relativePath: string; readonly name: string;
      readonly snippet: string; readonly resolution: "syntax" | "textual" })
  | (ProjectWorkspaceFileLocation & { readonly kind: "reference"; readonly relativePath: string; readonly name: string;
      readonly snippet: string; readonly resolution: "semantic" | "textual" })
  | (ProjectWorkspaceFileLocation & { readonly kind: "definition"; readonly relativePath: string; readonly name: string;
      readonly snippet: string; readonly resolution: "semantic" | "syntax" | "textual" });

/** ADR-387: where a definitions search was asked from, so TypeScript and JavaScript resolve that exact name. */
export interface ProjectWorkspaceSearchSite extends ProjectWorkspaceFileLocation {
  readonly relativePath: string;
}

/** Bounded results tied to the exact search request and workspace revision, with declared language coverage. */
export interface ProjectWorkspaceSearchResponse {
  readonly workspaceRevision: string;
  readonly kind: ProjectWorkspaceSearchKind;
  readonly query: string;
  readonly results: readonly ProjectWorkspaceSearchResult[];
  readonly truncated: boolean;
  readonly coverage: {
    readonly semanticLanguages: readonly ["typescript", "javascript"];
    readonly textualFallback: true;
  };
}

/** UI integration seam. The workspace/Git adapter owns authenticated HTTP delivery. */
export interface ProjectWorkspaceFilesPort {
  /** ADR-316 step 2: one page of the project's artifacts, of one type or all of them, with the counts per type. */
  listArtifacts?(request: { readonly projectId: string; readonly type?: ProjectArtifactType; readonly text?: string; readonly media?: ProjectArtifactMedia;
    readonly after?: string; readonly signal: AbortSignal }): Promise<ProjectArtifactList>;
  /** One artifact's content, or one file a deliverable holds. */
  readArtifact?(request: { readonly projectId: string; readonly id: string; readonly path?: string; readonly signal: AbortSignal }): Promise<ProjectArtifactRead>;
  /** One linked text file, resolved only through the current project's retained Task workspace custody. */
  readLinkedFile?(request: { readonly projectId: string; readonly reference: string; readonly signal: AbortSignal }): Promise<OutputFileContent>;
  /** Preview bytes for images and PDFs, plus MP4s from submitted deliverables. */
  readArtifactMedia?(request: { readonly projectId: string; readonly id: string; readonly path?: string; readonly signal: AbortSignal }): Promise<OutputMediaContent>;
  listFolderDirectory?(request: Parameters<ProjectWorkspaceFilesPort["listDirectory"]>[0]): Promise<ProjectWorkspaceDirectory>;
  searchFolder?(request: {
    readonly projectId: string;
    readonly workspaceRevision?: string;
    readonly kind: ProjectWorkspaceSearchKind;
    readonly query: string;
    /** ADR-387: only for definitions. */
    readonly site?: ProjectWorkspaceSearchSite;
    readonly signal: AbortSignal;
  }): Promise<ProjectWorkspaceSearchResponse>;
  listBranches?(request: { readonly projectId: string; readonly signal: AbortSignal }): Promise<ProjectWorkspaceBranches>;
  listDirectory(request: {
    readonly projectId: string;
    readonly relativePath: string;
    readonly workspaceRevision?: string;
    readonly cursor?: string;
    readonly signal: AbortSignal;
  }): Promise<ProjectWorkspaceDirectory>;
  readFile(request: {
    readonly projectId: string;
    readonly relativePath: string;
    readonly workspaceRevision: string;
    readonly signal: AbortSignal;
  }): Promise<ProjectWorkspaceTextFile>;
  /** ADR-387: one current file as it is now, not at a folder snapshot, with what editing it needs. */
  readCurrentFile?(request: { readonly projectId: string; readonly relativePath: string; readonly signal: AbortSignal }): Promise<ProjectWorkspaceTextFile>;
  /** ADR-387: save one current file, fenced by the SHA-256 of the bytes the editor opened; `null` creates a new file. */
  writeFile?(request: { readonly projectId: string; readonly relativePath: string; readonly content: string;
    readonly expectedSha256: string | null; readonly signal?: AbortSignal }): Promise<{ readonly relativePath: string; readonly sha256: string }>;
  /** ADR-387: delete one current file under the same fence. */
  deleteFile?(request: { readonly projectId: string; readonly relativePath: string; readonly expectedSha256: string;
    readonly signal?: AbortSignal }): Promise<{ readonly relativePath: string }>;
}

/**
 * ADR-387: whether Code mode may edit a file it read. Only a current file read whole as UTF-8 text with one kind of
 * line ending is editable; writing it back keeps that line ending and any byte-order mark.
 */
export type ProjectWorkspaceEditing =
  | { readonly editable: true; readonly lineSeparator: "\n" | "\r\n"; readonly byteOrderMark: boolean }
  | { readonly editable: false; readonly reason: "snapshot" | "truncated" | "lineEndings" };

/** A text file read from the project, and whether it can be edited. */
export interface ProjectWorkspaceTextFile extends OutputFileContent {
  readonly editing?: ProjectWorkspaceEditing;
  /** ADR-387: SHA-256 of the current file's bytes as read, the fence for saving or deleting it; absent for Git snapshots. */
  readonly sha256?: string;
}

/** ADR-387: the refusals a save names; anything else reads as the workspace being unavailable. */
export const PROJECT_WORKSPACE_WRITE_FAILURES = ["PROJECT_WORKSPACE_FILE_CHANGED", "PROJECT_WORKSPACE_FILE_BUSY",
  "PROJECT_WORKSPACE_FILE_REFUSED", "PROJECT_WORKSPACE_FILE_TOO_LARGE", "PROJECT_WORKSPACE_FILE_CREDENTIAL",
  "PROJECT_WORKSPACE_TEXT_UNSUPPORTED", "PROJECT_WORKSPACE_FILE_WRITE_FAILED", "PROJECT_WORKSPACE_UNAVAILABLE"] as const;

/** ADR-316 step 2: the media kinds people filter a folder by; the service checks them and never infers a type from one. */
export type ProjectArtifactMedia = "image" | "document" | "data" | "other";

export const MAX_PROJECT_DIRECTORY_ENTRIES = 500;
export const MAX_EXPANDED_PROJECT_DIRECTORIES = 100;
export const MAX_PROJECT_WORKSPACE_BRANCHES = 2_001;
export const MAX_PROJECT_WORKSPACE_SEARCH_RESULTS = 200;

/** Includes kind, name and immutable commit so equal branch labels do not collapse distinct snapshots. */
export function projectWorkspaceBranchKey(branch: ProjectWorkspaceBranch): string {
  return JSON.stringify([branch.kind, branch.name, branch.commitSha]);
}

/** Checks bounded unique snapshot identities and safe branch/ref syntax before populating the picker. */
export function validateProjectWorkspaceBranches(value: unknown): ProjectWorkspaceBranches {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    Object.keys(value).some((key) => key !== "branches")) throw new Error("PROJECT_WORKSPACE_BRANCHES_INVALID");

  const branches = (value as Record<string, unknown>)["branches"];
  if (!Array.isArray(branches) || branches.length > MAX_PROJECT_WORKSPACE_BRANCHES) throw new Error("PROJECT_WORKSPACE_BRANCHES_INVALID");
  const seen = new Set<string>();
  for (const branch of branches) {
    if (branch === null || typeof branch !== "object" || Array.isArray(branch) ||
      Object.keys(branch).some((key) => !["kind", "name", "commitSha"].includes(key)) ||
      !["integrated", "candidate", "source"].includes(branch.kind) ||
      typeof branch.name !== "string" || branch.name.length === 0 || branch.name.length > 256 ||
      /[\u0000-\u0020\u007f\\:~^?*\[]/u.test(branch.name) || branch.name.includes("..") || branch.name.includes("@{") ||
      branch.name.startsWith("-") || branch.name.startsWith("/") || branch.name.endsWith("/") || branch.name.endsWith(".") ||
      branch.name.split("/").some((part: string) => part === "" || part.startsWith(".") || part.endsWith(".lock")) ||
      (branch.kind === "source" && !/^refs\/(heads|remotes)\/.+/u.test(branch.name)) ||
      typeof branch.commitSha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(branch.commitSha)) {
      throw new Error("PROJECT_WORKSPACE_BRANCHES_INVALID");
    }
    const key = projectWorkspaceBranchKey(branch as ProjectWorkspaceBranch);
    if (seen.has(key)) throw new Error("PROJECT_WORKSPACE_BRANCHES_INVALID");
    seen.add(key);
  }
  return { branches: branches as ProjectWorkspaceBranch[] };
}

const RESULT_KINDS: Readonly<Record<ProjectWorkspaceSearchKind, string>> = { files: "file", symbols: "symbol", functions: "function",
  references: "reference", definitions: "definition" };

/** Binds results to the requested query/revision, validates coverage and rejects malformed or reserved-metadata paths. */
export function validateProjectWorkspaceSearchResponse(
  value: unknown,
  expected: { readonly kind: ProjectWorkspaceSearchKind; readonly query: string; readonly workspaceRevision?: string },
): ProjectWorkspaceSearchResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  const response = value as Record<string, unknown>;
  if (Object.keys(response).sort().join(",") !== "coverage,kind,query,results,truncated,workspaceRevision" ||
      response["kind"] !== expected.kind || response["query"] !== expected.query || typeof response["truncated"] !== "boolean" ||
      !Array.isArray(response["results"]) || response["results"].length > MAX_PROJECT_WORKSPACE_SEARCH_RESULTS) {
    throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  }
  projectWorkspaceRevision(response["workspaceRevision"]);
  if (expected.workspaceRevision !== undefined && response["workspaceRevision"] !== expected.workspaceRevision) throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  const coverage = response["coverage"];
  if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  const coverageRecord = coverage as Record<string, unknown>;
  if (Object.keys(coverageRecord).sort().join(",") !== "semanticLanguages,textualFallback" || coverageRecord["textualFallback"] !== true ||
      !Array.isArray(coverageRecord["semanticLanguages"]) || coverageRecord["semanticLanguages"].length !== 2 ||
      coverageRecord["semanticLanguages"][0] !== "typescript" || coverageRecord["semanticLanguages"][1] !== "javascript") {
    throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
  }
  for (const raw of response["results"]) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
    const result = raw as Record<string, unknown>, path = projectRelativePath(result["relativePath"]);
    if (path.split("/").some((part) => [".git", ".orchestra"].includes(part.toLocaleLowerCase()))) {
      throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
    }
    if (typeof result["name"] !== "string" || result["name"].length === 0 || result["name"].length > 256 ||
        /[\u0000-\u001f\u007f]/u.test(result["name"])) throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
    if (result["kind"] === "file") {
      if (expected.kind !== "files" || Object.keys(result).sort().join(",") !== "kind,name,relativePath" || result["name"] !== path.split("/").at(-1)) {
        throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
      }
      continue;
    }
    if ((result["kind"] !== "symbol" && result["kind"] !== "function" && result["kind"] !== "reference" && result["kind"] !== "definition") ||
        Object.keys(result).sort().join(",") !== "column,kind,line,name,relativePath,resolution,snippet" ||
        !Number.isSafeInteger(result["line"]) || (result["line"] as number) < 1 || (result["line"] as number) > 1_000_000 ||
        !Number.isSafeInteger(result["column"]) || (result["column"] as number) < 1 || (result["column"] as number) > 1_000_000 ||
        typeof result["snippet"] !== "string" || result["snippet"].length > 1_024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(result["snippet"]) ||
        (result["kind"] === "symbol" && result["resolution"] !== "semantic" && result["resolution"] !== "textual") ||
        (result["kind"] === "function" && result["resolution"] !== "syntax" && result["resolution"] !== "textual") ||
        (result["kind"] === "reference" && result["resolution"] !== "semantic" && result["resolution"] !== "textual") ||
        (result["kind"] === "definition" && result["resolution"] !== "semantic" && result["resolution"] !== "syntax" && result["resolution"] !== "textual") ||
        // Each kind of search returns its own kind of result.
        result["kind"] !== RESULT_KINDS[expected.kind]) {
      throw new Error("PROJECT_WORKSPACE_SEARCH_INVALID");
    }
  }
  return value as ProjectWorkspaceSearchResponse;
}

/** Accepts normalized slash-separated relative paths, with the empty root marker only when explicitly allowed. */
export function projectRelativePath(value: unknown, allowRoot = false): string {
  if (value === "" && allowRoot) return "";
  if (typeof value !== "string" || value.length === 0 || value.length > 1_024 ||
      /[\\:\u0000-\u001f\u007f]/u.test(value) ||
      value.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error("PROJECT_WORKSPACE_PATH_INVALID");
  }
  return value;
}

/** Bounds opaque workspace revision text without interpreting it as a branch or filesystem path. */
export function projectWorkspaceRevision(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("PROJECT_WORKSPACE_REVISION_INVALID");
  }
  return value;
}

/** Defensive validation also applies to injected adapters, before names reach the tree. */
export function validateProjectWorkspaceDirectory(
  value: ProjectWorkspaceDirectory,
  expected: { readonly projectId: string; readonly relativePath: string; readonly workspaceRevision?: string },
): ProjectWorkspaceDirectory {
  if (value === null || typeof value !== "object" ||
      value.projectId !== expected.projectId || value.relativePath !== expected.relativePath ||
      !Array.isArray(value.entries) || value.entries.length > MAX_PROJECT_DIRECTORY_ENTRIES ||
      (expected.workspaceRevision !== undefined && value.workspaceRevision !== expected.workspaceRevision)) {
    throw new Error("PROJECT_WORKSPACE_DIRECTORY_INVALID");
  }
  projectRelativePath(value.relativePath, true);
  projectWorkspaceRevision(value.workspaceRevision);
  const paths = new Set<string>();
  for (const entry of value.entries) {
    if (entry === null || typeof entry !== "object" ||
        (entry.kind !== "directory" && entry.kind !== "file") ||
        typeof entry.name !== "string" || entry.name.length === 0 || entry.name.length > 255 ||
        entry.name.includes("/") ||
        projectRelativePath(entry.relativePath) !== `${value.relativePath === "" ? "" : `${value.relativePath}/`}${entry.name}` ||
        paths.has(entry.relativePath)) {
      throw new Error("PROJECT_WORKSPACE_DIRECTORY_INVALID");
    }
    paths.add(entry.relativePath);
  }
  if (value.nextCursor !== undefined &&
      (typeof value.nextCursor !== "string" || value.nextCursor.length === 0 ||
       value.nextCursor.length > 2_048 || value.entries.length === 0 || /[\u0000-\u001f\u007f]/u.test(value.nextCursor))) {
    throw new Error("PROJECT_WORKSPACE_DIRECTORY_INVALID");
  }
  return value;
}

/** Restores a bounded set of valid expansion-cache paths and discards stale or malformed entries. */
export function sanitizeExpandedProjectDirectories(value: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(value)) return [];
  const paths = new Set<string>();
  for (const entry of value.slice(0, MAX_EXPANDED_PROJECT_DIRECTORIES)) {
    try { paths.add(projectRelativePath(entry)); } catch { /* Discard invalid view-cache entries. */ }
  }
  return [...paths];
}
