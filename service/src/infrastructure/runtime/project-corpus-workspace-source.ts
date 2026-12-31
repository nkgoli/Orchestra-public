/** Serve requested committed repository content and admitted Task attachments through the corpus interface. Exact Git object/line coordinates and immutable attachment revisions remain the evidence boundary. */
import { execFile } from "node:child_process";
import { extname } from "node:path";
import { resolve } from "node:path";
import { readGitBlobBatches } from "./git-blob-batch.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "./hardened-git.js";

import {
  canonicalize,
  DEFAULT_ADJUSTABLE_LIMITS,
  limitAmount,
  type AdjustableLimitsPort,
  type CanonicalValue,
  type CorpusRepositoryLocator,
  type CorpusSourceDocument,
  type CorpusSourceKind,
  type CorpusSourceReference,
} from "../../domain/index.js";
import type {
  FindingsSource, ProjectCorpusAuthorityContext,
  ProjectCorpusCollection,
  ProjectCorpusLaneProjection,
  ProjectCorpusRepositorySelector,
  ProjectCorpusSourcePort,
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
} from "../../ports/index.js";

// ADR-327: the repository files and bytes indexed for search are the human's (10,000 files and 64 MiB by default).
/** Shared maximum for a single Git source file in search and the Task source map. */
export const MAX_SOURCE_BODY_BYTES = 240 * 1_024;
const MAX_SYMBOLS = 2_048;
const TEXT_EXTENSIONS = new Set([
  ".c", ".cc", ".cpp", ".cs", ".css", ".go", ".h", ".hpp", ".java",
  ".js", ".json", ".jsx", ".kt", ".md", ".mjs", ".py", ".rb", ".rs",
  ".sql", ".swift", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml",
]);
/** A resolved Git object name: SHA-1 or SHA-256, never revision syntax. */
const OBJECT_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/**
 * The same admission `snapshot` applies, enforced again on the read path so a stored or
 * caller-supplied locator cannot reach a file class the snapshot deliberately refuses.
 */
function admissibleRepositoryPath(relativePath: string): boolean {
  if (
    relativePath.length === 0 ||
    relativePath.length > 1_024 ||
    relativePath.startsWith("-") ||
    relativePath.startsWith("/") ||
    relativePath.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  return TEXT_EXTENSIONS.has(extname(relativePath).toLocaleLowerCase());
}

/** Identify unavailable or invalid repository/attachment evidence without returning command output. */
export class ProjectCorpusWorkspaceError extends Error {
  override readonly name = "ProjectCorpusWorkspaceError";
}

export interface ProjectCorpusRepositorySnapshot {
  readonly revision: string;
  readonly createdAt: string;
  readonly files: readonly ProjectCorpusRepositoryFile[];
}

export interface ProjectCorpusRepositoryFile {
  readonly relativePath: string;
  readonly blobHash: string;
  readonly body: string;
}

export interface ProjectCorpusRepositoryPort {
  snapshot(workspaceRoot: string, targetRef?: string): Promise<ProjectCorpusRepositorySnapshot>;
  read(input: {
    readonly workspaceRoot: string;
    readonly revision: string;
    readonly blobHash: string;
    readonly relativePath: string;
  }): Promise<string | undefined>;
  /** Resolve one exact committed regular source file without enumerating the repository for search. */
  locate?(input: {
    readonly workspaceRoot: string;
    readonly revision: string;
    readonly relativePath: string;
  }): Promise<{ readonly blobHash: string; readonly body: string } | undefined>;
}

/** Exact committed-tree reader. It never reads untracked or dirty working-copy bytes. */
export class GitProjectCorpusRepository implements ProjectCorpusRepositoryPort {
  readonly #cache = new Map<string, { readonly snapshot: ProjectCorpusRepositorySnapshot; readonly bytes: number }>();
  #cacheBytes = 0;
  readonly #pending = new Map<string, Promise<ProjectCorpusRepositorySnapshot>>();

  /** The limits are read at each snapshot. */
  constructor(private readonly limits: AdjustableLimitsPort = DEFAULT_ADJUSTABLE_LIMITS) {}

  /** The repository bounds in force. */
  #bounds(): { readonly files: number; readonly bytes: number } {
    return { files: this.limits.value("repositoryFiles"), bytes: limitAmount(this.limits, "repositoryMegabytes") };
  }

  /** Resolve the requested commit, coalesce reads and cache isolated snapshots under shared entry/byte budgets. */
  async snapshot(workspaceRoot: string, targetRef = "HEAD"): Promise<ProjectCorpusRepositorySnapshot> {
    const revision = await gitText(workspaceRoot, ["rev-parse", "--verify", "--end-of-options", `${targetRef}^{commit}`], 4_096);
    if (!OBJECT_NAME.test(revision)) throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_INVALID");
    const key = `${resolve(workspaceRoot)}\0${revision}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined) { this.#cache.delete(key); this.#cache.set(key, cached); return structuredClone(cached.snapshot); }
    let pending = this.#pending.get(key);
    if (pending === undefined) {
      pending = this.#snapshot(workspaceRoot, revision).then((snapshot) => {
        // A total byte budget permits one larger project without retaining three large trees.
        const bytes = snapshot.files.reduce((total, file) => total + Buffer.byteLength(file.body), 0);
        while (this.#cache.size > 0 && (this.#cache.size >= 3 || this.#cacheBytes + bytes > this.#bounds().bytes)) {
          const oldest = this.#cache.keys().next().value!;
          this.#cacheBytes -= this.#cache.get(oldest)!.bytes;
          this.#cache.delete(oldest);
        }
        this.#cache.set(key, { snapshot, bytes });
        this.#cacheBytes += bytes;
        return snapshot;
      }).finally(() => { this.#pending.delete(key); });
      this.#pending.set(key, pending);
    }
    return structuredClone(await pending);
  }

  /** Enumerate the committed tree and batch-read bounded supported UTF-8 blobs, excluding symlinks and binary content. */
  async #snapshot(workspaceRoot: string, revision: string): Promise<ProjectCorpusRepositorySnapshot> {
    const createdAt = await gitText(workspaceRoot, ["show", "-s", "--format=%cI", revision], 4_096);
    const tree = await gitBuffer(
      workspaceRoot,
      ["ls-tree", "-r", "-l", "-z", "--full-tree", revision],
      16 * 1_024 * 1_024,
    );
    const entries = tree.toString("utf8").split("\0").filter(Boolean);
    const bounds = this.#bounds();
    if (entries.length > bounds.files) {
      throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED");
    }
    const files: ProjectCorpusRepositoryFile[] = [];
    const selected: { relativePath: string; objectId: string; sizeBytes: number }[] = [];
    let totalBytes = 0;
    for (const entry of entries) {
      const match = /^(\d+) blob ([0-9a-f]{40,64})\s+(\d+)\t(.+)$/u.exec(entry);
      if (match === null) continue;
      const [, mode, blobHash, sizeText, relativePath] = match;
      if (mode === "120000" || !admissibleRepositoryPath(relativePath!)) continue;
      const size = Number(sizeText);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_INVALID");
      }
      if (size > MAX_SOURCE_BODY_BYTES) continue;
      if (totalBytes + size > bounds.bytes) throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED");
      selected.push({ relativePath: relativePath!, objectId: blobHash!, sizeBytes: size });
      totalBytes += size;
    }
    for await (const { file, bytes } of readGitBlobBatches(selected,
      (input, maxBuffer) => gitBuffer(workspaceRoot, ["cat-file", "--batch"], maxBuffer, input))) {
      if (bytes.includes(0)) continue;
      let body: string;
      try {
        body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      files.push({ relativePath: file.relativePath, blobHash: file.objectId, body });
    }
    return {
      revision,
      createdAt: new Date(createdAt).toISOString(),
      files: files.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en")),
    };
  }

  /** Retain exact supplied-blob verification for stored citations and callers that already know the object. */
  async read(input: {
    readonly workspaceRoot: string;
    readonly revision: string;
    readonly blobHash: string;
    readonly relativePath: string;
  }): Promise<string | undefined> {
    if (!OBJECT_NAME.test(input.blobHash)) return undefined;
    const located = await this.locate(input);
    return located?.blobHash === input.blobHash ? located.body : undefined;
  }

  /** Resolve one pinned regular blob under the same path/text bounds as search, independently of whole-tree limits. */
  async locate(input: {
    readonly workspaceRoot: string;
    readonly revision: string;
    readonly relativePath: string;
  }): Promise<{ readonly blobHash: string; readonly body: string } | undefined> {
    // No revision grammar, mutable index, path patterns or symlink contents may become
    // a citation. Literal tree lookup also returns the mode before any body is read.
    if (!OBJECT_NAME.test(input.revision) || !admissibleRepositoryPath(input.relativePath)) return undefined;
    try {
      const commit = await gitText(input.workspaceRoot,
        ["rev-parse", "--verify", "--end-of-options", `${input.revision}^{commit}`], 4_096);
      if (commit !== input.revision) return undefined;
      const tree = await gitBuffer(input.workspaceRoot,
        ["ls-tree", "-l", "-z", "--full-tree", commit, "--", `:(literal)${input.relativePath}`], 8 * 1_024);
      const entries = new TextDecoder("utf-8", { fatal: true }).decode(tree).split("\0");
      if (entries.length !== 2 || entries[1] !== "") return undefined;
      const match = /^(100644|100755) blob ((?:[0-9a-f]{40}|[0-9a-f]{64}))\s+(\d+)\t(.+)$/u.exec(entries[0]!);
      if (match === null || match[4] !== input.relativePath) return undefined;
      const blobHash = match[2]!, size = Number(match[3]);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SOURCE_BODY_BYTES) return undefined;
      const bytes = await gitBuffer(input.workspaceRoot, ["cat-file", "blob", blobHash], MAX_SOURCE_BODY_BYTES + 1);
      if (bytes.length !== size || bytes.includes(0)) return undefined;
      return { blobHash, body: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      return undefined;
    }
  }
}

/**
 * On-demand adapters for the exact assigned repository and immutable Task attachments.
 * No cross-project index, provider state, raw Serena output, or live browser state enters it.
 */
export class ProjectCorpusWorkspaceSource implements ProjectCorpusSourcePort {
  readonly #repository: ProjectCorpusRepositoryPort;
  readonly #limits: AdjustableLimitsPort;
  readonly #attachments: Pick<ProjectInputAttachmentStorePort, "readBytes">;
  readonly #digest: (value: string | Uint8Array) => string;
  readonly #now: () => string;
  readonly #projectRepository: ((projectId: string, source?: FindingsSource) => Promise<{ readonly root: string; readonly targetRef: string } | undefined>) | undefined;

  /** Retain repository, attachment, digest and time dependencies plus the canonical project-repository resolver. */
  constructor(input: {
    readonly repository?: ProjectCorpusRepositoryPort;
    readonly attachments: Pick<ProjectInputAttachmentStorePort, "readBytes">;
    readonly digest: (value: string | Uint8Array) => string;
    readonly now: () => string;
    readonly projectRepository?: (projectId: string, source?: FindingsSource) => Promise<{ readonly root: string; readonly targetRef: string } | undefined>;
    readonly limits?: AdjustableLimitsPort;
  }) {
    this.#limits = input.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    this.#repository = input.repository ?? new GitProjectCorpusRepository(input.limits);
    this.#attachments = input.attachments;
    this.#digest = input.digest;
    this.#now = input.now;
    this.#projectRepository = input.projectRepository;
  }

  /** Use the canonical project repository for project scope; otherwise use only the assigned workspace binding. */
  async #repositoryBinding(authority: ProjectCorpusAuthorityContext, revision?: string) {
    if (authority.repositoryScope === "project") {
      try {
        // An unavailable pinned object must never fall through to the live project.
        const pins = authority.findingsSources;
        const source = pins?.find(entry => entry.commitSha === revision);
        if (pins?.length && !source) return undefined;
        const binding = await this.#projectRepository?.(authority.projectId, source);
        if (binding && (!source || binding.targetRef === source.commitSha)) return binding;
      } catch { /* Only a closed reason may cross the agent/diagnostic boundary. */ }
      throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_UNAVAILABLE");
    }
    return authority.workspaceRoot === undefined ? undefined : { root: authority.workspaceRoot, targetRef: "HEAD" };
  }

  /** Keep attachment evidence usable when repository discovery reports a recognized unavailable/limit condition. */
  async collect(authority: ProjectCorpusAuthorityContext, sourceKinds?: readonly CorpusSourceKind[]): Promise<ProjectCorpusCollection> {
    const documents: CorpusSourceDocument[] = [];
    const unavailableSources: ProjectCorpusCollection["unavailableSources"][number][] = [];
    if (sourceKinds === undefined || sourceKinds.includes("repository")) {
      try { documents.push(...await this.list(authority, ["repository"])); }
      catch (error) {
        const reason = error instanceof ProjectCorpusWorkspaceError ? error.message : undefined;
        if (reason !== "PROJECT_CORPUS_REPOSITORY_UNAVAILABLE" && reason !== "PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED") throw error;
        unavailableSources.push({ sourceKind: "repository", reasonCode: reason });
      }
    }
    const attachmentKinds = [...new Set((authority.inputAttachments ?? []).map(attachmentKind))]
      .filter((kind) => sourceKinds === undefined || sourceKinds.includes(kind));
    if (attachmentKinds.length > 0) documents.push(...await this.list(authority, attachmentKinds));
    return { documents, unavailableSources };
  }

  /** Read only requested sources from the authorized repository and explicit input-attachment list. */
  async list(
    authority: ProjectCorpusAuthorityContext,
    sourceKinds?: readonly CorpusSourceKind[],
  ): Promise<readonly CorpusSourceDocument[]> {
    const requested = sourceKinds === undefined ? undefined : new Set(sourceKinds);
    const documents: CorpusSourceDocument[] = [];
    if (sourceKindRequested(requested, "repository")) {
      const revisions = authority.repositoryScope === "project" && authority.findingsSources?.length
        ? new Set(authority.findingsSources.map(source => source.commitSha)) : [undefined];
      // Multiple prerequisite revisions share the same search budget. Exact range
      // verification remains available even when the combined inventory is too large.
      let remainingBytes = limitAmount(this.#limits, "repositoryMegabytes");
      const maxFiles = this.#limits.value("repositoryFiles");
      for (const revision of revisions) {
        const repository = await this.#repositoryBinding(authority, revision);
        if (!repository) continue;
        const snapshot = await this.#repository.snapshot(repository.root, repository.targetRef);
        for (const file of snapshot.files) {
          if (revision !== undefined && (documents.length >= maxFiles || (remainingBytes -= Buffer.byteLength(file.body)) < 0)) {
            throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_LIMIT_EXCEEDED");
          }
          documents.push(this.#repositoryDocument(authority, snapshot, file, "repository"));
        }
      }
    }
    for (const attachment of authority.inputAttachments ?? []) {
      if (!sourceKindRequested(requested, attachmentKind(attachment))) continue;
      documents.push(...await this.#attachmentDocuments(authority, attachment));
    }
    return documents.sort((left, right) => left.reference.sourceId.localeCompare(right.reference.sourceId, "en"));
  }

  /** Re-read the exact repository blob/range or admitted attachment revision before returning cited content. */
  async resolve(authority: ProjectCorpusAuthorityContext, reference: CorpusSourceReference) {
    if (
      (reference.sourceKind === "repository" || reference.sourceKind === "serenaReference") &&
      reference.locator.kind === "repository"
    ) {
      const repository = await this.#repositoryBinding(authority, reference.locator.revision);
      if (repository === undefined) return undefined;
      const body = await this.#repository.read({
        workspaceRoot: repository.root,
        revision: reference.locator.revision,
        blobHash: reference.locator.blobHash,
        relativePath: reference.locator.relativePath,
      });
      if (body === undefined) return undefined;
      const lines = body.split(/\r?\n/u);
      const selected = lines.slice(reference.locator.startLine - 1, reference.locator.endLine).join("\n");
      const document = {
        reference: structuredClone(reference),
        body: selected,
        bodyHash: normalizedDigest(this.#digest(selected)),
        symbols: extractSymbols(selected),
      } satisfies CorpusSourceDocument;
      return document;
    }

    const attachment = (authority.inputAttachments ?? []).find(({ attachmentId, versionId }) =>
      attachmentId === reference.canonicalObjectId && versionId === reference.sourceVersion
    );
    if (attachment === undefined) return undefined;

    const current = (await this.#attachmentDocuments(authority, attachment)).find(({ reference: candidate }) =>
      candidate.sourceId === reference.sourceId
    );
    if (current === undefined) return undefined;
    // Retrieval timestamps are observation facts, not attachment identity. Preserve the exact
    // committed citation while the immutable version and bytes above still resolve.
    return { ...current, reference: structuredClone(reference) };
  }

  /** Advertise deterministic retrieval lane versions for the content this adapter provides. */
  async lanes(_authority: ProjectCorpusAuthorityContext): Promise<ProjectCorpusLaneProjection> {
    return {
      available: ["lexical", "metadata", "embedding", "symbol"],
      unavailable: [],
      versions: ["lexical:v1", "metadata:v1", "embedding:hash64-v1", "symbol:verified-declaration-v1"],
    };
  }

  /** Check a proposed repository range and optional extracted symbol against exact committed bytes before minting a citation. */
  async verifyRepositoryReference(
    authority: ProjectCorpusAuthorityContext,
    candidate: ProjectCorpusRepositorySelector,
  ): Promise<CorpusSourceDocument | undefined> {
    if (candidate.kind !== "repository") return undefined;
    const repository = await this.#repositoryBinding(authority, candidate.revision);
    if (repository === undefined) return undefined;
    if (
      candidate.startLine < 1 || candidate.endLine < candidate.startLine ||
      candidate.endLine - candidate.startLine > 4_096
    ) return undefined;
    const coordinates = { workspaceRoot: repository.root, revision: candidate.revision, relativePath: candidate.relativePath };
    const located = candidate.blobHash === undefined ? await this.#repository.locate?.(coordinates) : undefined;
    const blobHash = candidate.blobHash ?? located?.blobHash;
    if (blobHash === undefined || !OBJECT_NAME.test(blobHash)) return undefined;
    const fullBody = candidate.blobHash === undefined ? located?.body :
      await this.#repository.read({ ...coordinates, blobHash });
    if (fullBody === undefined) return undefined;
    // Optional discovery ends here: durable citations always name the actual complete
    // immutable locator, identical to a request that supplied this same blob hash.
    const locator: CorpusRepositoryLocator = { ...candidate, blobHash };
    const lines = fullBody.split(/\r?\n/u);
    if (candidate.endLine > lines.length) return undefined;
    const body = lines.slice(candidate.startLine - 1, candidate.endLine).join("\n");
    if (Buffer.byteLength(body, "utf8") > 64 * 1_024) return undefined;
    const symbols = extractSymbols(body);
    if (candidate.symbol !== undefined && !symbols.includes(candidate.symbol)) return undefined;
    const bodyHash = normalizedDigest(this.#digest(body));
    const sourceId = sourceIdentifier(this.#digest, {
      projectId: authority.projectId,
      sourceKind: "serenaReference",
      candidate: locator,
      bodyHash,
    });
    return {
      reference: {
        sourceId,
        sourceKind: "serenaReference",
        canonicalObjectId: `repository:${digestSuffix(normalizedDigest(this.#digest(locator.relativePath)))}`,
        sourceVersion: locator.revision,
        contentHash: normalizedDigest(this.#digest(fullBody)),
        artifactRef: `repository-blob:${locator.blobHash}`,
        provenanceRef: `serena-candidate:${digestSuffix(normalizedDigest(this.#digest(canonicalize(locator as unknown as CanonicalValue)))).slice(0, 48)}`,
        classification: "internal",
        locality: `project:${authority.projectId}`,
        locator: structuredClone(locator),
        sourceCreatedAt: this.#now(),
        observedAt: this.#now(),
        adapterVersion: "serena-canonical-verifier:v1",
        parserVersion: "utf8-source:v1",
        standing: "current",
      },
      body,
      bodyHash,
      symbols,
    };
  }

  /** Bind a committed file’s revision, blob and full line range into a project-scoped corpus source. */
  #repositoryDocument(
    authority: ProjectCorpusAuthorityContext,
    snapshot: ProjectCorpusRepositorySnapshot,
    file: ProjectCorpusRepositoryFile,
    sourceKind: "repository" | "serenaReference",
  ): CorpusSourceDocument {
    const bodyHash = normalizedDigest(this.#digest(file.body));
    const sourceId = sourceIdentifier(this.#digest, {
      projectId: authority.projectId,
      sourceKind,
      revision: snapshot.revision,
      blobHash: file.blobHash,
      relativePath: file.relativePath,
      bodyHash,
    });
    return {
      reference: {
        sourceId,
        sourceKind,
        canonicalObjectId: `repository:${digestSuffix(normalizedDigest(this.#digest(file.relativePath)))}`,
        sourceVersion: snapshot.revision,
        contentHash: normalizedDigest(this.#digest(file.body)),
        artifactRef: `repository-blob:${file.blobHash}`,
        provenanceRef: `repository-revision:${snapshot.revision}`,
        classification: "internal",
        locality: `project:${authority.projectId}`,
        locator: {
          kind: "repository",
          revision: snapshot.revision,
          blobHash: file.blobHash,
          relativePath: file.relativePath,
          startLine: 1,
          endLine: Math.max(1, file.body.split(/\r?\n/u).length),
        },
        sourceCreatedAt: snapshot.createdAt,
        observedAt: this.#now(),
        adapterVersion: "git-committed-tree:v1",
        parserVersion: "utf8-source:v1",
        standing: "current",
      },
      body: file.body,
      bodyHash,
      symbols: extractSymbols(file.body),
    };
  }

  /** Verify admitted attachment bytes and turn supported text/PDF extraction into version-bound retrieval chunks. */
  async #attachmentDocuments(
    authority: ProjectCorpusAuthorityContext,
    attachment: ProjectInputAttachmentReference,
  ): Promise<readonly CorpusSourceDocument[]> {
    const bytes = await this.#attachments.readBytes({
      projectId: authority.projectId,
      attachmentId: attachment.attachmentId,
    });
    if (bytes === undefined || normalizedDigest(this.#digest(bytes)) !== attachment.contentDigest) return [];
    const kind = attachmentKind(attachment);
    const decodedText = kind === "pdf" ? undefined : decodeText(bytes);
    const parts: readonly { readonly body: string; readonly part: number; readonly page?: number }[] = kind === "pdf"
      ? extractPdfPages(bytes).flatMap(({ page, body }) =>

          chunkText(body).map((chunk, index) => ({ ...chunk, page, part: index + 1 })))
      : (decodedText === undefined
          ? []
          : chunkText(decodedText).map((chunk, index) => ({ ...chunk, part: index + 1 })));
    return parts.map((chunk, index) => {
      const bodyHash = normalizedDigest(this.#digest(chunk.body));
      const sourceId = sourceIdentifier(this.#digest, {
        projectId: authority.projectId,
        sourceKind: kind,
        attachmentId: attachment.attachmentId,
        versionId: attachment.versionId,
        part: index + 1,
        bodyHash,
      });
      return {
        reference: {
          sourceId,
          sourceKind: kind,
          canonicalObjectId: attachment.attachmentId,
          sourceVersion: attachment.versionId,
          contentHash: attachment.contentDigest,
          artifactRef: `${kind}:${attachment.attachmentId}`,
          provenanceRef: `task-input:${attachment.attachmentId}`,
          classification: "internal",
          locality: `project:${authority.projectId}`,
          locator: kind === "pdf"
            ? {
                kind: "page",
                artifactGeneration: attachment.versionId,
                page: chunk.page!,
                ...(chunk.part === 1 ? {} : { region: `text-chunk:${chunk.part}` }),
              }
            : {
                kind: "document",
                documentId: attachment.attachmentId,
                versionId: attachment.versionId,
                part: `part:${index + 1}`,
              },
          sourceCreatedAt: this.#now(),
          observedAt: this.#now(),
          adapterVersion: "task-attachment:v1",
          parserVersion: kind === "pdf" ? "sealed-pdf-text:v1" : "utf8-document:v1",
          standing: "current",
        },
        body: chunk.body,
        bodyHash,
        symbols: extractSymbols(chunk.body),
      } satisfies CorpusSourceDocument;
    });
  }
}

/** Combine source adapters while preserving explicit unavailability and rejecting conflicting source identities. */
export class CompositeProjectCorpusSource implements ProjectCorpusSourcePort {
  readonly #sources: readonly ProjectCorpusSourcePort[];

  /** Retain source order for deterministic collection and first-success reference resolution. */
  constructor(sources: readonly ProjectCorpusSourcePort[]) {
    this.#sources = [...sources];
  }

  /** Offer a strict list that refuses partial source unavailability instead of silently returning incomplete evidence. */
  async list(
    authority: ProjectCorpusAuthorityContext,
    sourceKinds?: readonly CorpusSourceKind[],
  ): Promise<readonly CorpusSourceDocument[]> {
    const collected = await this.collect(authority, sourceKinds);
    if (collected.unavailableSources.length > 0) throw new ProjectCorpusWorkspaceError(collected.unavailableSources[0]!.reasonCode);
    return collected.documents;
  }

  /** Merge documents by identity, reject unequal duplicates and retain each source’s unavailability reasons. */
  async collect(authority: ProjectCorpusAuthorityContext, sourceKinds?: readonly CorpusSourceKind[]): Promise<ProjectCorpusCollection> {
    const byId = new Map<string, CorpusSourceDocument>();
    const unavailableSources: ProjectCorpusCollection["unavailableSources"][number][] = [];
    for (const source of this.#sources) {
      const collected = source.collect === undefined
        ? { documents: await source.list(authority, sourceKinds), unavailableSources: [] }
        : await source.collect(authority, sourceKinds);
      unavailableSources.push(...collected.unavailableSources);
      for (const document of collected.documents) {
        const current = byId.get(document.reference.sourceId);
        if (current !== undefined && canonicalize(current as unknown as CanonicalValue) !== canonicalize(document as unknown as CanonicalValue)) {
          throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_SOURCE_COLLISION");
        }
        byId.set(document.reference.sourceId, document);
      }
    }
    const documents = [...byId.values()].sort((left, right) =>
      left.reference.sourceId.localeCompare(right.reference.sourceId, "en")
    );
    return { documents, unavailableSources };
  }

  /** Ask adapters in order for the exact reference, returning the first resolved document. */
  async resolve(authority: ProjectCorpusAuthorityContext, reference: CorpusSourceReference) {
    for (const source of this.#sources) {
      const resolved = await source.resolve(authority, reference);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }

  /** Advertise deterministic retrieval lane versions for the content this adapter provides. */
  async lanes(_authority: ProjectCorpusAuthorityContext): Promise<ProjectCorpusLaneProjection> {
    return {
      available: ["lexical", "metadata", "embedding", "symbol"],
      unavailable: [],
      versions: ["lexical:v1", "metadata:v1", "embedding:hash64-v1", "symbol:verified-declaration-v1"],
    };
  }

  /** Ask capable adapters to verify the proposed repository reference without inventing one when none can. */
  async verifyRepositoryReference(
    authority: ProjectCorpusAuthorityContext,
    candidate: ProjectCorpusRepositorySelector,
  ): Promise<CorpusSourceDocument | undefined> {
    for (const source of this.#sources) {
      const verified = await source.verifyRepositoryReference?.(authority, candidate);
      if (verified !== undefined) return verified;
    }
    return undefined;
  }
}

/** Classify admitted attachment media/naming conventions for retrieval; the label grants no execution authority. */
function attachmentKind(reference: ProjectInputAttachmentReference): CorpusSourceKind {
  const name = reference.safeName.toLocaleLowerCase("en-US");
  if (reference.detectedMediaType === "application/pdf") return "pdf";
  if (name.startsWith("browser-capture-") || name.includes(".browser-capture.")) return "browserCapture";
  if (name.startsWith("evidence-") || name.includes(".evidence.")) return "evidence";
  if (name.startsWith("artifact-") || name.includes(".artifact.")) return "artifact";
  return "attachment";
}

/** Apply an optional retrieval-kind filter without interpreting source contents. */
function sourceKindRequested(
  requested: ReadonlySet<CorpusSourceKind> | undefined,
  sourceKind: CorpusSourceKind,
): boolean {
  return requested === undefined || requested.has(sourceKind);
}

/** Accept only NUL-free, strictly decoded UTF-8 attachment text. */
function decodeText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Extract supported uncompressed PDF page text; page ordinals follow extracted nonempty page objects, not a full PDF page-tree traversal. */
function extractPdfPages(bytes: Uint8Array): readonly { readonly page: number; readonly body: string }[] {
  if (!Buffer.from(bytes.subarray(0, 5)).equals(Buffer.from("%PDF-", "ascii"))) return [];
  const source = Buffer.from(bytes).toString("latin1");
  const objects = new Map<string, string>();
  for (const match of source.matchAll(/(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b([\s\S]*?)\bendobj\b/gu)) {
    objects.set(`${match[1]}:${match[2]}`, match[3]!);
    if (objects.size > 100_000) return [];
  }
  const pages: { page: number; body: string }[] = [];
  for (const object of objects.values()) {
    if (!/\/Type\s*\/Page\b/u.test(object) || /\/Type\s*\/Pages\b/u.test(object)) continue;
    const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/u.exec(object)?.[1];
    if (contents === undefined) continue;
    const references = [...contents.matchAll(/(\d+)\s+(\d+)\s+R/gu)]
      .map((match) => objects.get(`${match[1]}:${match[2]}`))
      .filter((value): value is string => value !== undefined);
    const text = references.flatMap(pdfStreamText).join("\n").trim();
    if (text.length > 0) pages.push({ page: pages.length + 1, body: text });
  }
  return pages;
}

/** Extract supported PDF literal text operators only from unfiltered streams; this is not a general PDF renderer. */
function pdfStreamText(object: string): readonly string[] {
  const dictionary = object.slice(0, object.indexOf("stream"));
  if (/\/Filter\b/u.test(dictionary)) return [];
  const stream = /\bstream\r?\n([\s\S]*?)\r?\nendstream\b/u.exec(object)?.[1];
  if (stream === undefined) return [];
  const pieces: string[] = [];
  for (const match of stream.matchAll(/\(((?:\\.|[^\\()])*)\)\s*(?:Tj|')/gu)) {
    pieces.push(unescapePdfLiteral(match[1]!));
    if (pieces.join("\n").length > MAX_SOURCE_BODY_BYTES) break;
  }
  for (const match of stream.matchAll(/\[((?:[^\]]|\\\])*)\]\s*TJ/gu)) {
    const joined = [...match[1]!.matchAll(/\(((?:\\.|[^\\()])*)\)/gu)]
      .map((piece) => unescapePdfLiteral(piece[1]!))
      .join("");
    if (joined.length > 0) pieces.push(joined);
  }
  return pieces;
}

/** Decode the supported named and octal PDF literal escapes. */
function unescapePdfLiteral(value: string): string {
  return value
    .replace(/\\([nrtbf()\\])/gu, (_whole, escaped: string) => ({
      n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\",
    })[escaped] ?? escaped)
    .replace(/\\([0-7]{1,3})/gu, (_whole, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Group text by the body-byte target, splitting oversized lines into fixed character slices. */
function chunkText(value: string): readonly { readonly body: string }[] {
  if (Buffer.byteLength(value, "utf8") <= MAX_SOURCE_BODY_BYTES) return [{ body: value }];
  const chunks: { body: string }[] = [];
  let current = "";
  for (const line of value.split(/(?<=\n)/u)) {
    if (Buffer.byteLength(line, "utf8") > MAX_SOURCE_BODY_BYTES) {
      if (current.length > 0) chunks.push({ body: current });
      current = "";
      for (let offset = 0; offset < line.length; offset += 64 * 1_024) {
        chunks.push({ body: line.slice(offset, offset + 64 * 1_024) });
      }
      continue;
    }
    if (Buffer.byteLength(current + line, "utf8") > MAX_SOURCE_BODY_BYTES) {
      chunks.push({ body: current });
      current = line;
    } else {
      current += line;
    }
  }
  if (current.length > 0) chunks.push({ body: current });
  return chunks;
}

/** Collect bounded declaration-shaped identifiers with regexes; results are search hints, not semantic analysis. */
function extractSymbols(value: string): readonly string[] {
  const symbols = new Set<string>();
  const patterns = [
    /\b(?:class|interface|type|enum|function|def|fn|struct|trait|record)\s+([A-Za-z_$][\w$]{1,127})/gu,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]{1,127})\s*(?:[:=])/gu,
  ];
  for (const pattern of patterns) {
    for (const match of value.matchAll(pattern)) {
      symbols.add(match[1]!);
      if (symbols.size >= MAX_SYMBOLS) return [...symbols].sort((left, right) => left.localeCompare(right, "en"));
    }
  }
  return [...symbols].sort((left, right) => left.localeCompare(right, "en"));
}

/** Derive a stable source ID from canonical project/content coordinates. */
function sourceIdentifier(
  digest: (value: string | Uint8Array) => string,
  value: Record<string, unknown>,
): string {
  return `corpus-source:${digestSuffix(normalizedDigest(digest(canonicalize(value as CanonicalValue)))).slice(0, 48)}`;
}

/** Remove the normalized hash prefix when building opaque identifiers. */
function digestSuffix(value: string): string {
  return value.slice("sha256:".length);
}

/** Require the injected digest to be a full lowercase SHA-256 value before citation construction. */
function normalizedDigest(value: string): string {
  const normalized = value.startsWith("sha256:") ? value : `sha256:${value}`;
  if (!/^sha256:[a-f0-9]{64}$/u.test(normalized)) {
    throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_DIGEST_INVALID");
  }
  return normalized;
}

/** Decode and trim bounded Git metadata returned by the hardened command path. */
async function gitText(root: string, arguments_: readonly string[], maxBuffer: number): Promise<string> {
  return (await gitBuffer(root, arguments_, maxBuffer)).toString("utf8").trim();
}

/** Run bounded read-only Git commands with optional batch stdin and map failures to a content-free repository error. */
async function gitBuffer(root: string, arguments_: readonly string[], maxBuffer: number, input?: Buffer): Promise<Buffer> {
  try {
    return await new Promise<Buffer>((accept, reject) => {
      const child = execFile("git", [...hardenedGitArguments(["-C", root, ...arguments_])], {
        encoding: "buffer", maxBuffer, windowsHide: true, timeout: 30_000,
        env: hardenedGitEnvironment(process.env),
      }, (error, stdout) => error === null ? accept(Buffer.from(stdout)) : reject(error));
      child.stdin?.on("error", reject);
      child.stdin?.end(input);
    });
  } catch {
    throw new ProjectCorpusWorkspaceError("PROJECT_CORPUS_REPOSITORY_UNAVAILABLE");
  }
}
