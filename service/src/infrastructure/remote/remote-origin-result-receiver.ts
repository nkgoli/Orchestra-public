/** Validate signed worker results, retain a quarantine copy, and apply changes to the exact origin attempt workspace. Base-content and checkpoint checks precede replacement; this adapter neither commits nor integrates Git branches. */
// P9-12 — origin-side quarantine, verification, and exact Attempt reconstruction.

import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  STANDARD_SINGLE_FILE_BYTES,
  canonicalRemoteResultTree,
  normalizeRemoteProjectPath,
  validateRemoteResultPackageManifest,
  type RemoteProjectContextCryptography,
  type RemoteProjectContextGrant,
  type RemoteProjectPackageManifest,
  type RemoteResultPackagePolicy,
} from "../../domain/index.js";
import type { RemoteAgentBackendRoute } from "../../ports/index.js";
import type { SecureRemoteResultCollection } from "./secure-tcp-remote-agent-transport.js";

const PRIVATE_PATH = /(?:^|\/)(?:\.env(?:\..*)?|credentials?|secrets?|id_(?:rsa|ed25519)|[^/]+\.(?:pfx|p12|key))$/iu;
const PRIVATE_CONTENT = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[opsu]_[A-Za-z0-9]{30,}|(?:api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_\-]{20,})/u;

export interface RemoteOriginResultReceipt {
  readonly receiptId: string;
  readonly quarantineId: string;
  readonly manifestId: string;
  readonly manifestSha256: string;
  readonly attemptId: string;
  readonly originAttemptRef: string;
  readonly reconstructedTreeSha256: string;
  readonly changedPaths: readonly string[];
  readonly reconstructedAtUnixMs: number;
}

/** Identify rejected result authority, content, origin state or reconstruction paths with stable codes. */
export class RemoteOriginResultReceiverError extends Error {
  override readonly name = "RemoteOriginResultReceiverError";
}

/**
 * Treats every returned byte as hostile until its worker signature, exact lease/grant,
 * content digests, base revision, write fence, result tree, and secret scan all pass.
 * The quarantine is durable before any byte reaches the origin Attempt workspace.
 */
export class RemoteOriginResultReceiver {
  readonly #stateRoot: string;
  readonly #cryptography: RemoteProjectContextCryptography;
  readonly #policyFor: (grant: RemoteProjectContextGrant) => RemoteResultPackagePolicy;
  readonly #nowUnixMs: () => number;
  readonly #checkpoints = new Map<string, Map<string, string | null>>();

  /** Require an absolute private-state root and inject manifest verification, result policy and receipt time. */
  constructor(options: {
    readonly stateRoot: string;
    readonly cryptography: RemoteProjectContextCryptography;
    readonly policyFor?: (grant: RemoteProjectContextGrant) => RemoteResultPackagePolicy;
    readonly nowUnixMs?: () => number;
  }) {
    if (!isAbsolute(options.stateRoot)) fail("REMOTE_RESULT_STATE_ROOT_INVALID");
    this.#stateRoot = resolve(options.stateRoot);
    this.#cryptography = options.cryptography;
    this.#policyFor = options.policyFor ?? defaultPolicy;
    this.#nowUnixMs = options.nowUnixMs ?? Date.now;
  }

  /** Validate and quarantine the result, stage eligible path changes, attempt rollback on application failure, then persist checkpoint digests and a reconstruction receipt. */
  async receive(input: {
    readonly route: RemoteAgentBackendRoute;
    readonly grant: RemoteProjectContextGrant;
    readonly projectPackage: RemoteProjectPackageManifest;
    readonly originWorkspacePath: string;
    readonly originOutputPath?: string;
    readonly collection: SecureRemoteResultCollection;
  }): Promise<RemoteOriginResultReceipt> {
    await mkdir(this.#stateRoot, { recursive: true, mode: 0o700 });
    await chmod(this.#stateRoot, 0o700).catch(() => undefined);
    validateCoordinates(input);
    validateRemoteResultPackageManifest({
      manifest: input.collection.manifest,
      grant: input.grant,
      policy: this.#policyFor(input.grant),
      cryptography: this.#cryptography,
    });
    validateSubmission(input.collection);
    const files = assembleFiles(input.collection, this.#cryptography);
    const projectedTreeSha256 = projectResultTree(
      input.projectPackage,
      files,
      this.#cryptography,
    );
    if (projectedTreeSha256 !== input.collection.manifest.resultingTreeSha256) {
      fail("REMOTE_RESULT_TREE_MISMATCH");
    }
    for (const file of files) {
      if (
        PRIVATE_PATH.test(file.path) ||
        (file.bytes !== null && looksPrivate(file.bytes))
      ) fail("REMOTE_RESULT_SECRET_MATERIAL");
    }
    const quarantineId = `quarantine:${input.collection.manifest.manifestSha256.slice(7, 39)}`;
    const quarantinePath = join(
      this.#stateRoot,
      "quarantine",
      input.collection.manifest.manifestSha256.slice(7),
    );
    assertContained(this.#stateRoot, quarantinePath);
    await persistQuarantine(quarantinePath, input.collection, files);
    const originWorkspace = await canonicalDirectory(input.originWorkspacePath);
    const originOutput = input.originOutputPath === undefined
      ? undefined
      : await canonicalDirectory(input.originOutputPath);
    const checkpoint = await this.#checkpoint(input.grant.attemptId);
    const staged: {
      readonly target: string;
      readonly temporary: string;
      readonly replace: boolean;
    }[] = [];
    const deletions: string[] = [];
    const applied: {
      readonly target: string;
      readonly backup: string | null;
    }[] = [];
    const deleted: { readonly target: string; readonly backup: string }[] = [];
    try {
      for (const file of files) {
        const target = mapOriginPath(file.path, originWorkspace, originOutput);
        const disposition = await validateOriginBase(
          target,
          file,
          this.#cryptography,
          checkpoint.get(file.path),
        );
        if (disposition === "alreadyApplied") continue;
        if (file.bytes === null) {
          deletions.push(target);
          continue;
        }
        await ensureSafeParent(
          file.path.startsWith("output/") && originOutput !== undefined
            ? originOutput
            : originWorkspace,
          dirname(target),
        );
        await mkdir(dirname(target), { recursive: true });
        const temporary = `${target}.${randomUUID()}.remote-result`;
        assertContained(dirname(target), temporary);
        await writeFile(temporary, file.bytes, { flag: "wx", mode: file.executable ? 0o755 : 0o644 });
        staged.push({ target, temporary, replace: disposition === "replace" });
      }
      for (const { target, temporary, replace } of staged) {
        const backup = replace ? `${target}.${randomUUID()}.remote-backup` : null;
        if (backup !== null) await rename(target, backup);
        try {
          await rename(temporary, target);
        } catch (error) {
          if (backup !== null) await rename(backup, target).catch(() => undefined);
          throw error;
        }
        applied.push({ target, backup });
      }
      for (const target of deletions) {
        const backup = `${target}.${randomUUID()}.remote-backup`;
        await rename(target, backup);
        deleted.push({ target, backup });
      }
      for (const { backup } of applied) {
        if (backup !== null) await rm(backup, { force: true });
      }
      for (const { backup } of deleted) await rm(backup, { force: true });
    } catch (error) {
      for (const { temporary } of staged) await rm(temporary, { force: true }).catch(() => undefined);
      for (const { target, backup } of [...deleted].reverse()) {
        await rename(backup, target).catch(() => undefined);
      }
      for (const { target, backup } of [...applied].reverse()) {
        await rm(target, { force: true }).catch(() => undefined);
        if (backup !== null) await rename(backup, target).catch(() => undefined);
      }
      throw error;
    }
    const now = this.#nowUnixMs();
    const receipt: RemoteOriginResultReceipt = {
      receiptId: `remote-result-receipt:${input.collection.manifest.manifestSha256.slice(7, 39)}`,
      quarantineId,
      manifestId: input.collection.manifest.manifestId,
      manifestSha256: input.collection.manifest.manifestSha256,
      attemptId: input.grant.attemptId,
      originAttemptRef: `agent/${safeRef(input.grant.taskId)}/${safeRef(input.grant.attemptId)}`,
      reconstructedTreeSha256: projectedTreeSha256,
      changedPaths: files.map(({ path }) => path),
      reconstructedAtUnixMs: now,
    };
    for (const file of files) {
      checkpoint.set(
        file.path,
        file.bytes === null ? null : this.#cryptography.digest(file.bytes),
      );
    }
    await atomicJson(
      join(this.#stateRoot, "checkpoints", `${safeRef(input.grant.attemptId)}.json`),
      { attemptId: input.grant.attemptId, paths: Object.fromEntries(checkpoint) },
    );
    await atomicJson(join(quarantinePath, "receipt.json"), receipt);
    return receipt;
  }

  /** Load and cache normalized result-path digests for the attempt, treating only a missing checkpoint file as empty state. */
  async #checkpoint(attemptId: string): Promise<Map<string, string | null>> {
    const existing = this.#checkpoints.get(attemptId);
    if (existing !== undefined) return existing;
    const loaded = new Map<string, string | null>();
    try {
      const value: unknown = JSON.parse(await readFile(
        join(this.#stateRoot, "checkpoints", `${safeRef(attemptId)}.json`),
        "utf8",
      ));
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        fail("REMOTE_RESULT_CHECKPOINT_INVALID");
      }

      const paths = (value as Record<string, unknown>)["paths"];
      if (typeof paths !== "object" || paths === null || Array.isArray(paths)) {
        fail("REMOTE_RESULT_CHECKPOINT_INVALID");
      }
      for (const [path, digest] of Object.entries(paths)) {
        normalizeRemoteProjectPath(path);
        if (digest !== null && (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(digest))) {
          fail("REMOTE_RESULT_CHECKPOINT_INVALID");
        }
        loaded.set(path, digest);
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    this.#checkpoints.set(attemptId, loaded);
    return loaded;
  }
}

interface AssembledFile {
  readonly path: string;
  readonly operation: "added" | "modified" | "deleted";
  readonly bytes: Uint8Array | null;
  readonly baseContentSha256: string | null;
  readonly executable: boolean;
}

/** Match the result’s attempt and package with the exact project, worker, runtime, lease and context-grant route. */
function validateCoordinates(input: {
  readonly route: RemoteAgentBackendRoute;
  readonly grant: RemoteProjectContextGrant;
  readonly projectPackage: RemoteProjectPackageManifest;
  readonly originWorkspacePath: string;
  readonly collection: SecureRemoteResultCollection;
}): void {
  const { route, grant, projectPackage, collection } = input;
  if (
    !isAbsolute(input.originWorkspacePath) ||
    route.organizationId !== grant.organizationId ||
    route.projectId !== grant.projectId ||
    route.workerNodeId !== grant.workerNodeId ||
    route.workerPeerId !== grant.workerPeerId ||
    route.runtimeId !== grant.runtimeId ||
    route.leaseId !== grant.leaseId ||
    route.leaseGeneration !== grant.leaseGeneration ||
    route.contextGrantSha256 !== grant.grantSha256 ||
    projectPackage.manifestSha256 !== grant.projectPackageManifestSha256 ||
    collection.manifest.attemptId !== grant.attemptId
  ) fail("REMOTE_RESULT_AUTHORITY_INVALID");
}

/** Require the notification submission’s manifest, lease, base revision and resulting tree to match the sealed result. */
function validateSubmission(collection: SecureRemoteResultCollection): void {
  const { manifest, submission } = collection;
  if (
    submission.attemptId !== manifest.attemptId ||
    submission.leaseId !== manifest.leaseId ||
    submission.leaseGeneration !== manifest.leaseGeneration ||
    submission.resultManifestId !== manifest.manifestId ||
    submission.resultManifestSha256 !== manifest.manifestSha256 ||
    submission.baseRevision !== manifest.baseRevision ||
    submission.resultingTreeSha256 !== manifest.resultingTreeSha256
  ) fail("REMOTE_RESULT_SUBMISSION_INVALID");
}

/** Require exactly the declared chunk set and verify every chunk, assembled byte length and file digest before returning content. */
function assembleFiles(
  collection: SecureRemoteResultCollection,
  cryptography: RemoteProjectContextCryptography,
): readonly AssembledFile[] {
  const declared = new Set(collection.manifest.entries.flatMap(({ chunkSha256 }) => chunkSha256));
  if (
    collection.chunks.size !== declared.size ||
    [...collection.chunks.keys()].some((digest) => !declared.has(digest))
  ) fail("REMOTE_RESULT_CONTENT_INCOMPLETE");
  return collection.manifest.entries.map((entry) => {
    const path = normalizeRemoteProjectPath(entry.normalizedRelativePath);
    if (entry.operation === "deleted") {
      return {
        path,
        operation: entry.operation,
        bytes: null,
        baseContentSha256: entry.baseContentSha256,
        executable: false,
      };
    }
    const pieces = entry.chunkSha256.map((digest) => {
      const bytes = collection.chunks.get(digest);
      if (bytes === undefined || cryptography.digest(bytes) !== digest) {
        fail("REMOTE_RESULT_CHUNK_INVALID");
      }
      return Buffer.from(bytes);
    });
    const bytes = new Uint8Array(Buffer.concat(pieces));
    if (
      bytes.byteLength !== entry.byteLength ||
      entry.contentSha256 === null ||
      cryptography.digest(bytes) !== entry.contentSha256
    ) fail("REMOTE_RESULT_FILE_INVALID");
    return {
      path,
      operation: entry.operation,
      bytes,
      baseContentSha256: entry.baseContentSha256,
      executable: entry.executable,
    };
  });
}

/** Apply declared operations to the source package’s metadata, checking base digests and hashing the projected resulting tree. */
function projectResultTree(
  projectPackage: RemoteProjectPackageManifest,
  files: readonly AssembledFile[],
  cryptography: RemoteProjectContextCryptography,
): string {
  const projected = new Map(projectPackage.entries.map((entry) => [
    entry.normalizedRelativePath,
    { contentSha256: entry.contentSha256, executable: entry.executable },
  ]));
  for (const file of files) {
    const base = projected.get(file.path);
    if (
      file.operation === "added"
        ? base !== undefined || file.baseContentSha256 !== null
        : base === undefined || base.contentSha256 !== file.baseContentSha256
    ) fail("REMOTE_RESULT_BASE_MISMATCH");
    if (file.operation === "deleted") projected.delete(file.path);
    else projected.set(file.path, {
      contentSha256: cryptography.digest(file.bytes!),
      executable: file.executable,
    });
  }
  return cryptography.digest(canonicalRemoteResultTree([...projected].map(([path, value]) => ({
    normalizedRelativePath: path,
    contentSha256: value.contentSha256,
    executable: value.executable,
  }))));
}

/** Write the validated manifest, submission and assembled content beneath the result-digest directory before modifying origin files. */
async function persistQuarantine(
  path: string,
  collection: SecureRemoteResultCollection,
  files: readonly AssembledFile[],
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    await mkdir(path, { recursive: false, mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  }
  await chmod(path, 0o700).catch(() => undefined);
  await atomicJson(join(path, "manifest.json"), collection.manifest);
  await atomicJson(join(path, "submission.json"), collection.submission);
  const contentRoot = join(path, "content");
  await mkdir(contentRoot, { recursive: true, mode: 0o700 });
  for (const file of files) {
    if (file.bytes === null) continue;
    const destination = join(contentRoot, ...file.path.split("/"));
    assertContained(contentRoot, destination);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, file.bytes, { flag: "w", mode: 0o600 });
  }
}

/** Distinguish a missing/new path, identical replay, prior checkpoint content and matching base; refuse replacement of unrelated current bytes. */
async function validateOriginBase(
  target: string,
  file: AssembledFile,
  cryptography: RemoteProjectContextCryptography,
  checkpointDigest: string | null | undefined,
): Promise<"apply" | "replace" | "alreadyApplied"> {
  let current: Uint8Array | null = null;
  try {
    const stat = await lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) fail("REMOTE_RESULT_ORIGIN_PATH_INVALID");
    current = new Uint8Array(await readFile(target));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  if (file.operation === "added") {
    if (current === null) return "apply";
    if (file.bytes !== null && cryptography.digest(current) === cryptography.digest(file.bytes)) {
      return "alreadyApplied";
    }
    if (checkpointDigest !== null && checkpointDigest !== undefined &&
      cryptography.digest(current) === checkpointDigest) return "replace";
    fail("REMOTE_RESULT_ORIGIN_BASE_CHANGED");
  }
  if (file.operation === "deleted" && current === null) return "alreadyApplied";
  if (file.bytes !== null && current !== null &&
    cryptography.digest(current) === cryptography.digest(file.bytes)) {
    return "alreadyApplied";
  }
  if (
    checkpointDigest !== undefined &&
    ((checkpointDigest === null && current === null) ||
      (checkpointDigest !== null && current !== null &&
        cryptography.digest(current) === checkpointDigest))
  ) return file.operation === "deleted" ? "apply" : "replace";
  if (
    current === null ||
    file.baseContentSha256 === null ||
    cryptography.digest(current) !== file.baseContentSha256
  ) fail("REMOTE_RESULT_ORIGIN_BASE_CHANGED");
  return file.operation === "deleted" ? "apply" : "replace";
}

/** Map normalized result paths into the origin workspace or its separately bound output root with containment checks. */
function mapOriginPath(path: string, workspace: string, output: string | undefined): string {
  const normalized = normalizeRemoteProjectPath(path);
  if (output !== undefined && (normalized === "output" || normalized.startsWith("output/"))) {
    const suffix = normalized === "output" ? [] : normalized.slice("output/".length).split("/");
    const target = join(output, ...suffix);
    assertContained(output, target);
    return target;
  }
  const target = join(workspace, ...normalized.split("/"));
  assertContained(workspace, target);
  return target;
}

/** Check existing parent components for directories without symbolic links, stopping at the first missing component. */
async function ensureSafeParent(root: string, parent: string): Promise<void> {
  assertContained(root, parent);
  const relation = relative(root, parent);
  let cursor = root;
  for (const segment of relation.split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) fail("REMOTE_RESULT_ORIGIN_PATH_INVALID");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
  }
}

/** Require an absolute origin path and resolve it to its canonical filesystem location. */
async function canonicalDirectory(path: string): Promise<string> {
  if (!isAbsolute(path)) fail("REMOTE_RESULT_ORIGIN_PATH_INVALID");
  return realpath(path);
}

/** Write private-mode JSON to a unique temporary file and rename it into place; no fsync is performed here. */
async function atomicJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => undefined);
}

/** Apply the grant’s classification, executable-path scope and result budget within fixed file/chunk ceilings. */
function defaultPolicy(grant: RemoteProjectContextGrant): RemoteResultPackagePolicy {
  return {
    policyVersion: grant.policyVersion,
    maximumFileCount: 4_096,
    maximumFileBytes: STANDARD_SINGLE_FILE_BYTES,
    maximumTotalBytes: Math.min(grant.budgets.resultLimitBytes, 256 * 1024 * 1024),
    maximumChunkBytes: 1024 * 1024,
    allowedClassifications: [grant.classification],
    allowedExecutablePathPrefixes: grant.writePaths,
    quarantineRetentionMs: 30 * 24 * 60 * 60 * 1_000,
  };
}

/** Check known secret patterns in the first two MiB of content without NUL bytes; filename checks run separately. */
function looksPrivate(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0 || bytes.includes(0)) return false;
  return PRIVATE_CONTENT.test(Buffer.from(bytes).toString("utf8", 0, Math.min(bytes.byteLength, 2 * 1024 * 1024)));
}

/** Bound and sanitize Task/attempt strings for receipt labels and checkpoint filenames. */
function safeRef(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, "-").slice(0, 128);
}

/** Reject a target outside the resolved origin or quarantine root. */
function assertContained(root: string, target: string): void {
  const relation = relative(resolve(root), resolve(target));
  if (relation === "" || (!relation.startsWith(`..${sep}`) && relation !== ".." && !isAbsolute(relation))) return;
  fail("REMOTE_RESULT_PATH_ESCAPE");
}

/** Throw a stable result-receiver error without returned file content. */
function fail(code: string): never {
  throw new RemoteOriginResultReceiverError(code);
}
