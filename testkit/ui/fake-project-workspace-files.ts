/** Workspace browser fixtures serve injected tree pages or scripted reads without filesystem access. */

import type { ProjectArtifactEntry, ProjectArtifactList, ProjectArtifactRead } from "@orchestra/schemas/wire/artifacts";
import type { ProjectArtifactMedia, ProjectWorkspaceDirectory, ProjectWorkspaceEditing, ProjectWorkspaceFilesPort, ProjectWorkspaceSearchResponse,
  ProjectWorkspaceTextFile } from "../../app/src/core/project-workspace-files.js";
import type { OutputFileContent, OutputMediaContent } from "../../app/src/core/workspace-tabs.js";

type DirectoryRequest = Parameters<ProjectWorkspaceFilesPort["listDirectory"]>[0];
type FileRequest = Parameters<ProjectWorkspaceFilesPort["readFile"]>[0];
type SearchRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["searchFolder"]>>[0];
type ArtifactListRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["listArtifacts"]>>[0];
type ArtifactReadRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["readArtifact"]>>[0];
type LinkedFileRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["readLinkedFile"]>>[0];
type CurrentFileRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["readCurrentFile"]>>[0];
type WriteRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["writeFile"]>>[0];
type DeleteRequest = Parameters<NonNullable<ProjectWorkspaceFilesPort["deleteFile"]>>[0];

/** ADR-387: one current file of the fake folder, as its text (with any byte-order mark) and how the client would edit it. */
export interface FakeCurrentFile {
  readonly content: string;
  readonly language?: string;
  readonly editing?: ProjectWorkspaceEditing;
}

/** The fence the service keeps for a file: the SHA-256 of its bytes. */
async function contentSha256(content: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A scripted artifact's media kind, as the service's catalog sorts them for the folder filter. */
function mediaKind(artifact: ProjectArtifactEntry): ProjectArtifactMedia {
  const mediaType = artifact.mediaType?.toLowerCase();
  if (mediaType === undefined) return "other";
  if (mediaType.startsWith("image/")) return "image";
  if (mediaType === "application/json" || mediaType.endsWith("+json") || mediaType === "text/csv") return "data";
  return mediaType.startsWith("text/") || mediaType === "application/pdf" ? "document" : "other";
}

/** Deterministic UI fake: recorded scoped reads; scripted delay/failure/hostile responses. */
export class FakeProjectWorkspaceFiles implements ProjectWorkspaceFilesPort {
  readonly directoryRequests: DirectoryRequest[] = [];
  readonly fileRequests: FileRequest[] = [];
  readonly searchRequests: SearchRequest[] = [];
  /** ADR-316 step 2: the artifact catalog's lists, reads and previews, recorded in order. */
  readonly artifactListRequests: ArtifactListRequest[] = [];
  readonly artifactReadRequests: ArtifactReadRequest[] = [];
  readonly artifactMediaRequests: ArtifactReadRequest[] = [];
  readonly linkedFileRequests: LinkedFileRequest[] = [];
  readonly linkedFiles = new Map<string, OutputFileContent>();
  linkedFileHandler?: (request: LinkedFileRequest) => Promise<OutputFileContent>;
  /** Scripted catalog entries, newest first. */
  artifacts: readonly ProjectArtifactEntry[] = [];
  /** What an artifact, or one file of a deliverable as `<id>#<path>`, reads as: content, or an image or PDF to preview. */
  artifactReads: ReadonlyMap<string, ProjectArtifactRead | OutputMediaContent> = new Map();
  /** Lists (`list:<type>`) and reads (`<id>`) that fail, until removed. */
  readonly failingArtifacts = new Set<string>();
  /** Artifacts one page holds. */
  artifactPage = 50;
  directoryHandler?: (request: DirectoryRequest) => Promise<ProjectWorkspaceDirectory>;
  fileHandler?: (request: FileRequest) => Promise<OutputFileContent>;
  searchHandler?: (request: SearchRequest) => Promise<ProjectWorkspaceSearchResponse>;
  /** ADR-387: the folder's current files by path; saves and deletions change them under the per-file fence. */
  readonly currentFiles = new Map<string, FakeCurrentFile>();
  readonly currentFileRequests: CurrentFileRequest[] = [];
  readonly writeRequests: WriteRequest[] = [];
  readonly deleteRequests: DeleteRequest[] = [];
  /** The next save or deletion fails with this code, once. */
  commandFailure?: string;
  /** A save or deletion waits for this before it lands, so a test can act while it runs. */
  commandGate?: Promise<void>;

  /** Retain the supplied directory fixtures by reference for default tree reads. */
  constructor(readonly directories: readonly ProjectWorkspaceDirectory[] = []) {}

  /** Explicit saved-file reads retain the project coordinate; scripted handlers can model delayed or failed reads. */
  async readLinkedFile(request: LinkedFileRequest): Promise<OutputFileContent> {
    this.linkedFileRequests.push(request);
    request.signal.throwIfAborted();
    if (this.linkedFileHandler !== undefined) return this.linkedFileHandler(request);
    const value = this.linkedFiles.get(`${request.projectId}\0${request.reference}`);
    if (value === undefined) throw new Error("PROJECT_LINKED_FILE_UNAVAILABLE");
    return structuredClone(value);
  }

  /** Use an explicit handler first, otherwise check cancellation and return an exact nonpaginated directory fixture. */
  async listDirectory(request: DirectoryRequest): Promise<ProjectWorkspaceDirectory> {
    this.directoryRequests.push(request);
    if (this.directoryHandler !== undefined) return this.directoryHandler(request);
    if (request.signal.aborted) throw new Error("ABORTED");
    const directory = this.directories.find((value) => value.projectId === request.projectId &&
      value.relativePath === request.relativePath &&
      (request.workspaceRevision === undefined || value.workspaceRevision === request.workspaceRevision));
    if (directory === undefined || request.cursor !== undefined) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    return structuredClone(directory);
  }

  /** Record the original request and require a scripted content handler. */
  async readFile(request: FileRequest): Promise<OutputFileContent> {
    this.fileRequests.push(request);
    if (this.fileHandler !== undefined) return this.fileHandler(request);
    throw new Error("PROJECT_WORKSPACE_FILE_UNAVAILABLE");
  }

  /** Record the original search and require a scripted result handler. */
  async searchFolder(request: SearchRequest): Promise<ProjectWorkspaceSearchResponse> {
    this.searchRequests.push(request);
    if (this.searchHandler !== undefined) return this.searchHandler(request);
    throw new Error("PROJECT_WORKSPACE_SEARCH_UNAVAILABLE");
  }

  /** ADR-387: a current file as it is now, with its fence; a missing file is unavailable, as the service says. */
  async readCurrentFile(request: CurrentFileRequest): Promise<ProjectWorkspaceTextFile> {
    this.currentFileRequests.push(request);
    if (request.signal.aborted) throw new Error("ABORTED");
    const file = this.currentFiles.get(request.relativePath);
    if (file === undefined) throw new Error("PROJECT_WORKSPACE_FILE_UNAVAILABLE");
    return { relativePath: request.relativePath, content: file.content.replace(/^\uFEFF/u, ""), mediaType: "text/plain",
      language: file.language ?? "text", byteLength: new TextEncoder().encode(file.content).byteLength, truncated: false,
      editing: file.editing ?? { editable: true, lineSeparator: "\n", byteOrderMark: false }, sha256: await contentSha256(file.content) };
  }

  /** ADR-387: save under the fence; text already in place succeeds again, and anything else changed is refused. */
  async writeFile(request: WriteRequest): Promise<{ readonly relativePath: string; readonly sha256: string }> {
    this.writeRequests.push(request);
    await this.#command();
    const current = this.currentFiles.get(request.relativePath);
    if (current?.content !== request.content) {
      const fence = current === undefined ? null : await contentSha256(current.content);
      if (fence !== request.expectedSha256) throw new Error("PROJECT_WORKSPACE_FILE_CHANGED");
      this.currentFiles.set(request.relativePath, { ...current, content: request.content });
    }
    return { relativePath: request.relativePath, sha256: await contentSha256(request.content) };
  }

  /** ADR-387: delete under the fence; a file already gone succeeds again. */
  async deleteFile(request: DeleteRequest): Promise<{ readonly relativePath: string }> {
    this.deleteRequests.push(request);
    await this.#command();
    const current = this.currentFiles.get(request.relativePath);
    if (current !== undefined) {
      if (await contentSha256(current.content) !== request.expectedSha256) throw new Error("PROJECT_WORKSPACE_FILE_CHANGED");
      this.currentFiles.delete(request.relativePath);
    }
    return { relativePath: request.relativePath };
  }

  /** Wait for a scripted gate, then fail once if a failure is scripted. */
  async #command(): Promise<void> {
    await this.commandGate;
    const failure = this.commandFailure;
    if (failure === undefined) return;
    this.commandFailure = undefined;
    throw new Error(failure);
  }

  /** Page the scripted artifacts as the service does: by type, media kind and text, after a cursor, with the counts per type. */
  async listArtifacts(request: ArtifactListRequest): Promise<ProjectArtifactList> {
    this.artifactListRequests.push(request);
    if (request.signal.aborted) throw new Error("ABORTED");
    if (this.failingArtifacts.has(`list:${request.type ?? "all"}`)) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    const text = request.text?.toLocaleLowerCase();
    const matching = this.artifacts.filter((artifact) => (request.type === undefined || artifact.type === request.type) &&
      (request.media === undefined || mediaKind(artifact) === request.media) &&
      (text === undefined || `${artifact.title} ${artifact.summary ?? ""}`.toLocaleLowerCase().includes(text)));
    const start = request.after === undefined ? 0 : matching.findIndex(({ id }) => id === request.after) + 1;
    const page = matching.slice(start, start + this.artifactPage);
    const counts = { input: 0, design: 0, research: 0, asset: 0, deliverable: 0, evidence: 0 };
    for (const { type } of this.artifacts) counts[type] += 1;
    return structuredClone({ artifacts: page, counts, ...(start + this.artifactPage < matching.length ? { next: page.at(-1)!.id } : {}) });
  }

  /** Return what the artifact, or its file, reads as; a preview is not a read. */
  async readArtifact(request: ArtifactReadRequest): Promise<ProjectArtifactRead> {
    this.artifactReadRequests.push(request);
    const value = this.#artifactRead(request);
    if ("kind" in value) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    return structuredClone(value);
  }

  /** Return the image or PDF the artifact, or its file, previews as; a read is not a preview. */
  async readArtifactMedia(request: ArtifactReadRequest): Promise<OutputMediaContent> {
    this.artifactMediaRequests.push(request);
    const value = this.#artifactRead(request);
    if (!("kind" in value)) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    return structuredClone(value);
  }

  /** The scripted value for one read, or the failure it is scripted to have. */
  #artifactRead(request: ArtifactReadRequest): ProjectArtifactRead | OutputMediaContent {
    if (request.signal.aborted) throw new Error("ABORTED");
    if (this.failingArtifacts.has(request.id)) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    const value = this.artifactReads.get(request.path === undefined ? request.id : `${request.id}#${request.path}`);
    if (value === undefined) throw new Error("PROJECT_WORKSPACE_UNAVAILABLE");
    return value;
  }
}

/** Build a fixed nested source/docs tree at one workspace revision. */
export function projectWorkspaceDirectoryFixture(projectId = "project:one"): readonly ProjectWorkspaceDirectory[] {
  return [
    { projectId, relativePath: "", workspaceRevision: "workspace:1", entries: [
      { name: "src", relativePath: "src", kind: "directory" },
      { name: "docs", relativePath: "docs", kind: "directory" },
      { name: "README.md", relativePath: "README.md", kind: "file" },
    ] },
    { projectId, relativePath: "src", workspaceRevision: "workspace:1", entries: [
      { name: "components", relativePath: "src/components", kind: "directory" },
      { name: "App.tsx", relativePath: "src/App.tsx", kind: "file" },
    ] },
    { projectId, relativePath: "src/components", workspaceRevision: "workspace:1", entries: [
      { name: "Header.tsx", relativePath: "src/components/Header.tsx", kind: "file" },
    ] },
    { projectId, relativePath: "docs", workspaceRevision: "workspace:1", entries: [] },
  ];
}
