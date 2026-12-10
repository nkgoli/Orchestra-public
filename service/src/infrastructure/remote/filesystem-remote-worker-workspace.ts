/** Materialize admitted package bytes into a worker-local staging directory and capture bounded result differences against that package. Workspace bindings are process-local and contain no origin checkout path. */
import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import {
  canonicalRemoteResultTree,
  normalizeRemoteProjectPath,
  type RemoteProjectContextGrant,
  type RemoteProjectContextCryptography,
  type RemoteProjectPackageManifest,
} from "../../domain/index.js";
import type {
  RemoteWorkerMaterializedFile,
  RemoteWorkerResultWorkspacePort,
} from "../../ports/index.js";

interface WorkerWorkspaceBinding {
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly attemptId: string;
  readonly grantSha256: string;
  readonly projectPackageManifestSha256: string;
  readonly workspaceManifestSha256: string;
  readonly baseFiles: ReadonlyMap<string, BoundFile>;
}

interface BoundFile {
  readonly normalizedRelativePath: string;
  readonly bytes: Uint8Array;
  readonly contentSha256: string;
  readonly executable: boolean;
  readonly classification: string;
}

const WORKER_RUNTIME_SEGMENTS = new Set([
  ".git",
  ".orchestra",
  ".coordination",
  ".ssh",
  "node_modules",
]);

/** Report package mismatch, workspace containment and result-bound failures at the worker filesystem boundary. */
export class FilesystemRemoteWorkerWorkspaceError extends Error {
  override readonly name = "FilesystemRemoteWorkerWorkspaceError";
}

/**
 * Worker-side Git-less workspace. Project Package bytes are the only source; no origin
 * repository path, Git metadata, credential, symlink, or special file enters the workspace.
 */
export class FilesystemRemoteWorkerResultWorkspace implements RemoteWorkerResultWorkspacePort {
  readonly #executionRoot: string;
  readonly #cryptography: RemoteProjectContextCryptography;
  readonly #maximumFileCount: number;
  readonly #maximumFileBytes: number;
  readonly #bindings = new Map<string, WorkerWorkspaceBinding>();

  /** Require an absolute execution root and positive file-count/file-size limits before any materialization. */
  constructor(options: {
    readonly executionRoot: string;
    readonly cryptography: RemoteProjectContextCryptography;
    readonly maximumFileCount: number;
    readonly maximumFileBytes: number;
  }) {
    if (!isAbsolute(options.executionRoot)) {
      throw new FilesystemRemoteWorkerWorkspaceError("remote execution root must be absolute");
    }
    this.#executionRoot = resolve(options.executionRoot);
    this.#cryptography = options.cryptography;
    if (
      !Number.isSafeInteger(options.maximumFileCount) || options.maximumFileCount < 1 ||
      !Number.isSafeInteger(options.maximumFileBytes) || options.maximumFileBytes < 1
    ) throw new FilesystemRemoteWorkerWorkspaceError("remote workspace bounds are invalid");
    this.#maximumFileCount = options.maximumFileCount;
    this.#maximumFileBytes = options.maximumFileBytes;
  }

  /** Reuse only an identical registered attempt/package binding; otherwise verify bytes, populate a contained staging directory and rename it into place. */
  async materializeProjectPackage(
    input: Parameters<RemoteWorkerResultWorkspacePort["materializeProjectPackage"]>[0],
  ): Promise<Awaited<ReturnType<RemoteWorkerResultWorkspacePort["materializeProjectPackage"]>>> {
    const key = bindingKey(input.organizationId, input.projectId, input.attemptId);
    const existing = this.#bindings.get(key);
    if (existing !== undefined) {
      if (
        existing.grantSha256 !== input.grant.grantSha256 ||
        existing.projectPackageManifestSha256 !== input.projectPackage.manifestSha256
      ) throw new FilesystemRemoteWorkerWorkspaceError("Attempt workspace changed package identity");
      return {
        workspaceId: existing.workspaceId,
        workspaceManifestSha256: existing.workspaceManifestSha256,
        workspacePath: existing.workspacePath,
      };
    }
    await mkdir(this.#executionRoot, { recursive: true });
    const canonicalRoot = await realpath(this.#executionRoot);
    const workspaceId = opaqueWorkspaceId(input.attemptId, input.grant, this.#cryptography);
    const workspacePath = join(canonicalRoot, workspaceId);
    assertContained(canonicalRoot, workspacePath);
    const temporaryPath = join(canonicalRoot, `.staging-${workspaceId}-${randomUUID()}`);
    assertContained(canonicalRoot, temporaryPath);
    if (
      input.files.length > this.#maximumFileCount ||
      input.files.some((file) => file.bytes.byteLength > this.#maximumFileBytes)
    ) throw new FilesystemRemoteWorkerWorkspaceError("Project Package exceeds worker workspace bounds");
    const baseFiles = normalizeMaterializedFiles(input.files, input.projectPackage, this.#cryptography);
    const workspaceManifestSha256 = this.#cryptography.digest(canonicalRemoteResultTree(
      [...baseFiles.values()].map((file) => ({
        normalizedRelativePath: file.normalizedRelativePath,
        contentSha256: file.contentSha256,
        executable: file.executable,
      })),
    ));
    await mkdir(temporaryPath, { recursive: false });
    try {
      await runBounded(
        [...baseFiles.values()],
        8,

        async (file) => writeRegularFile(
          temporaryPath,
          file.normalizedRelativePath,
          file.bytes,
        ),
      );
      if (
        input.grant.writePaths.some(
          (prefix) => prefix === "." || prefix === "output" || prefix.startsWith("output/"),
        )
      ) {
        await mkdir(join(temporaryPath, "output"), { recursive: true });
      }
      await rename(temporaryPath, workspacePath);
    } catch (error) {
      await rm(temporaryPath, { recursive: true, force: true });
      throw error;
    }
    const binding: WorkerWorkspaceBinding = {
      workspaceId,
      workspacePath,
      organizationId: input.organizationId,
      projectId: input.projectId,
      attemptId: input.attemptId,
      grantSha256: input.grant.grantSha256,
      projectPackageManifestSha256: input.projectPackage.manifestSha256,
      workspaceManifestSha256,
      baseFiles,
    };
    this.#bindings.set(key, binding);
    return { workspaceId, workspaceManifestSha256, workspacePath };
  }

  /** Compare captured files with the exact registered base package, enforce the authored write fence and byte budgets, and return result entries plus a tree digest. */
  async captureResult(
    input: Parameters<RemoteWorkerResultWorkspacePort["captureResult"]>[0],
  ): Promise<Awaited<ReturnType<RemoteWorkerResultWorkspacePort["captureResult"]>>> {
    const binding = this.#bindings.get(bindingKey(input.organizationId, input.projectId, input.attemptId));
    if (
      binding === undefined ||
      binding.grantSha256 !== input.grant.grantSha256 ||
      binding.projectPackageManifestSha256 !== input.projectPackage.manifestSha256
    ) throw new FilesystemRemoteWorkerWorkspaceError("exact materialized Attempt workspace not found");
    const currentFiles = await captureRegularFiles(
      binding.workspacePath,
      input.grant,
      binding.baseFiles,
      this.#cryptography,
      this.#maximumFileCount,
      this.#maximumFileBytes,
    );
    const totalBytes = [...currentFiles.values()].reduce((sum, file) => sum + file.bytes.byteLength, 0);
    if (totalBytes > input.grant.budgets.diskLimitBytes) {
      throw new FilesystemRemoteWorkerWorkspaceError("worker workspace exceeds its disk budget");
    }
    const entries = [];
    for (const [path, file] of currentFiles) {
      const base = binding.baseFiles.get(path);
      if (
        base === undefined ||
        base.contentSha256 !== file.contentSha256 ||
        base.executable !== file.executable
      ) entries.push({
        normalizedRelativePath: path,
        operation: base === undefined ? "added" as const : "modified" as const,
        bytes: new Uint8Array(file.bytes),
        baseContentSha256: base?.contentSha256 ?? null,
        executable: file.executable,
        classification: file.classification,
      });
    }
    for (const [path, base] of binding.baseFiles) {
      if (!currentFiles.has(path)) entries.push({
        normalizedRelativePath: path,
        operation: "deleted" as const,
        bytes: null,
        baseContentSha256: base.contentSha256,
        executable: false,
        classification: base.classification,
      });
    }
    if (
      entries.some(
        ({ normalizedRelativePath }) =>
          !input.grant.writePaths.some(
            (prefix) =>
              prefix === "." ||
              normalizedRelativePath === prefix ||
              normalizedRelativePath.startsWith(`${prefix}/`),
          ),
      )
    ) {
      throw new FilesystemRemoteWorkerWorkspaceError(
        "worker result changed a path outside the Manager-authored write fence",
      );
    }
    entries.sort((left, right) => left.normalizedRelativePath.localeCompare(right.normalizedRelativePath));
    const changedBytes = entries.reduce((sum, entry) => sum + (entry.bytes?.byteLength ?? 0), 0);
    if (changedBytes > input.grant.budgets.resultLimitBytes) {
      throw new FilesystemRemoteWorkerWorkspaceError("worker result exceeds its result budget");
    }
    const resultingTreeSha256 = this.#cryptography.digest(canonicalRemoteResultTree(
      [...currentFiles.values()].map((file) => ({
        normalizedRelativePath: file.normalizedRelativePath,
        contentSha256: file.contentSha256,
        executable: file.executable,
      })),
    ));
    return {
      workspaceId: binding.workspaceId,
      workspaceManifestSha256: binding.workspaceManifestSha256,
      checkpointId: input.checkpointId,
      resultingTreeSha256,
      outputSummarySha256: input.outputSummarySha256,
      checkRefs: [...input.checkRefs],
      evidenceRefs: [...input.evidenceRefs],
      artifactRefs: [...input.artifactRefs],
      workerCommitSha: input.workerCommitSha,
      entries,
    };
  }
}

/** Limit concurrent file writes and await every worker before throwing the first failure, so staging cleanup cannot race outstanding writes. */
async function runBounded<T>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Math.min(concurrency, values.length);
  const results = await Promise.allSettled(Array.from({ length: workers }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      const value = values[index];
      if (value === undefined) return;
      await operation(value);
    }
  }));
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed !== undefined) throw failed.reason;
}

/** Match every supplied file’s normalized path, bytes, digest, executable flag and classification to one manifest entry. */
function normalizeMaterializedFiles(
  files: readonly RemoteWorkerMaterializedFile[],
  manifest: RemoteProjectPackageManifest,
  cryptography: RemoteProjectContextCryptography,
): ReadonlyMap<string, BoundFile> {
  if (files.length !== manifest.entries.length) {
    throw new FilesystemRemoteWorkerWorkspaceError("Project Package materialization is incomplete");
  }
  const expected = new Map(manifest.entries.map((entry) => [entry.normalizedRelativePath, entry]));
  const normalized = new Map<string, BoundFile>();
  for (const file of files) {
    const path = normalizeRemoteProjectPath(file.normalizedRelativePath);
    const declared = expected.get(path);
    const bytes = new Uint8Array(file.bytes);
    const contentSha256 = cryptography.digest(bytes);
    if (
      declared === undefined ||
      declared.byteLength !== bytes.byteLength ||
      declared.contentSha256 !== contentSha256 ||
      declared.executable !== file.executable ||
      declared.classification !== file.classification ||
      normalized.has(path)
    ) throw new FilesystemRemoteWorkerWorkspaceError("Project Package file differs from its manifest");
    normalized.set(path, {
      normalizedRelativePath: path,
      bytes,
      contentSha256,
      executable: file.executable,
      classification: file.classification,
    });
  }
  return normalized;
}

/** Walk result files with count/size budgets, exclude runtime-owned roots and reject observed links or special files; executable flags retain base metadata. */
async function captureRegularFiles(
  root: string,
  grant: RemoteProjectContextGrant,
  baseFiles: ReadonlyMap<string, BoundFile>,
  cryptography: RemoteProjectContextCryptography,
  maximumFileCount: number,
  maximumFileBytes: number,
): Promise<ReadonlyMap<string, BoundFile>> {
  const captured = new Map<string, BoundFile>();
  let observedBytes = 0;

  // Skip reserved runtime roots before traversing; bound retained file bytes against the grant.
  const walk = async (directory: string): Promise<void> => {
    const children = await readdir(directory, { withFileTypes: true });
    for (const child of children) {
      const absolute = join(directory, child.name);
      const relativePath = relative(root, absolute).split(sep).join("/");
      const path = normalizeRemoteProjectPath(relativePath);
      const rootSegment = path.split("/", 1)[0]!.toLowerCase();
      if (WORKER_RUNTIME_SEGMENTS.has(rootSegment)) continue;
      if (child.isSymbolicLink()) {
        throw new FilesystemRemoteWorkerWorkspaceError("worker workspace contains a symbolic link");
      }
      if (child.isDirectory()) {
        await walk(absolute);
        continue;
      }
      if (!child.isFile()) {
        throw new FilesystemRemoteWorkerWorkspaceError("worker workspace contains a special file");
      }
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumFileBytes) {
        throw new FilesystemRemoteWorkerWorkspaceError("worker workspace file exceeds its safe bound");
      }
      observedBytes += stat.size;
      if (captured.size >= maximumFileCount || observedBytes > grant.budgets.diskLimitBytes) {
        throw new FilesystemRemoteWorkerWorkspaceError("worker workspace exceeds its safe bounds");
      }
      const bytes = new Uint8Array(await readFile(absolute));
      const base = baseFiles.get(path);
      captured.set(path, {
        normalizedRelativePath: path,
        bytes,
        contentSha256: cryptography.digest(bytes),
        executable: base?.executable ?? false,
        classification: base?.classification ?? grant.classification,
      });
    }
  };
  await walk(root);
  return captured;
}

/** Create a new file beneath the staging root after checking lexical and resolved-parent containment, then confirm it is regular. */
async function writeRegularFile(root: string, path: string, bytes: Uint8Array): Promise<void> {
  const normalized = normalizeRemoteProjectPath(path);
  const absolute = join(root, ...normalized.split("/"));
  assertContained(root, absolute);
  await mkdir(dirname(absolute), { recursive: true });
  const parent = await realpath(dirname(absolute));
  assertContained(root, parent);
  await writeFile(absolute, bytes, { flag: "wx" });
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new FilesystemRemoteWorkerWorkspaceError("materialized path is not a regular file");
  }
}

/** Derive a bounded workspace directory name from the attempt and grant digest without using origin paths. */
function opaqueWorkspaceId(
  attemptId: string,
  grant: RemoteProjectContextGrant,
  cryptography: RemoteProjectContextCryptography,
): string {
  return `remote-${cryptography.digest(`${attemptId}\u0000${grant.grantSha256}`).replace("sha256:", "").slice(0, 32)}`;
}

/** Combine organization, project and attempt coordinates for this process’s workspace-binding map. */
function bindingKey(organizationId: string, projectId: string, attemptId: string): string {
  return [organizationId, projectId, attemptId].join("\u0000");
}

/** Reject resolved targets outside the configured workspace root while accepting the root itself. */
function assertContained(root: string, target: string): void {
  const relation = relative(resolve(root), resolve(target));
  if (relation === "" || (!relation.startsWith(`..${sep}`) && relation !== ".." && !isAbsolute(relation))) return;
  throw new FilesystemRemoteWorkerWorkspaceError("workspace path escapes execution root");
}
