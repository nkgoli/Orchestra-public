/**
 * FR-GIT-001–004 / FR-RUNTIME-004: private, restart-readable Git custody.
 * File operations never run with source or agent Git configuration. The fixed
 * read-only text-settings query admits only validated data (ADR-174).
 * The application owns authority and the durable publication intent/receipt.
 */
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  chmod, copyFile, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isLocalGitBranchName, isProjectGitUpstreamRef, parseProjectGitUpstreamReceipt, parseProjectGitUpstreamSource,
  parseTaskGitContract, parseTaskRepositoryChanges, taskGitHasTarget, ownsRepositoryPath, isFeatureCheckout, type ProjectGitUpstreamSource, type TaskGitContract,
  reviewedProjectPath, validReviewedAssets, type ReviewedAssetBinding,
  DEFAULT_ADJUSTABLE_LIMITS, limitAmount, type AdjustableLimitsPort } from "../../domain/index.js";
import type {
  AllocateProjectGitWorkspace, PrepareProjectGitWorkspace, ProjectGitCommitCandidate,
  ProjectGitCandidateChanges, ProjectGitCandidateDiff, ProjectGitFileChange,
  ProjectGitPublishReceipt, ProjectGitMergeOperation, ProjectGitTree, ProjectGitTreeEntry, ProjectGitWorkspaceAttempt,
  ProjectGitWorkspaceBinding, ProjectGitWorkspacePort, ProjectGitRevertOperation, ProjectGitRevertReceipt,
  ProjectGitRemoteTracking, ProjectGitChangeRepair, ProjectGitCheckFolderRequest, ProjectGitMergeConflict, ProjectCheckInventory,
  ProjectGitUpstreamReceipt, ProjectGitUpstreamStatus, ProjectWorkspaceSearchKind, ProjectWorkspaceSearchResponse, ProjectWorkspaceSearchSite,
  ProjectRepositoryFacts, AdoptProjectRepository, ProjectGitDependencyRepair, ProjectFolderFileReceipt, ProjectFolderFileWrite,
  ProjectGitTaskCheckout, ProjectGitPreparationObserver,
} from "../../ports/index.js";
import { PROJECT_FOLDER_FILE_WRITE_BYTES, PROJECT_GIT_CHANGES_NEED_REPAIR, parseProjectRepositoryFacts, parseProjectGitMergeConflict, PROJECT_GIT_MERGE_CONFLICT_BYTES } from "../../ports/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "./hardened-git.js";
import { withGitPreparationTiming, GitPreparationTiming } from "./git-preparation-timing.js";
import { searchProjectWorkspaceFiles, isSearchableProjectTextPath } from "./project-workspace-search.js";
import { boundGitWorktree, type BoundGitWorktree } from "./bound-git-worktree.js";
import { readGitBlobBatches } from "./git-blob-batch.js";
import { TaskCheckoutArchive, TaskCheckoutArchiveError } from "./task-checkout-archive.js";
import { BackgroundTaskCheckoutArchive } from "./background-task-checkout-archive.js";
import { previousOwnedPath, relocatedOwnedPath, validateDataRootRelocation, type DataRootRelocation } from "./data-root-relocation.js";

// Same workspace capture envelope as the installed workspace adapter. Object
// history has a separate bound because preserving history is not a file preview.
const MAX_FILES = 10_000;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/**
 * ADR-327: the checkout bounds in force. The constants above are the defaults; a person may raise them (never lower them)
 * in limits.json, so records checked under the defaults stay valid.
 */
interface CheckoutBounds { readonly files: number; readonly treeBytes: number; readonly fileBytes: number; readonly historyBytes: number }
const DEFAULT_CHECKOUT_BOUNDS: CheckoutBounds = { files: MAX_FILES, treeBytes: MAX_TREE_BYTES, fileBytes: MAX_FILE_BYTES, historyBytes: MAX_HISTORY_BYTES };

/** Read the human-set bounds, never below the defaults. */
function checkoutBounds(limits: AdjustableLimitsPort | undefined): CheckoutBounds {
  if (limits === undefined) return DEFAULT_CHECKOUT_BOUNDS;
  return { files: Math.max(MAX_FILES, limits.value("checkoutFiles")),
    treeBytes: Math.max(MAX_TREE_BYTES, limitAmount(limits, "checkoutTreeMegabytes")),
    fileBytes: Math.max(MAX_FILE_BYTES, limitAmount(limits, "checkoutFileMegabytes")),
    historyBytes: Math.max(MAX_HISTORY_BYTES, limitAmount(limits, "gitHistoryMegabytes")) };
}
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const CANDIDATE_READ_BATCH = 8;
const CANDIDATE_VERIFY_BATCH = 128;
const CANDIDATE_RECORD_NAME = /^[a-f0-9]{64}\.json$/u;
const CANDIDATE_PENDING_NAME = /^[a-f0-9]{64}\.json\.[a-f0-9]{64}\.pending$/u;
const MAX_DIFF_BYTES = 1024 * 1024;
const MAX_DIFF_LINES = 20_000;
/** Reads of the live folder while files are being saved; a consistency loop, not a person's preference. */
const FOLDER_CAPTURE_ATTEMPTS = 3;
/** The pause before each later read, so a save in progress can finish first. */
const FOLDER_CAPTURE_PAUSES_MS = [100, 400] as const;
const CANDIDATE_DIFF_OPTIONS = ["--no-ext-diff", "--no-textconv", "--no-color", "--find-renames=50%", "-l1000", "--diff-algorithm=myers", "--no-indent-heuristic"];
// Git for Windows must enter the cwd before its long-path config is read.
// Reserve room for init metadata; this is a portable placement admission bound,
// not an OS policy change or a fallback to a different workspace.
const MAX_GIT_DIRECTORY_PATH = 240;
// The bare Windows launcher adds 31 characters to the executable Task cwd.
// Keep its full path below MAX_PATH without changing the shell/permission contract.
const MAX_TASK_WORKSPACE_PATH = 228;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u;
/** ADR-343: the results one undo may reverse, and how far back along the branch it looks for their merges. */
const MAX_UNDO_RESULTS = 200;
const MAX_UNDO_HISTORY = 5_000;
const TEXT_CONFIGURATION_QUERY = "^core\\.(autocrlf|eol|safecrlf)$";
type GitTextConfiguration = Readonly<Record<"core.autocrlf" | "core.eol" | "core.safecrlf", string>>;
const PRIVATE_DIRECTORIES = new Set([".git", ".orchestra", ".ssh", ".codex", ".claude", ".agents"]);
const IMPORT_EXCLUSIONS = new Set(["output", "node_modules", ".npm-cache", ".venv", "venv", "__pycache__", "target"]);
const PRIVATE_PATH = /(?:^|\/)(?:\.env(?:\..*)?|credentials?|secrets?|id_(?:rsa|ed25519)|[^/]+\.(?:pfx|p12|key))$/iu;
const PRIVATE_CONTENT = /(?:-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[opsu]_[A-Za-z0-9]{30,}|(?:api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_\-]{20,})/u;

interface StoredBinding extends ProjectGitWorkspaceBinding {
  readonly requestDigest: string;
}
interface StoredAttempt extends ProjectGitWorkspaceAttempt {
  readonly gitDirectory: string;
  readonly gitCommonDirectory: string;
}
interface StoredTaskWorkspace extends BoundGitWorktree {
  readonly projectId: string;
  readonly workItemId: string;
  readonly workspace: string;
  readonly branch: string;
  readonly predecessorAttemptId?: string;
}
interface StoredUpstream {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly sourceRoot: string;
  readonly commonDirectory: string;
}
interface TreeFile {
  readonly path: string;
  readonly objectId: string;
  readonly mode: string;
  readonly sizeBytes: number;
}
interface GitResult { readonly code: number; readonly stdout: Buffer }

/** Separate private evidence storage from project workspaces and inject the trusted Git executable, environment and clock. */
export interface LocalProjectGitWorkspaceOptions {
  /** Private service-owned state, outside every selected project workspace. */
  readonly stateRoot: string;
  /** Parent of generated managed-default project roots. */
  readonly workspaceRoot: string;
  readonly now: () => string;
  readonly createId: () => string;
  readonly gitExecutable?: string;
  /** Inject native process observation and timers for lifecycle contracts. */
  readonly spawnGit?: (executable: string, arguments_: readonly string[], options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">) => ChildProcessWithoutNullStreams;
  readonly schedule?: (callback: () => void, delayMs: number) => unknown;
  readonly unschedule?: (handle: unknown) => void;
  readonly parentEnvironment?: Readonly<Record<string, string | undefined>>;
  /** ADR-327: the human-set Git operation timeout and checkout bounds. */
  readonly limits?: AdjustableLimitsPort;
  /** Native-proven former data location; only documented custody locations are resolved. */
  readonly dataRootRelocation?: DataRootRelocation;
  /** Release-owned, read-only native process observation; unknown means retain. */
  readonly checkoutIdle?: (input: { readonly workspaceRoot: string; readonly projectRoot: string }, signal?: AbortSignal) => Promise<boolean>;
}

/** Carry stable Git custody failures without exposing process output or filesystem details in the error message. */
export class ProjectGitWorkspaceError extends Error {

  /**
   * Use the typed reason as the public message and retain it for failure classification. ADR-336:
   * repairs name the changed paths the owning subagent must fix; they reach only its guidance.
   */
  constructor(readonly reasonCode: string, readonly repairs?: readonly ProjectGitChangeRepair[], readonly terminationConfirmed?: boolean,
    readonly mergeConflict?: ProjectGitMergeConflict) {
    super(reasonCode);
    this.name = "ProjectGitWorkspaceError";
  }
}

/** Bind the selected repository, retain immutable Git evidence and reserve per-Task worktrees; serialized operations and durable receipts fence publication and recovery. */
export class LocalProjectGitWorkspace implements ProjectGitWorkspacePort {
  readonly #options: LocalProjectGitWorkspaceOptions;
  readonly #operations = new Map<string, Promise<unknown>>();
  readonly #headObservations = new Map<string, Promise<string>>();
  readonly #activeGitProcesses = new Map<string, Set<ChildProcessWithoutNullStreams>>();
  readonly #unconfirmedGitScopes = new Set<string>();
  readonly #checkoutArchive: TaskCheckoutArchive;
  readonly #backgroundCheckoutArchive: BackgroundTaskCheckoutArchive;
  readonly #checkoutMaintenance = new Map<string, { readonly cancel: AbortController; readonly settled: Promise<void> }>();
  readonly #checkoutUsers = new Map<string, number>();
  readonly #checkoutUse = new AsyncLocalStorage<{ active: boolean; readonly ids: Set<string> }>();

  /** Require absolute, non-overlapping managed workspace and private-state roots before accepting custody operations. */
  constructor(options: LocalProjectGitWorkspaceOptions) {
    if (!isAbsolute(options.stateRoot) || !isAbsolute(options.workspaceRoot) ||

      isWithin(options.workspaceRoot, options.stateRoot) || isWithin(options.stateRoot, options.workspaceRoot)) {
      fail("PROJECT_GIT_CONFIGURATION_INVALID");
    }
    const dataRootRelocation = validateDataRootRelocation(options.dataRootRelocation);
    this.#options = { ...options, stateRoot: resolve(options.stateRoot), workspaceRoot: resolve(options.workspaceRoot),
      ...(dataRootRelocation === undefined ? {} : { dataRootRelocation }) };
    this.#checkoutArchive = new TaskCheckoutArchive({ root: join(this.#options.stateRoot, "checkout-archives"),
      now: options.now, createId: options.createId,
      resolveSourceRoot: root => this.#ownedLocation(root),
      withMutation: (root, action) => this.#exclusive(`checkout:${root}`, action) });
    this.#backgroundCheckoutArchive = new BackgroundTaskCheckoutArchive({ root: join(this.#options.stateRoot, "checkout-archives"),
      now: options.now, createId: options.createId,
      stopTimeoutMs: () => limitAmount(this.#options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "runtimeStopSeconds"),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      ...(options.unschedule === undefined ? {} : { unschedule: options.unschedule }),
      resolveSourceRoot: root => this.#ownedLocation(root),
      withMutation: (root, action) => this.#exclusive(`checkout:${root}`, action) });
  }

  /** Use only the existing, service-owned binding. A storage read must not contact Git or restore an old checkout. */
  async storageWorkspaceRoot(projectId: string): Promise<string | undefined> {
    return (await this.#storedBinding(projectId))?.workspaceRoot;
  }

  /** Count each shared checkout once. An unreadable receipt can never be taken for a zero-byte archive. */
  async archivedCheckoutUsage(projectId: string, signal: AbortSignal) {
    const usage = { bytes: 0, entries: 0, partial: false };
    if (!await this.#storedBinding(projectId)) return usage;
    for (const id of (await this.#checkoutGroups(projectId, signal)).keys()) {
      signal.throwIfAborted();
      try {
        const bytes = await this.#checkoutArchive.savedBytes(id);
        if (bytes !== undefined) { usage.bytes += bytes; usage.entries++; }
      } catch { usage.partial = true; }
    }
    return usage;
  }

  /** Enumerate private membership receipts without walking, hashing or restoring project files. */
  async listTaskCheckouts(projectId: string): Promise<readonly ProjectGitTaskCheckout[]> {
    const groups = await this.#checkoutGroups(projectId);
    const result: ProjectGitTaskCheckout[] = [];
    for (const { workspaceId, workItemIds, sharedCheckoutIds, workspace } of groups.values()) {
      // Directory presence is enough; no Git status, source traversal or hydration.
      if (await exists(dirname(workspace)) || await this.#checkoutArchive.needsCleanup(workspaceId)) result.push({ workspaceId, workItemIds, sharedCheckoutIds });
    }
    return result;
  }

  /** Preserve an exact old group; every uncertainty is a maintenance refusal, never a Task mutation. */
  async archiveTaskCheckout(input: { readonly projectId: string; readonly workspaceId: string },
    validate: () => Promise<void>, signal: AbortSignal): Promise<void> {
    const key = input.workspaceId;
    if (!/^[a-f0-9]{64}$/u.test(key)) fail("TASK_CHECKOUT_ARCHIVE_INVALID");
    if (this.#checkoutMaintenance.has(key)) return;
    if (this.#checkoutUsers.has(key)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
    const cancel = new AbortController(), abort = () => cancel.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) cancel.abort();
    const run = Promise.resolve().then(async () => {
      const validateCurrent = async () => {
        if (cancel.signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
        if (this.#checkoutUsers.has(key)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
        await this.#checkoutRead(validate, cancel.signal);
        if (cancel.signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
        if (this.#checkoutUsers.has(key)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
      };
      await validateCurrent();
      const groups = await this.#checkoutRead(() => this.#checkoutGroups(input.projectId), cancel.signal), group = groups.get(key);
      if (group === undefined || this.#options.checkoutIdle === undefined) fail("TASK_CHECKOUT_ARCHIVE_UNAVAILABLE");
      const binding = await this.#checkoutRead(() => this.#requireBinding(input.projectId), cancel.signal), root = dirname(group.workspace);
      if (!await this.#checkoutRead(() => exists(root), cancel.signal) &&
          !await this.#checkoutRead(() => this.#checkoutArchive.needsCleanup(key), cancel.signal)) return;
      await validateCurrent();
      if (!await exists(root)) {
        // Resume only a verified interrupted removal, never manufacture a missing
        // checkout or use a candidate commit as a replacement for saved files.
        await this.#backgroundCheckoutArchive.archive({ id: key, sourceRoot: root }, async () => {
          if (cancel.signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
          await validateCurrent();
          if (await readFile(join(group.gitDirectory, "locked"), "utf8") !== `Orchestra automatic checkout archive ${key}\n`) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
        }, cancel.signal);
        return;
      }
      await canonicalWithin(binding.workspaceRoot, root);
      const coordinates = await boundGitWorktree(group.workspace, group.gitCommonDirectory, group.gitDirectory);
      for (const marker of ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge"]) {
        if (await exists(join(coordinates.gitDirectory, marker))) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
      }
      if (this.#hasActiveGitProcess(root)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
      const observed = await resolveSourceGit(group.workspace, true);
      if (observed.commonDirectory !== group.gitCommonDirectory) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      if (observed.branch === undefined) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
      const headBytes = await readFile(join(group.gitDirectory, "HEAD"));
      const indexPath = join(group.gitDirectory, "index"), index = await readFile(indexPath);
      const indexSha = createHash("sha256").update(index).digest("hex");
      if (!await this.#options.checkoutIdle!({ workspaceRoot: root, projectRoot: binding.workspaceRoot }, cancel.signal)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
      await this.#requireNoIncomingCheckoutLinks(binding, key, root, cancel.signal);
      await validateCurrent();
      const lock = join(group.gitDirectory, "locked"), lockText = `Orchestra automatic checkout archive ${key}\n`;
      const existingLock = await readFile(lock, "utf8").catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
      if (existingLock !== undefined && existingLock !== lockText) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
      if (existingLock === undefined) await durableWrite(lock, Buffer.from(lockText), true);
      try {
        // Retain staged objects as well as HEAD, without writing the real index or changing any branch.
        const scratch = await this.#scratch(input.projectId);
        try {
          const copiedIndex = join(scratch, "index");
          await durableWrite(copiedIndex, index, true);
          const result = await this.#command(group.gitCommonDirectory, ["write-tree"], undefined, MAX_METADATA_BYTES, false, copiedIndex, undefined, cancel.signal);
          if (result.code !== 0) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
          const tree = utf8(result.stdout).trim();
          for (const [kind, objectId] of [["head", observed.commit], ["index", tree]] as const) {
            if (!SHA.test(objectId)) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
            await this.#git(group.gitCommonDirectory, ["update-ref", `refs/orchestra-checkout-archives/${key}/${objectId}/${kind}`, objectId], undefined, MAX_METADATA_BYTES, cancel.signal);
          }
        } finally { await this.#removeScratch(scratch); }
        const check = async () => {
          if (cancel.signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
          await validateCurrent();
          if (this.#hasActiveGitProcess(root) ||
              createHash("sha256").update(await readFile(indexPath)).digest("hex") !== indexSha ||
              !(await readFile(join(group.gitDirectory, "HEAD"))).equals(headBytes) ||
              await this.#text(group.gitCommonDirectory, ["rev-parse", "--verify", `refs/heads/${observed.branch}`], undefined, cancel.signal) !== observed.commit) {
            fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
          }
          if (await readFile(lock, "utf8") !== lockText) fail("TASK_CHECKOUT_ARCHIVE_GIT_BUSY");
          // After detach no process can newly enter the original path. The owning
          // physical lease and cancellation fence still cover requested reuse.
          if (await exists(root) && !await this.#options.checkoutIdle!({ workspaceRoot: root, projectRoot: binding.workspaceRoot }, cancel.signal)) fail("TASK_CHECKOUT_ARCHIVE_IN_USE");
          await this.#requireNoIncomingCheckoutLinks(binding, key, root, cancel.signal);
          await validateCurrent();
        };
        await check();
        await this.#backgroundCheckoutArchive.archive({ id: key, sourceRoot: root }, check, cancel.signal);
      } finally {
        // Pruning protection stays with a removed worktree. A retained/live one needs no cleanup lock.
        if (await exists(root) && await readFile(lock, "utf8").catch(() => undefined) === lockText) await rm(lock);
      }
    });
    this.#checkoutMaintenance.set(key, { cancel, settled: run });
    try { await run; } finally {
      signal.removeEventListener("abort", abort);
      if (this.#checkoutMaintenance.get(key)?.settled === run) this.#checkoutMaintenance.delete(key);
    }
  }

  /** Private metadata is the only authority for an archive's physical directory and memberships. */
  async #checkoutGroups(projectId: string, signal?: AbortSignal): Promise<Map<string, ProjectGitTaskCheckout & StoredTaskWorkspace>> {
    const binding = await this.#requireBinding(projectId), groups = new Map<string, ProjectGitTaskCheckout & StoredTaskWorkspace>();
    const directory = join(this.#projectState(projectId), "tasks");
    const files = await readdir(directory).catch(error => { if (error.code === "ENOENT") return []; throw error; });
    for (const file of files) {
      signal?.throwIfAborted();
      if (!/^[a-f0-9]{64}\.workspace\.json$/u.test(file)) continue;
      const raw = object(await readJsonIfPresent(join(directory, file)));
      if (typeof raw["workItemId"] !== "string" || file !== `${safeKey(raw["workItemId"])}.workspace.json`) fail("PROJECT_GIT_METADATA_INVALID");
      const retained = await this.#readTaskWorkspace(join(directory, file), projectId, raw["workItemId"], false);
      if (retained === undefined) continue;
      const parent = dirname(retained.workspace);
      if (basename(retained.workspace) !== "repository" || dirname(parent) !== join(binding.workspaceRoot, ".orchestra", "workspaces") ||
          !/^@[a-z0-9]{19}$/u.test(basename(parent))) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
      const workspaceId = this.#checkoutId(projectId, retained.workspace), prior = groups.get(workspaceId);
      if (prior !== undefined && (prior.gitDirectory !== retained.gitDirectory || prior.gitCommonDirectory !== retained.gitCommonDirectory)) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      const shared = retained.workItemId.startsWith("shared-checkout\0") ? [retained.workItemId.slice("shared-checkout\0".length)] : [];
      const member = retained.workItemId.startsWith("task:") ? [retained.workItemId] : [];
      groups.set(workspaceId, { ...retained, workspaceId,
        workItemIds: [...new Set([...(prior?.workItemIds ?? []), ...member])],
        sharedCheckoutIds: [...new Set([...(prior?.sharedCheckoutIds ?? []), ...shared])] });
    }
    return groups;
  }

  /** Logical identity survives a proven data-root relocation; source paths never name CAS objects. */
  #checkoutId(projectId: string, workspace: string): string { return safeKey(`${projectId}\0${basename(dirname(workspace))}`); }

  /** A requested reuse cancels this group's maintenance before restoring its complete saved bytes. */
  async #hydrateCheckout(projectId: string, workspace: string, gitDirectory: string, timing?: GitPreparationTiming): Promise<void> {
    const id = this.#checkoutId(projectId, workspace);
    await this.#withCheckoutUse(async () => {
      this.#claimCheckout(id);
      await this.#exclusive(`hydrate:${id}`, async () => {
        const pending = this.#checkoutMaintenance.get(id);
        if (pending !== undefined) {
          timing?.start("gitWaitForMaintenance");
          pending.cancel.abort();
          await pending.settled.catch(() => undefined);
          timing?.start("gitReadWorkspace");
        }
        const root = dirname(workspace);
        if (await exists(root) || !await this.#checkoutArchive.has(id)) return;
        timing?.start("gitRestoreArchivedWorkspace");
        await this.#checkoutArchive.restore({ id, sourceRoot: root });
        const lock = join(gitDirectory, "locked"), text = `Orchestra automatic checkout archive ${id}\n`;
        // Restored bytes are ready. A leftover pruning marker is optional
        // maintenance, and must not turn successful Task hydration into a failure.
        if (await readFile(lock, "utf8").catch(() => undefined) === text) await rm(lock).catch(() => {});
      });
    });
  }

  /** Foreground custody lasts through the caller's complete operation, including shared joins and writer publication. */
  async #withCheckoutUse<T>(action: () => Promise<T>): Promise<T> {
    if (this.#checkoutUse.getStore()?.active) return action();
    const scope = { active: true, ids: new Set<string>() };
    return this.#checkoutUse.run(scope, async () => {
      try { return await action(); } finally {
        scope.active = false;
        for (const id of scope.ids) {
          const remaining = (this.#checkoutUsers.get(id) ?? 1) - 1;
          if (remaining === 0) this.#checkoutUsers.delete(id); else this.#checkoutUsers.set(id, remaining);
        }
      }
    });
  }

  /** Claim synchronously before awaiting cancellation, so another sweep cannot enter the reuse gap. */
  #claimCheckout(id: string): void {
    const scope = this.#checkoutUse.getStore();
    if (scope === undefined || !scope.active) fail("PROJECT_GIT_CHECKOUT_USE_INVALID");
    if (!scope.ids.has(id)) {
      scope.ids.add(id);
      this.#checkoutUsers.set(id, (this.#checkoutUsers.get(id) ?? 0) + 1);
    }
    this.#checkoutMaintenance.get(id)?.cancel.abort();
  }

  /** An optional metadata/eligibility callback may stall; cancellation never waits for a read-only callback. */
  #checkoutRead<T>(action: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolveRead, rejectRead) => {
      const stop = () => { signal.removeEventListener("abort", stop); rejectRead(new ProjectGitWorkspaceError("TASK_CHECKOUT_ARCHIVE_ABORTED")); };
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) { stop(); return; }
      void Promise.resolve().then(() => {
        if (signal.aborted) fail("TASK_CHECKOUT_ARCHIVE_ABORTED");
        return action();
      }).then(value => { signal.removeEventListener("abort", stop); resolveRead(value); }, error => {
        signal.removeEventListener("abort", stop); rejectRead(error);
      });
    });
  }

  /** Keep the Git port's typed refusal while the metadata walk runs outside its event loop. */
  async #requireNoIncomingCheckoutLinks(binding: StoredBinding, id: string, sourceRoot: string, signal: AbortSignal): Promise<void> {
    try { await this.#backgroundCheckoutArchive.assertNoIncomingLinks({ id, sourceRoot }, binding.workspaceRoot, signal); }
    catch (error) {
      if (error instanceof TaskCheckoutArchiveError) fail(error.code);
      throw error;
    }
  }

  /** The checkout bounds in force, read at each operation. */
  #bounds(): CheckoutBounds {
    return checkoutBounds(this.#options.limits);
  }

  /** Observe a selected folder on demand; full status uses copied objects/index and private configuration, while setup can request only branch/HEAD metadata. */
  inspectWorkspace(root: string, includeUntracked = true, inspectFiles = true): Promise<import("../../ports/index.js").ProjectWorkspaceInspection> {
    return this.#inspectWorkspace(root, includeUntracked, inspectFiles, false);
  }

  /** A new feature writer may inherit ignored build dependencies, never stray inputs or Output. */
  async #inspectWorkspace(root: string, includeUntracked: boolean, inspectFiles: boolean, feature: boolean): Promise<import("../../ports/index.js").ProjectWorkspaceInspection> {
    const sourceRoot = await canonicalDirectory(absolute(root));
    const observedAt = this.#options.now();

    const hasFiles = (await readdir(sourceRoot)).some((entry) => ![".git", ".orchestra"].includes(entry));
    if (!await exists(join(sourceRoot, ".git"))) return { observedAt, hasFiles, git: "none" };
    let scratch: string | undefined;
    try {
      const source = await resolveSourceGit(sourceRoot);
      if (!inspectFiles) return { observedAt, hasFiles, git: "unchecked",
        ...(source.branch === undefined ? {} : { branch: source.branch }), headCommit: source.commit };
      await this.#ensureState();
      await ensureDirectory(this.#options.stateRoot, this.#projectState("workspace-inspection"));
      scratch = await this.#scratch("workspace-inspection");
      await this.#initialize(scratch, source.commit.length, true);
      await this.#configureWorkspaceText(scratch, await this.#workspaceTextConfiguration(scratch, sourceRoot, source.gitDirectory));
      await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
      await this.#requireCommit(scratch, source.commit);
      await this.#git(scratch, ["update-ref", "refs/heads/inspection", source.commit]);
      await this.#git(scratch, ["symbolic-ref", "HEAD", "refs/heads/inspection"]);
      const indexPath = join(source.gitDirectory, "index");
      if (await exists(indexPath)) await writeFile(join(scratch, "index"), await boundedRead(indexPath, MAX_METADATA_BYTES));
      await writeFile(join(scratch, "info", "exclude"), await workspaceExclusions(source.commonDirectory));
      // Read the copied index with service-owned config; source hooks, filters,
      // fsmonitor, credentials and config cannot execute. Only scratch can change.
      const status = await this.#git(scratch, ["--work-tree", sourceRoot, "status", "--porcelain=v2",
        includeUntracked ? "--untracked-files=normal" : "--untracked-files=no",
        ...(feature ? ["--ignored=matching", "-z"] : [])]);
      const dirty = feature
        ? utf8(status).split("\0").some(entry => entry && entry !== "! .orchestra/" && entry !== "! node_modules/")
        : status.length > 0;
      const after = await resolveSourceGit(sourceRoot);
      if (after.commit !== source.commit || after.branch !== source.branch) fail("PROJECT_GIT_SOURCE_CHANGED");
      return { observedAt, hasFiles, git: dirty ? "dirty" : "clean",
        ...(source.branch === undefined ? {} : { branch: source.branch }), headCommit: source.commit };
    } catch (error) {
      // An ordinary empty `git init` has a named HEAD and no refs or objects yet.
      if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_SOURCE_HEAD_MISSING") {
        const metadata = join(sourceRoot, ".git");
        if ((await lstat(metadata)).isDirectory()) {

          const head = (await optionalText(join(metadata, "HEAD"), 4096))?.trim();
          const branch = head?.startsWith("ref: refs/heads/") ? head.slice(16) : undefined;
          if (branch !== undefined && isLocalGitBranchName(branch) &&
            (await sourceReferences(metadata)).refs.length === 0 &&
            (await directoryEntriesIfPresent(join(metadata, "objects"))).every((entry) => ["info", "pack"].includes(entry)) &&
            (await directoryEntriesIfPresent(join(metadata, "objects", "pack"))).length === 0) {
            return { observedAt, hasFiles, git: "unborn", branch };
          }
        }
      }
      return { observedAt, hasFiles, git: "unavailable" };
    } finally { if (scratch !== undefined) await this.#removeScratch(scratch); }
  }

  /** Idempotently bind a selected repository or create/import a managed baseline, retaining evidence metadata without resetting an existing checkout. */
  prepareProject(input: PrepareProjectGitWorkspace,
    onProgress?: (progress: import("../../ports/index.js").ProjectWorkspacePreparationProgress) => void): Promise<ProjectGitWorkspaceBinding> {
    identifier(input.projectId); identifier(input.repositoryId);
    if (input.repositoryGeneration !== 1) fail("PROJECT_GIT_GENERATION_INVALID");
    return this.#exclusive(`prepare:${input.projectId}`, async () => {
      const requestDigest = digest(JSON.stringify({
        projectId: input.projectId, repositoryId: input.repositoryId, repositoryGeneration: input.repositoryGeneration,
        workspaceRoot: input.workspaceRoot, sourceRoot: input.sourceRoot,
        workspaceSelectionMode: input.workspaceSelectionMode, sourceKind: input.sourceKind,
      }));
      const existing = await this.#storedBinding(input.projectId);
      if (existing !== undefined) {
        if (existing.requestDigest !== requestDigest) fail("PROJECT_GIT_ALREADY_BOUND");
        return this.#observedBinding(existing);
      }
      const requestedWorkspaceRoot = input.workspaceRoot === undefined ? undefined : absolute(input.workspaceRoot);
      const sourceRoot = input.sourceRoot === undefined ? undefined : await canonicalDirectory(absolute(input.sourceRoot));
      const stateRoot = await canonicalLocation(this.#options.stateRoot);
      if (sourceRoot !== undefined && (isWithin(sourceRoot, stateRoot) || isWithin(stateRoot, sourceRoot))) {
        fail("PROJECT_GIT_WORKSPACE_OVERLAP");
      }
      onProgress?.({ stage: "inspecting" });
      const setupInspection = sourceRoot === undefined
        ? { observedAt: this.#options.now(), hasFiles: false, git: "none" as const }
        : await this.inspectWorkspace(sourceRoot, true, false);
      // The import-folder choice historically created a managed copy. Preserve
      // that compatibility for plain folders, while a Git repository remains
      // directly bound to the selected checkout so its files and metadata are
      // not duplicated or reset. This is an explicit Git-backed policy, not a
      // model-family-style inference from an arbitrary source label.
      const gitSource = (input.sourceKind === "auto" || input.sourceKind === "git") &&
        sourceRoot !== undefined && await exists(join(sourceRoot, ".git"));
      const selectedWorkspaceRoot = requestedWorkspaceRoot ?? (gitSource ? sourceRoot : undefined);
      const directSelection = selectedWorkspaceRoot !== undefined &&
        (input.workspaceSelectionMode !== "importFolder" || gitSource);
      const mode = directSelection ? "selected" : "managed";
      const workspaceRoot = mode === "managed"
        ? join(this.#options.workspaceRoot, physicalKey(input.projectId))
        : selectedWorkspaceRoot!;
      const workspaceLocation = await canonicalLocation(workspaceRoot);
      if (isWithin(workspaceLocation, stateRoot) || isWithin(stateRoot, workspaceLocation)) {
        fail("PROJECT_GIT_WORKSPACE_OVERLAP");
      }
      const sourceKind = input.sourceKind === "auto"
        ? setupInspection.git === "unborn" ? setupInspection.hasFiles ? "files" : "empty"
          : sourceRoot === undefined ? "empty" : await exists(join(sourceRoot, ".git")) ? "git" : setupInspection.hasFiles ? "files" : "empty"
        : input.sourceKind;
      if ((sourceKind !== "empty" && sourceRoot === undefined) ||
        !["empty", "files", "git"].includes(sourceKind)) fail("PROJECT_GIT_SOURCE_INVALID");
      if (mode === "selected") await canonicalDirectory(workspaceRoot);
      const projectState = this.#projectState(input.projectId);
      const repositoryPath = join(projectState, "repository.git");
      requireGitDirectoryPath(repositoryPath);
      requireGitDirectoryPath(join(projectState, "staging", "0".repeat(24)));
      requireTaskWorkspacePath(join(workspaceRoot, ".orchestra", "workspaces", "@" + "0".repeat(19), "repository"));
      if (mode === "managed") await ensureDirectory(this.#options.workspaceRoot, workspaceRoot);
      const canonicalWorkspace = await canonicalDirectory(workspaceRoot);
      await this.#ensureState();
      await ensureDirectory(this.#options.stateRoot, projectState);
      if (await exists(repositoryPath)) fail("PROJECT_GIT_PREPARATION_INCOMPLETE");
      const integrationRef = `refs/heads/${sourceKind === "git" && setupInspection.branch !== undefined ? setupInspection.branch : "main"}`;
      const scratch = await this.#scratch(input.projectId);
      try {
        let initialCommit: string;
        let upstream: StoredUpstream | undefined;
        if (sourceKind === "git") {
          onProgress?.({ stage: "preparing" });
          const source = await resolveSourceGit(sourceRoot!);
          upstream = { projectId: input.projectId, repositoryId: input.repositoryId,
            repositoryGeneration: input.repositoryGeneration, sourceRoot: sourceRoot!, commonDirectory: source.commonDirectory };
          await this.#initialize(scratch, source.commit.length, true);
          await copyObjects(source.commonDirectory, scratch, false, this.#bounds());
          await this.#requireCommit(scratch, source.commit);
          // Binding existing Git history is not a source-content validation operation.
          // Validate paths when materializing, and changed bytes when submitting work.
          if (mode === "managed") await this.#verifyTree(scratch, source.commit, "all", onProgress);
          initialCommit = source.commit;
          onProgress?.({ stage: "preparing" });
          await this.#initialize(repositoryPath, initialCommit.length, true);
          await this.#transfer(scratch, repositoryPath, [initialCommit]);
          if (mode === "managed") await this.#materialize(repositoryPath, initialCommit, canonicalWorkspace, onProgress);
        } else {
          onProgress?.({ stage: "copying" });
          await this.#initialize(scratch, 40, false);
          if (sourceKind === "files") await importFiles(sourceRoot!, scratch, this.#bounds());
          await this.#git(scratch, ["add", "--all", "--", "."]);
          const tree = await this.#text(scratch, ["write-tree"]);
          initialCommit = await this.#text(scratch, ["commit-tree", tree], Buffer.from("Orchestra source baseline\n"));
          await this.#git(scratch, ["update-ref", "refs/heads/baseline", initialCommit]);
          await this.#verifyTree(scratch, initialCommit, "all", onProgress);
          onProgress?.({ stage: "preparing" });
          await this.#initialize(repositoryPath, 40, true);
          await this.#transfer(scratch, repositoryPath, [initialCommit]);
          if (sourceKind === "files" && mode === "managed") {
            await this.#materialize(repositoryPath, initialCommit, canonicalWorkspace, onProgress);
          }
        }
        onProgress?.({ stage: "preparing" });
        await this.#git(repositoryPath, ["update-ref", integrationRef, initialCommit, zeroSha(initialCommit)]);
        await this.#git(repositoryPath, ["symbolic-ref", "HEAD", integrationRef]);
        if (mode === "managed" || !await exists(join(canonicalWorkspace, ".git"))) {
          await this.#initialize(canonicalWorkspace, initialCommit.length, false, integrationRef.slice(11));
          await this.#transfer(repositoryPath, canonicalWorkspace, [initialCommit]);
          await this.#git(canonicalWorkspace, ["update-ref", integrationRef, initialCommit]);
          await this.#git(canonicalWorkspace, ["symbolic-ref", "HEAD", integrationRef]);
          await this.#git(canonicalWorkspace, ["read-tree", initialCommit]);
          await writeFile(join(canonicalWorkspace, ".git", "info", "exclude"), ".orchestra/\n");
        } else if (setupInspection.git === "unborn") {
          const metadata = await canonicalDirectory(join(canonicalWorkspace, ".git"));

          const head = (await optionalText(join(metadata, "HEAD"), 4096))?.trim();
          const config = await optionalText(join(metadata, "config"), MAX_METADATA_BYTES);
          if (head !== `ref: refs/heads/${setupInspection.branch}` || await exists(join(metadata, "index")) ||
            (await sourceReferences(metadata)).refs.length !== 0 || /objectformat\s*=/iu.test(config ?? "")) fail("PROJECT_GIT_WORKSPACE_SETUP_CHANGED");
          await this.#git(repositoryPath, ["read-tree", initialCommit]);
          const index = await boundedRead(join(repositoryPath, "index"), MAX_METADATA_BYTES);
          const ref = join(metadata, ...integrationRef.split("/"));
          await ensureDirectory(metadata, dirname(ref));
          const acquired: string[] = [];
          try {
            for (const [path, bytes] of [[join(metadata, "HEAD.lock"), Buffer.from(`ref: ${integrationRef}\n`)],
              [join(metadata, "index.lock"), index], [`${ref}.lock`, Buffer.from(`${initialCommit}\n`)]] as const) {
              await durableWrite(path, bytes, true); acquired.push(path);
            }
            await copyObjects(repositoryPath, metadata, true, this.#bounds());
            await rename(join(metadata, "index.lock"), join(metadata, "index"));
            await rename(`${ref}.lock`, ref);
            await rename(join(metadata, "HEAD.lock"), join(metadata, "HEAD"));
            await excludePrivateWorkspace(metadata);
          } finally {
            for (const path of acquired) if (await exists(path)) await rm(path);
          }
        }
        const binding: StoredBinding = {
          projectId: input.projectId, repositoryId: input.repositoryId,
          repositoryGeneration: input.repositoryGeneration, mode, sourceKind,
          repositoryPath: await canonicalDirectory(repositoryPath), workspaceRoot: canonicalWorkspace,
          integrationRef, initialCommit, currentCommit: initialCommit, requestDigest, setupInspection,
        };
        if (upstream !== undefined) await this.#immutableJson(join(projectState, "upstream.json"), upstream);
        await this.#immutableJson(join(projectState, "binding.json"), binding);
        return publicBinding(binding);
      } finally {
        await this.#removeScratch(scratch);
      }
    });
  }

  /** Read persisted repository identity and refresh its current commit from the bound target. */
  async readProject(projectId: string): Promise<ProjectGitWorkspaceBinding | undefined> {
    const binding = await this.#storedBinding(projectId);
    return binding === undefined ? undefined : this.#observedBinding(binding);
  }

  /** Resolve one exact canonical folder match among known projects and reject ambiguous duplicate bindings. */
  async findProjectForFolder(projectIds: readonly string[], selectedPath: string): Promise<string | undefined> {
    const folder = await canonicalDirectory(absolute(selectedPath));
    let match: string | undefined;
    for (const projectId of projectIds) {
      const binding = await this.#storedBinding(projectId);
      if (binding === undefined || relative(binding.workspaceRoot, folder) !== "") continue;
      if (match !== undefined) fail("PROJECT_GIT_FOLDER_MULTIPLE_PROJECTS");
      match = projectId;
    }
    return match;
  }

  /** Return the saved folder label and selection mode without inspecting its source files. */
  async readProjectFolder(projectId: string): Promise<{ readonly label: string; readonly mode: "managed" | "selected" } | undefined> {
    const binding = await this.#storedBinding(projectId);
    return binding === undefined ? undefined : { label: basename(binding.workspaceRoot), mode: binding.mode };
  }

  /** Recognize the initial commit or an explicitly retained repository revision by immutable custody ref. */
  async isRepositoryRevision(projectId: string, commit: string): Promise<boolean> {
    if (!SHA.test(commit)) return false;
    const binding = await this.#requireBinding(projectId);
    return commit === binding.initialCommit || await this.#hasRepositoryRevision(binding, commit);
  }

  /** Observe local source refs from the retained upstream identity, distinguishing inapplicable, missing and unavailable bindings. */
  async readUpstream(projectId: string): Promise<ProjectGitUpstreamStatus> {
    const binding = await this.#requireBinding(projectId);
    if (binding.sourceKind !== "git") return { status: "notApplicable", refs: [] };
    const upstream = await this.#storedUpstream(binding);
    if (upstream === undefined) return { status: "missing", refs: [] };
    try {
      await this.#sourceIdentity(upstream);
      return { status: "connected", ...await sourceReferences(upstream.commonDirectory) };
    } catch (error) {
      return { status: "unavailable", refs: [], reasonCode: error instanceof ProjectGitWorkspaceError
        ? error.reasonCode : "PROJECT_GIT_SOURCE_UNAVAILABLE" };
    }
  }

  /** Bind an absent upstream only after proving the original imported commit exists in its history; an existing different source is a conflict. */
  connectUpstream(input: { readonly projectId: string; readonly repositoryId: string;
    readonly repositoryGeneration: number; readonly sourceRoot: string }): Promise<void> {
    return this.#exclusive(`upstream:${input.projectId}`, async () => {
      const binding = await this.#requireBinding(input.projectId);
      requireRepository(binding, input);
      if (binding.sourceKind !== "git") fail("PROJECT_GIT_UPSTREAM_NOT_APPLICABLE");
      const sourceRoot = await canonicalDirectory(absolute(input.sourceRoot)).catch(sourceUnavailable);
      const stateRoot = await canonicalDirectory(this.#options.stateRoot);
      if (isWithin(sourceRoot, stateRoot) || isWithin(stateRoot, sourceRoot) ||
        (binding.mode === "managed" && (isWithin(sourceRoot, binding.workspaceRoot) || isWithin(binding.workspaceRoot, sourceRoot)))) {
        fail("PROJECT_GIT_WORKSPACE_OVERLAP");
      }
      const source = await resolveSourceGit(sourceRoot).catch(sourceUnavailable);
      const upstream: StoredUpstream = { projectId: input.projectId, repositoryId: binding.repositoryId,
        repositoryGeneration: binding.repositoryGeneration, sourceRoot, commonDirectory: source.commonDirectory };
      const existing = await this.#storedUpstream(binding);
      if (existing !== undefined) {
        if (JSON.stringify(existing) !== JSON.stringify(upstream)) fail("PROJECT_GIT_UPSTREAM_ALREADY_BOUND");
        return;
      }
      const scratch = await this.#scratch(input.projectId);
      try {
        await this.#initialize(scratch, binding.initialCommit.length, true);
        await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
        // Proof of the original imported history; reconnect never resets the
        // canonical repository, its candidates, selected checkout or config.
        await this.#requireCommit(scratch, binding.initialCommit);
        await this.#sourceIdentity(upstream);
        await this.#immutableJson(join(this.#projectState(input.projectId), "upstream.json"), upstream);
      } finally { await this.#removeScratch(scratch); }
    });
  }

  /** Import the exact expected local source ref into private custody, rechecking source identity and persisting an idempotent receipt without advancing the project target. */
  refreshUpstream(input: { readonly projectId: string; readonly receiptId: string;
    readonly sourceRef: string; readonly expectedSourceCommit: string; readonly sourceVersion: number }): Promise<ProjectGitUpstreamReceipt> {
    identifier(input.projectId); identifier(input.receiptId); sourceRef(input.sourceRef);
    if (!SHA.test(input.expectedSourceCommit) || !Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 1) fail("PROJECT_GIT_UPSTREAM_REQUEST_INVALID");
    return this.#exclusive(`upstream:${input.projectId}`, async () => {
      const binding = await this.#requireBinding(input.projectId);
      const existing = await this.readUpstreamReceipt(input.projectId, input.receiptId);
      if (existing !== undefined) {
        if (existing.sourceRef !== input.sourceRef || existing.commitSha !== input.expectedSourceCommit ||
          existing.sourceVersion !== input.sourceVersion) fail("PROJECT_GIT_UPSTREAM_RECEIPT_CONFLICT");
        return existing;
      }
      if ((await directoryEntriesIfPresent(join(this.#projectState(input.projectId), "upstream-receipts"))).length >= 1000) fail("PROJECT_GIT_UPSTREAM_RECEIPT_LIMIT");
      const upstream = await this.#storedUpstream(binding);
      if (upstream === undefined) fail("PROJECT_GIT_UPSTREAM_NOT_CONNECTED");
      await this.#sourceIdentity(upstream);
      const source = await resolveSourceGit(upstream.sourceRoot, undefined, input.sourceRef);
      if (source.commit !== input.expectedSourceCommit) fail("PROJECT_GIT_UPSTREAM_REF_CHANGED");
      const scratch = await this.#scratch(input.projectId);
      try {
        await this.#initialize(scratch, source.commit.length, true);
        await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
        await this.#requireCommit(scratch, source.commit);
        await this.#requireCommit(scratch, binding.initialCommit);
        const related = await this.#command(scratch, ["merge-base", binding.initialCommit, source.commit]);
        if (related.code !== 0) fail("PROJECT_GIT_UPSTREAM_HISTORY_UNRELATED");
        // Local Git refresh admits committed changes, not a fresh folder snapshot.
        // Existing binary evidence and the total tracked tree do not become an import budget.
        const { changedPaths, repairs } = await this.#changeSummary(scratch, binding.initialCommit, source.commit);
        requireNoRepairs(repairs);
        await this.#verifyChanges(scratch, binding.initialCommit, source.commit, changedPaths, repairs);
        requireNoRepairs(repairs);
        await this.#sourceIdentity(upstream);
        if ((await resolveSourceGit(upstream.sourceRoot, undefined, input.sourceRef)).commit !== source.commit) fail("PROJECT_GIT_UPSTREAM_REF_CHANGED");
        await this.#transfer(scratch, binding.repositoryPath, [source.commit], true);
        const receipt: ProjectGitUpstreamReceipt = { receiptId: input.receiptId, projectId: input.projectId,
          repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
          sourceRef: input.sourceRef, commitSha: source.commit, importedAt: timestamp(this.#options.now()), sourceVersion: input.sourceVersion };
        const ref = upstreamRef(receipt.receiptId);
        const written = await this.#command(binding.repositoryPath, ["update-ref", ref, receipt.commitSha, zeroSha(receipt.commitSha)]);
        if (written.code !== 0 && await this.#text(binding.repositoryPath, ["rev-parse", "--verify", ref]) !== receipt.commitSha) fail("PROJECT_GIT_UPSTREAM_RECEIPT_CONFLICT");
        const destination = this.#upstreamReceiptFile(input.projectId, input.receiptId);
        await ensureDirectory(this.#projectState(input.projectId), dirname(destination));
        await this.#immutableJson(destination, receipt);
        return receipt;
      } finally { await this.#removeScratch(scratch); }
    });
  }

  /** Validate the saved upstream receipt against repository identity, its immutable ref and the retained commit. */
  async readUpstreamReceipt(projectId: string, receiptId: string): Promise<ProjectGitUpstreamReceipt | undefined> {
    identifier(projectId); identifier(receiptId);
    const value = await readJsonIfPresent(this.#upstreamReceiptFile(projectId, receiptId));
    if (value === undefined) return undefined;
    let receipt: ProjectGitUpstreamReceipt;
    try { receipt = parseProjectGitUpstreamReceipt(value); } catch { fail("PROJECT_GIT_UPSTREAM_RECEIPT_INVALID"); }
    if (receipt.projectId !== projectId || receipt.receiptId !== receiptId) fail("PROJECT_GIT_UPSTREAM_RECEIPT_INVALID");
    const binding = await this.#requireBinding(projectId);
    requireRepository(binding, receipt);
    if (await this.#text(binding.repositoryPath, ["rev-parse", "--verify", upstreamRef(receiptId)]) !== receipt.commitSha) fail("PROJECT_GIT_UPSTREAM_RECEIPT_DRIFT");
    await this.#requireCommit(binding.repositoryPath, receipt.commitSha);
    return receipt;
  }

  /** Require the saved attempt, workspace and Git coordinates to match recovery input while preserving an in-progress Git operation. */
  async restoreAttempt(input: ProjectGitWorkspaceAttempt): Promise<void> {
    return this.#withCheckoutUse(async () => {
      const binding = await this.#requireBinding(input.projectId);
      const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, input.attemptId));
      if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
      requireAttempt(attempt, input);
      if (attempt.workspace !== input.workspace || attempt.branch !== input.branch || attempt.baseCommit !== input.baseCommit ||
          attempt.repositoryId !== input.repositoryId || attempt.repositoryGeneration !== input.repositoryGeneration ||
          attempt.gitDirectory !== input.gitDirectory || attempt.gitCommonDirectory !== input.gitCommonDirectory) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
      await this.#verifyAttemptDirectory(binding, attempt, true);
    });
  }

  /** Resolve the Task’s durable active writer and require its attempt/fence metadata to agree. */
  async readWorkspaceWriter(projectId: string, workItemId: string): Promise<ProjectGitWorkspaceAttempt | undefined> {
    const active = await this.#activeAttempt(projectId, workItemId);
    if (active === undefined) return undefined;
    const attempt = await this.#readAttempt(this.#attemptFile(projectId, active.attemptId));
    if (!attempt || attempt.projectId !== projectId || attempt.workItemId !== workItemId || attempt.fence !== active.fence) {
      fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    }
    return publicAttempt(attempt);
  }

  /** Require the current Task owner and exact Git contract before returning a validated retained worktree. */
  async readRetainedAttempt(input: Parameters<NonNullable<ProjectGitWorkspacePort["readRetainedAttempt"]>>[0]): Promise<ProjectGitWorkspaceAttempt | undefined> {
    return this.#withCheckoutUse(async () => {
      const binding = await this.#requireBinding(input.projectId);
      requireRepository(binding, parseTaskGitContract(input.git));
      const active = await this.#activeAttempt(input.projectId, input.workItemId);
      if (!active) return undefined;
      const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, active.attemptId));
      if (!attempt || attempt.workItemId !== input.workItemId || attempt.agentId !== input.agentId ||
          attempt.fence !== active.fence || !isDeepStrictEqual(parseTaskGitContract(attempt.git), parseTaskGitContract(input.git))) {
        fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
      }
      await this.restoreAttempt(attempt);
      await this.#taskWorkspace(binding, input.workItemId, attempt);
      return publicAttempt(attempt);
    });
  }

  /** Record a higher-fenced attempt for the same Task/owner/contract on its retained worktree; this path does not reset or recopy its work. */
  async recoverAttempt(input: AllocateProjectGitWorkspace & {
    readonly predecessor: ProjectGitWorkspaceAttempt; readonly excludeOutput: boolean;
  }, onPreparation?: ProjectGitPreparationObserver): Promise<ProjectGitWorkspaceAttempt> {
    validateAttemptInput(input);
    const previous = input.predecessor;
    if (input.projectId !== previous.projectId || input.workItemId !== previous.workItemId ||
        input.agentId !== previous.agentId || input.attemptId === previous.attemptId || input.fence <= previous.fence ||
        !isDeepStrictEqual(parseTaskGitContract(input.git), parseTaskGitContract(previous.git))) {
      fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    }
    return this.#prepareTask(input, onPreparation, async timing => {
      timing?.start("gitRecoverAttempt");
      await this.restoreAttempt(previous);
      timing?.start("gitReadBinding");
      const binding = await this.#requireBinding(input.projectId);
      const metadata = this.#attemptFile(input.projectId, input.attemptId);
      const existing = await this.#readAttempt(metadata);
      if (existing) {
        timing?.start("gitVerifyAttempt");
        requireAttempt(existing, input);
        await this.#verifyAttemptDirectory(binding, existing, true);
        return publicAttempt(existing);
      }
      const retained = await this.#taskWorkspace(binding, input.workItemId, previous, undefined, timing);
      timing?.start("gitResolveSubmissionBase");
      const attempt: StoredAttempt = {
        projectId: input.projectId, workItemId: input.workItemId, agentId: input.agentId,
        attemptId: input.attemptId, fence: input.fence, git: input.git,
        repositoryId: previous.repositoryId, repositoryGeneration: previous.repositoryGeneration,
        branch: previous.branch, baseCommit: await this.#submissionBase(binding, { ...previous,
          gitDirectory: retained.gitDirectory, gitCommonDirectory: retained.gitCommonDirectory }),
        workspace: retained.workspace, gitDirectory: retained.gitDirectory, gitCommonDirectory: retained.gitCommonDirectory,
      };
      timing?.start("gitVerifyAttempt");
      await this.#verifyAttemptDirectory(binding, attempt, true);
      timing?.start("gitSaveAttempt");
      await ensureDirectory(this.#projectState(input.projectId), dirname(metadata));
      await this.#immutableJson(metadata, attempt);
      return publicAttempt(attempt);
    });
  }

  /** Validate the authored base, target and source candidates, then reserve an attempt on the Task’s retained or newly created branch. */
  allocate(input: AllocateProjectGitWorkspace, onPreparation?: ProjectGitPreparationObserver): Promise<ProjectGitWorkspaceAttempt> {
    validateAttemptInput(input);
    return this.#prepareTask(input, onPreparation, async timing => {
      timing?.start("gitReadBinding");
      const binding = await this.#requireBinding(input.projectId);
      const git = parseTaskGitContract(input.git);
      const publishes = taskGitHasTarget(git);
      requireRepository(binding, git);
      const metadata = this.#attemptFile(input.projectId, input.attemptId);
      const existing = await this.#readAttempt(metadata);
      if (existing !== undefined) {
        timing?.start("gitVerifyAttempt");
        requireAttempt(existing, { ...input, git });
        await this.#verifyAttemptDirectory(binding, existing, true);
        return publicAttempt(existing);
      }
      timing?.start("gitValidateBase");
      const published = publishes ? await this.#head(binding) : binding.initialCommit;
      const baseCandidate = git.baseCandidate === undefined ? undefined : await this.#requireCandidate(binding, git.baseCandidate.candidateId);
      if (baseCandidate !== undefined && baseCandidate.commitSha !== git.baseCommit) fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
      // Publishing and merging Tasks (ADR-285) name exact submitted sources.
      for (const source of git.sourceCandidates ?? []) {
        const candidate = await this.#requireCandidate(binding, source.candidateId);
        if (candidate.commitSha !== source.commitSha) fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
      }
      if (publishes) {
        if (git.targetRef !== binding.integrationRef || git.operation === "integration" &&
            (git.expectedTargetCommit !== published || git.baseCommit !== published)) {
          fail("PROJECT_GIT_TARGET_CONFLICT");
        }
        await this.#requireUpstreamSelection(binding, git);
      } else if (git.baseCommit !== published && !await this.isRepositoryRevision(input.projectId, git.baseCommit)) {
        const candidates = await this.listCandidates(input.projectId, { commitSha: git.baseCommit });
        if (!candidates.some((candidate) => candidate.commitSha === git.baseCommit)) fail("PROJECT_GIT_BASE_NOT_ADMITTED");
      }
      await this.#requireCommit(binding.repositoryPath, git.baseCommit);
      // ADR-290: a writing Task joins its request's shared checkout, measured from the head it joins.
      const sharedHead = git.sharedCheckout === undefined ? undefined
        : await this.#joinSharedCheckout(binding, input.workItemId, git, publishes, input.retainedWorkspace, timing);
      if (input.retainedWorkspace === undefined && sharedHead === undefined) {
        await this.#adoptChainWorkspace(binding, input.workItemId, git, timing);
      }
      const retained = await this.#taskWorkspace(binding, input.workItemId, input.retainedWorkspace, git.baseCommit, timing);
      timing?.start("gitResolveSubmissionBase");
      const branch = (await resolveSourceGit(retained.workspace)).branch ?? retained.branch;
      const attempt: StoredAttempt = { projectId: input.projectId, workItemId: input.workItemId, agentId: input.agentId,
        attemptId: input.attemptId, fence: input.fence, git, repositoryId: binding.repositoryId,
        repositoryGeneration: binding.repositoryGeneration, workspace: retained.workspace,
        branch, baseCommit: sharedHead ?? git.baseCommit, gitDirectory: retained.gitDirectory, gitCommonDirectory: retained.gitCommonDirectory };
      const resolved = { ...attempt, baseCommit: await this.#submissionBase(binding, attempt) };
      timing?.start("gitSaveAttempt");
      await ensureDirectory(this.#projectState(input.projectId), dirname(metadata));
      await this.#immutableJson(metadata, resolved);
      return publicAttempt(resolved);
    });
  }

  /** Begin the allocation trace before joining the Task's serial queue. */
  #prepareTask<T>(input: AllocateProjectGitWorkspace, observe: ProjectGitPreparationObserver | undefined,
    prepare: (timing?: GitPreparationTiming) => Promise<T>): Promise<T> {
    return withGitPreparationTiming(this.#options.now, observe, timing => {
      timing?.start("gitTaskLock");
      return this.#exclusive(`task:${input.projectId}:${input.workItemId}`, () => prepare(timing));
    });
  }

  /** Validate custody, stop the predecessor, revalidate authority and publish the new writer fence without resetting the checkout. */
  async activateAttempt(input: ProjectGitWorkspaceAttempt, quiesce: (attemptId: string) => Promise<void>, validate?: () => Promise<void>): Promise<void> {
    return this.#exclusive(`task:${input.projectId}:${input.workItemId}`, async () => {
      await validate?.();
      const binding = await this.#requireBinding(input.projectId);
      const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, input.attemptId));
      if (attempt === undefined) fail("PROJECT_GIT_ATTEMPT_MISSING");
      requireAttempt(attempt, input);
      if (attempt.workspace !== input.workspace) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
      await this.#verifyAttemptDirectory(binding, attempt, true);
      const retained = await this.#taskWorkspace(binding, input.workItemId, attempt);
      const activeFile = this.#taskFile(input.projectId, input.workItemId, "active");
      const active = await this.#activeAttempt(input.projectId, input.workItemId);
      if (active?.attemptId === input.attemptId && active.fence === input.fence) return;
      if (active !== undefined && input.fence <= active.fence) fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
      const previousId = active?.attemptId ?? retained.predecessorAttemptId;
      if (previousId !== undefined && previousId !== input.attemptId) await quiesce(previousId);
      await validate?.();
      // Shared Git history already contains normal Task work. Import only an
      // explicitly admitted object missing from the bound repository, never reset.
      for (const commit of [attempt.git.baseCommit, ...(attempt.git.sourceCandidates ?? []).map(source => source.commitSha),
        ...(attempt.git.upstreamSource === undefined ? [] : [attempt.git.upstreamSource.commitSha])]) {
        if ((await this.#command(attempt.gitCommonDirectory, ["cat-file", "-e", `${commit}^{commit}`])).code !== 0) {
          await this.#transfer(binding.repositoryPath, attempt.gitCommonDirectory, [commit], true);
        }
      }
      const pending = `${activeFile}.${safeKey(this.#options.createId())}.pending`;
      await durableWrite(pending, Buffer.from(`${JSON.stringify({ attemptId: input.attemptId, fence: input.fence })}\n`), true);
      await rename(pending, activeFile);
    });
  }

  /**
   * ADR-290: every writing Task of one request works in one checkout on one
   * branch, created from the first Task's base. A Task joins it when its authored base is
   * already in that branch's history (a publishing Task merges the target itself); otherwise,
   * or when the Task already has its own checkout, it keeps the ordinary per-Task path.
   * Returns the branch head the Task joined, or undefined for the ordinary path.
   */
  async #joinSharedCheckout(binding: StoredBinding, workItemId: string, git: TaskGitContract, publishes: boolean,
    retainedWorkspace: ProjectGitWorkspaceAttempt | undefined, timing?: GitPreparationTiming): Promise<string | undefined> {
    timing?.start("gitSharedLock");
    return this.#exclusive(`shared:${binding.projectId}:${git.sharedCheckout}`, async () => {
      timing?.start("gitJoinSharedCheckout");
      const own = this.#taskFile(binding.projectId, workItemId, "workspace");
      const sharedId = `shared-checkout\0${git.sharedCheckout}`;
      const sharedFile = this.#taskFile(binding.projectId, sharedId, "workspace");
      const shared = await this.#readTaskWorkspace(sharedFile, binding.projectId, sharedId, true, timing);
      const saved = await this.#readTaskWorkspace(own, binding.projectId, workItemId, true, timing);
      if (saved !== undefined || retainedWorkspace !== undefined) {
        // ADR-440: retrying a member must not promote unfinished work into its baseline.
        if (shared === undefined || (saved?.workspace ?? retainedWorkspace?.workspace) !== shared.workspace) return undefined;
        return this.#sharedCheckoutBase(binding, workItemId, git, shared, git.baseCommit);
      }
      if (shared !== undefined) {
        const head = (await resolveSourceGit(shared.workspace, true)).commit;
        if ((await this.#command(shared.gitCommonDirectory, ["cat-file", "-e", `${git.baseCommit}^{commit}`])).code !== 0) {
          timing?.start("gitTransferBase");
          await this.#transfer(binding.repositoryPath, shared.gitCommonDirectory, [git.baseCommit], true);
          timing?.start("gitJoinSharedCheckout");
        }
        if (!publishes && !await this.#ancestor(shared.gitCommonDirectory, git.baseCommit, head) &&
            !await this.#advanceFeature(binding, shared, git, head)) return undefined;
      }
      const checkout = shared ?? await this.#taskWorkspace(binding, sharedId, undefined, git.baseCommit, timing);
      timing?.start("gitSaveWorkspace");
      await ensureDirectory(this.#projectState(binding.projectId), dirname(own));
      const { predecessorAttemptId: _none, ...member } = checkout;
      const base = await this.#sharedCheckoutBase(binding, workItemId, git, checkout,
        (await resolveSourceGit(checkout.workspace, true)).commit, false);
      await this.#immutableJson(own, { ...member, workItemId } satisfies StoredTaskWorkspace);
      return base;
    });
  }

  /** Follow our own integration commit when its tree is already checked out.
   * Compare-and-swap only the private branch. A divergent tree, changed ref
   * or retained edit never triggers a reset, checkout or index rewrite. */
  async #advanceFeature(binding: StoredBinding, shared: StoredTaskWorkspace, git: TaskGitContract, head: string): Promise<boolean> {
    if (!isFeatureCheckout(git.sharedCheckout) || git.baseCandidate || git.historyPolicy || git.sourceCandidates ||
        git.upstreamSource || git.targetRef || git.operation !== "work") return false;
    const preferred = workBranch(binding.projectId, shared.workItemId);
    const ref = `refs/heads/${shared.branch}`;
    if (ref === binding.integrationRef || (shared.branch !== preferred &&
        !new RegExp(`^${preferred}-[1-9][0-9]{0,2}$`, "u").test(shared.branch))) return false;
    await boundGitWorktree(shared.workspace, shared.gitCommonDirectory, shared.gitDirectory);
    const source = await resolveSourceGit(shared.workspace, true);
    if (source.branch !== shared.branch || source.gitDirectory !== shared.gitDirectory ||
        source.commonDirectory !== shared.gitCommonDirectory || source.commit !== head ||
        git.baseCommit !== await this.#head(binding) ||
        !await this.#ancestor(shared.gitCommonDirectory, head, git.baseCommit)) return false;
    const [treeBytes, inspection] = await pairedGitReads(
      () => this.#git(shared.gitCommonDirectory, ["rev-parse", `${head}^{tree}`, `${git.baseCommit}^{tree}`]),
      () => this.#inspectWorkspace(shared.workspace, true, true, true),
    );
    const trees = utf8(treeBytes).trim().split(/\s+/u);
    if (trees.length !== 2 || !SHA.test(trees[0]!) || trees[0] !== trees[1] ||
        inspection.git !== "clean" || inspection.headCommit !== head || inspection.branch !== shared.branch) return false;
    return (await this.#command(shared.gitCommonDirectory, ["update-ref", "--no-deref", ref, git.baseCommit, head])).code === 0;
  }

  /** Resolve the original shared join baseline without rewriting an immutable attempt or candidate. */
  async #submissionBase(binding: StoredBinding, attempt: StoredAttempt): Promise<string> {
    if (!await this.#isSharedTaskWorkspace(binding, attempt)) return attempt.baseCommit;
    return this.#sharedCheckoutBase(binding, attempt.workItemId, attempt.git, attempt, attempt.baseCommit);
  }

  /**
   * ADR-440: a Task joins once per authored base, even across retries, handovers and
   * shared-label changes. Legacy allocations are evidence for that join, not HEAD.
   * This on-demand metadata repair never changes a source ref or old receipt.
   */
  async #sharedCheckoutBase(binding: StoredBinding, workItemId: string, git: TaskGitContract,
    checkout: BoundGitWorktree & { readonly workspace: string }, initialBase: string, inferLegacy = true): Promise<string> {
    const selection = { projectId: binding.projectId, workItemId, repositoryId: binding.repositoryId,
      repositoryGeneration: binding.repositoryGeneration, authoredBaseCommit: git.baseCommit };
    const directory = join(this.#projectState(binding.projectId), "tasks");
    const path = join(directory, `${safeKey(JSON.stringify(selection))}.shared-base.json`);
    const receipt = await readJsonIfPresent(path);
    if (receipt !== undefined) {
      const saved = object(receipt);
      if (saved["schemaVersion"] !== "orchestra.git-shared-base.v1" || !isDeepStrictEqual(saved["selection"], selection) ||
          this.#ownedLocation(saved["workspace"]) !== checkout.workspace ||
          this.#ownedLocation(saved["gitDirectory"]) !== checkout.gitDirectory ||
          this.#ownedLocation(saved["gitCommonDirectory"]) !== checkout.gitCommonDirectory ||
          typeof saved["baseCommit"] !== "string" || !SHA.test(saved["baseCommit"])) fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
      return saved["baseCommit"];
    }
    let first: StoredAttempt | undefined, ambiguous = false;
    // Read bounded private records once for an old Task. Unrelated Tasks do not
    // participate; only validated custody for this exact Task can witness its join.
    for (const name of inferLegacy ? await directoryEntriesIfPresent(join(this.#projectState(binding.projectId), "attempts")) : []) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
      const attemptPath = join(this.#projectState(binding.projectId), "attempts", name);
      const value = await identifiableCustodyRecord(attemptPath);
      if (value === undefined || value["projectId"] !== binding.projectId || value["workItemId"] !== workItemId) continue;
      const prior = (await this.#readAttempt(attemptPath))!;
      if (name !== `${safeKey(prior.attemptId)}.json`) fail("PROJECT_GIT_ATTEMPT_METADATA_INVALID");
      if (prior.repositoryId !== binding.repositoryId || prior.repositoryGeneration !== binding.repositoryGeneration ||
          prior.git.baseCommit !== git.baseCommit || prior.workspace !== checkout.workspace ||
          prior.gitDirectory !== checkout.gitDirectory || prior.gitCommonDirectory !== checkout.gitCommonDirectory) continue;
      if (first === undefined || prior.fence < first.fence) { first = prior; ambiguous = false; }
      else if (prior.fence === first.fence && prior.baseCommit !== first.baseCommit) ambiguous = true;
    }
    if (ambiguous) fail("PROJECT_GIT_RECOVERY_BINDING_CHANGED");
    const baseCommit = first?.baseCommit ?? initialBase;
    await this.#requireCommit(baseCommit === git.baseCommit ? binding.repositoryPath : checkout.gitCommonDirectory, baseCommit);
    await ensureDirectory(this.#projectState(binding.projectId), directory);
    await this.#immutableJson(path, { schemaVersion: "orchestra.git-shared-base.v1", selection,
      workspace: checkout.workspace, gitDirectory: checkout.gitDirectory, gitCommonDirectory: checkout.gitCommonDirectory, baseCommit });
    return baseCommit;
  }

  /** The service-owned location of one Task's checkout. */
  #defaultTaskWorkspace(binding: StoredBinding, workItemId: string): string {
    const workspace = join(binding.workspaceRoot, ".orchestra", "workspaces", `@${physicalKey(`${binding.projectId}\0${workItemId}`)}`, "repository");
    requireTaskWorkspacePath(workspace);
    return workspace;
  }

  /**
   * ADR-287: a chain step continues in its dependency's retained checkout. It applies only
   * when this Task has no checkout yet, starts from exactly one dependency result
   * (baseCandidate) without publishing, and that dependency's checkout is still at the
   * submitted commit. The checkout moves to this Task's location on this Task's own branch,
   * keeping build outputs; service-owned bridge and input folders are cleared. Every step
   * is journaled so a crash resumes it; any failed precondition keeps the ordinary path.
   */
  async #adoptChainWorkspace(binding: StoredBinding, workItemId: string, git: TaskGitContract, timing?: GitPreparationTiming): Promise<void> {
    if (git.baseCandidate === undefined || taskGitHasTarget(git) || git.sourceCandidates !== undefined) return;
    timing?.start("gitAdoptChainCheckout");
    const own = this.#taskFile(binding.projectId, workItemId, "workspace");
    if (await readJsonIfPresent(own) !== undefined) return;
    const intentPath = `${own}.adopting`;
    type Intent = { donorWorkItemId: string; from: string; to: string; commit: string; branch: string; gitCommonDirectory: string };
    const originalIntent = await readJsonIfPresent(intentPath) as Intent | undefined;
    let intent = originalIntent === undefined ? undefined : { ...originalIntent,
      from: this.#ownedLocation(originalIntent.from), to: this.#ownedLocation(originalIntent.to),
      gitCommonDirectory: this.#ownedLocation(originalIntent.gitCommonDirectory) };
    if (intent === undefined) {
      const candidate = await this.#requireCandidate(binding, git.baseCandidate.candidateId).catch(() => undefined);
      if (candidate === undefined || candidate.workItemId === workItemId || candidate.commitSha !== git.baseCommit) return;
      const donorFile = this.#taskFile(binding.projectId, candidate.workItemId, "workspace");
      const donor = await this.#readTaskWorkspace(donorFile, binding.projectId, candidate.workItemId);
      if (donor === undefined || !await exists(donor.workspace)) return;
      // ADR-290: a shared request checkout belongs to every Task of that request; it is never handed over.
      if (donor.workspace !== await canonicalDirectory(this.#defaultTaskWorkspace(binding, candidate.workItemId)).catch(() => undefined)) return;
      const observed = await resolveSourceGit(donor.workspace, true).catch(() => undefined);
      const source = await resolveSourceGit(await this.#repositoryRoot(binding));
      const to = this.#defaultTaskWorkspace(binding, workItemId);
      if (observed?.commit !== candidate.commitSha || donor.gitCommonDirectory !== source.commonDirectory || await exists(to)) return;
      intent = { donorWorkItemId: candidate.workItemId, from: donor.workspace, to, commit: candidate.commitSha,
        branch: await this.#availableWorkBranch(source.commonDirectory, workBranch(binding.projectId, workItemId)),
        gitCommonDirectory: source.commonDirectory };
      await ensureDirectory(this.#projectState(binding.projectId), dirname(own));
      await this.#immutableJson(intentPath, intent);
    }
    const root = await this.#repositoryRoot(binding);
    if (await exists(intent.from) && !await exists(intent.to)) {
      await ensureDirectory(binding.workspaceRoot, dirname(intent.to));
      const moved = await this.#command(root, ["--git-dir", intent.gitCommonDirectory, "--work-tree", root,
        "worktree", "move", intent.from, intent.to]);
      if (moved.code !== 0) {
        // Nothing moved: keep the ordinary fresh-checkout path.
        if (await exists(intent.from) && !await exists(intent.to)) { await rm(intentPath, { force: true }); return; }
        fail("PROJECT_GIT_OPERATION_FAILED");
      }
    }
    const coordinates = await boundGitWorktree(intent.to, intent.gitCommonDirectory);
    const branchRef = `refs/heads/${intent.branch}`;
    const existing = await this.#command(intent.gitCommonDirectory, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`]);
    if (existing.code !== 0) await this.#git(intent.gitCommonDirectory, ["update-ref", branchRef, intent.commit, ""]);
    else if (utf8(existing.stdout).trim() !== intent.commit) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
    // Ref commands only: no checkout, hooks or filters run on the moved files.
    await this.#git(coordinates.gitDirectory, ["symbolic-ref", "HEAD", branchRef]);
    for (const folder of [".orchestra", "inputs"]) {
      const path = join(intent.to, folder);
      if (await exists(path)) { await canonicalWithin(binding.workspaceRoot, path); await this.#removeAfterGitClose(path, true); }
    }
    const donorFile = this.#taskFile(binding.projectId, intent.donorWorkItemId, "workspace");
    await this.#immutableJson(`${donorFile}.handedover`, { projectId: binding.projectId, workItemId: intent.donorWorkItemId, to: workItemId });
    await this.#immutableJson(own, { projectId: binding.projectId, workItemId, workspace: await canonicalDirectory(intent.to),
      branch: intent.branch, ...coordinates } satisfies StoredTaskWorkspace);
    await rm(donorFile, { force: true });
    await rm(intentPath, { force: true });
  }

  /** Find an unused deterministic branch spelling within a bounded suffix search; Git worktree creation still enforces uniqueness. */
  async #availableWorkBranch(workspace: string, preferred: string): Promise<string> {
    for (let suffix = 0; suffix < 1000; suffix += 1) {
      const branch = suffix === 0 ? preferred : `${preferred}-${suffix}`;
      const exists = await this.#command(workspace, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (exists.code === 1) return branch;
      if (exists.code !== 0) fail("PROJECT_GIT_OPERATION_FAILED");
    }
    fail("PROJECT_GIT_WORK_BRANCH_LIMIT");
  }

  /** Repair only the retained writer's checkout from a pinned, already integrated project result; never replace source selections. */
  repairTaskDependencies(input: AllocateProjectGitWorkspace & { readonly operationId: string },
    validate: () => Promise<void>): Promise<ProjectGitDependencyRepair> {
    validateAttemptInput(input); identifier(input.operationId);
    return this.#exclusive(`publish:${input.projectId}`, () => this.#exclusive(`task:${input.projectId}:${input.workItemId}`, async () => {
      await validate();
      const binding = await this.#requireBinding(input.projectId);
      const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, input.attemptId));
      if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
      const checkCustody = async () => {
        requireAttempt(attempt, input);
        const active = await this.#activeAttempt(input.projectId, input.workItemId);
        if (active?.attemptId !== attempt.attemptId || active.fence !== attempt.fence) fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
        await this.#verifyAttemptDirectory(binding, attempt);
        for (const selected of attempt.git.sourceCandidates ?? []) {
          const candidate = await this.#requireCandidate(binding, selected.candidateId);
          if (candidate.commitSha !== selected.commitSha) fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
        }
      };
      await checkCustody();
      const source = await resolveSourceGit(attempt.workspace, true);
      const root = await this.#repositoryRoot(binding);
      if (!source.branch || `refs/heads/${source.branch}` === binding.integrationRef || attempt.workspace === root) {
        fail("PROJECT_GIT_DEPENDENCY_REPAIR_TARGET_INVALID");
      }
      const selection = { projectId: input.projectId, workItemId: input.workItemId, agentId: input.agentId,
        attemptId: input.attemptId, fence: input.fence, git: parseTaskGitContract(input.git), operationId: input.operationId };
      const directory = join(this.#projectState(input.projectId), "dependency-repairs");
      const intentPath = join(directory, `${safeKey(input.operationId)}.json`);
      const resultPath = join(directory, `${safeKey(input.operationId)}.completed.json`);
      const saved = await readJsonIfPresent(intentPath);
      let previousCommit: string, commitSha: string;
      let outcome: "repaired" | "alreadyIntegrated" = "repaired";
      if (saved !== undefined) {
        const prior = object(saved);
        if (prior["schemaVersion"] !== "orchestra.git-dependency-repair.v1" ||
            JSON.stringify(prior["selection"]) !== JSON.stringify(selection) || prior["branch"] !== source.branch ||
            this.#ownedLocation(prior["workspace"]) !== attempt.workspace ||
            this.#ownedLocation(prior["gitDirectory"]) !== source.gitDirectory ||
            this.#ownedLocation(prior["commonDirectory"]) !== source.commonDirectory ||
            typeof prior["previousCommit"] !== "string" || !SHA.test(prior["previousCommit"]) ||
            typeof prior["commitSha"] !== "string" || !SHA.test(prior["commitSha"]) ||
            !["repaired", "alreadyIntegrated"].includes(prior["outcome"] as string)) {
          fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
        }
        previousCommit = prior["previousCommit"]; commitSha = prior["commitSha"];
        outcome = prior["outcome"] as typeof outcome;
        const completed = await readJsonIfPresent(resultPath);
        if (completed !== undefined) {
          const result = { status: outcome, previousCommit, commitSha };
          if (JSON.stringify(completed) !== JSON.stringify(result)) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
          await validate();
          return result;
        }
      } else {
        let integrated = true;
        for (const selected of attempt.git.sourceCandidates ?? []) {
          if (!await this.#ancestor(source.commonDirectory, selected.commitSha, source.commit)) integrated = false;
        }
        previousCommit = source.commit;
        if (integrated) {
          outcome = "alreadyIntegrated"; commitSha = source.commit;
          await this.#transfer(source.commonDirectory, binding.repositoryPath, [source.commit], true);
        } else {
          // A Task reservation excludes its own writer, not sibling writers in
          // the request's actual shared checkout. A fallback label alone is not
          // membership: only the saved checkout's exact custody proves it.
          if (await this.#isSharedTaskWorkspace(binding, attempt)) return { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_SHARED_CHECKOUT" };
          commitSha = await this.#head(binding);
          for (const selected of attempt.git.sourceCandidates ?? []) {
            if (!await this.#ancestor(binding.repositoryPath, selected.commitSha, commitSha)) {
              return { status: "needsWork", reasonCode: "PROJECT_GIT_SOURCE_NOT_INTEGRATED" };
            }
          }
          if (!await this.#ancestor(source.commonDirectory, previousCommit, commitSha)) {
            return { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_REPAIR_DIVERGED" };
          }
          // This first repair slice touches only a clean checkout. Even unrelated
          // untracked files are retained and handed back to the owner, never removed.
          if ((await this.inspectWorkspace(attempt.workspace)).git !== "clean") {
            return { status: "needsWork", reasonCode: "PROJECT_GIT_WORKSPACE_DIRTY" };
          }
        }
        await validate(); await checkCustody();
        await ensureDirectory(this.#options.stateRoot, directory);
        await this.#immutableJson(intentPath, { schemaVersion: "orchestra.git-dependency-repair.v1", selection,
          workspace: attempt.workspace, gitDirectory: source.gitDirectory, commonDirectory: source.commonDirectory,
          branch: source.branch, previousCommit, commitSha, outcome });
      }
      if (outcome === "alreadyIntegrated") {
        if (previousCommit !== commitSha) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
        await validate(); await checkCustody();
        const current = await resolveSourceGit(attempt.workspace, true);
        if (current.commit !== commitSha || current.branch !== source.branch) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
        const result = { status: outcome, previousCommit, commitSha };
        await this.#immutableJson(resultPath, result);
        return result;
      }
      // A pending operation never follows a newer target or silently retries an
      // unrelated checkout change. Exact tree/index reconciliation is below.
      if (source.commit !== previousCommit && source.commit !== commitSha) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
      if (await this.#isSharedTaskWorkspace(binding, attempt)) return { status: "needsWork", reasonCode: "PROJECT_GIT_DEPENDENCY_SHARED_CHECKOUT" };
      await this.#requireCommit(binding.repositoryPath, commitSha);
      for (const selected of attempt.git.sourceCandidates ?? []) {
        if (!await this.#ancestor(binding.repositoryPath, selected.commitSha, commitSha)) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
      }
      if (!await this.#ancestor(source.commonDirectory, previousCommit, commitSha)) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
      let checkout: { apply(): Promise<void>; close(): Promise<void> } | undefined;
      try {
        const indexBefore = await boundedRead(join(source.gitDirectory, "index"), MAX_METADATA_BYTES);
        checkout = await this.#prepareCheckoutUpdate(binding, { root: attempt.workspace,
          targetRef: `refs/heads/${source.branch}`, expected: previousCommit, commitSha,
          identity: { repairId: input.operationId }, receiptId: `dependency-repair:${input.operationId}` });
        await validate(); await checkCustody();
        const current = await resolveSourceGit(attempt.workspace, true);
        if (current.branch !== source.branch || (current.commit !== previousCommit && current.commit !== commitSha) ||
            current.gitDirectory !== source.gitDirectory || current.commonDirectory !== source.commonDirectory) {
          fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
        }
        if (!indexBefore.equals(await boundedRead(join(source.gitDirectory, "index"), MAX_METADATA_BYTES))) {
          fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
        }
        // Only a pending receipt may reconcile an earlier pinned target after
        // the project advances. A first invocation rechecks its exact target.
        if (saved === undefined && await this.#head(binding) !== commitSha) {
          fail("PROJECT_GIT_UPSTREAM_REF_CHANGED");
        }
        await checkout.apply();
        const after = await resolveSourceGit(attempt.workspace, true);
        if (after.commit !== commitSha || after.branch !== source.branch) fail("PROJECT_GIT_WORKSPACE_RECONCILIATION_REQUIRED");
        const result = { status: "repaired" as const, previousCommit, commitSha };
        await this.#immutableJson(resultPath, result);
        return result;
      } catch (error) {
        if (error instanceof ProjectGitWorkspaceError && ["PROJECT_GIT_WORKSPACE_DIRTY", "PROJECT_GIT_WORKSPACE_BUSY"].includes(error.reasonCode)) {
          return { status: "needsWork", reasonCode: error.reasonCode };
        }
        throw error;
      } finally { await checkout?.close(); }
    }));
  }

  /** Membership follows saved custody even when a later retained attempt changes or omits its sharedCheckout label. */
  async #isSharedTaskWorkspace(binding: StoredBinding, attempt: StoredAttempt): Promise<boolean> {
    // Shared allocation uses its separate internal shared ID's directory; chain
    // adoption moves to this Task's own default. Ordinary custody needs no reads
    // of unrelated Task records, including any malformed historical record.
    if (attempt.workspace === this.#defaultTaskWorkspace(binding, attempt.workItemId)) return false;
    const directory = join(this.#projectState(attempt.projectId), "tasks");
    const direct = attempt.git.sharedCheckout === undefined ? undefined
      : `${safeKey(`shared-checkout\0${attempt.git.sharedCheckout}`)}.workspace.json`;
    const names = direct === undefined ? await readdir(directory)
      : [direct, ...(await readdir(directory)).filter(name => name !== direct)];
    for (const name of names) {
      if (!name.endsWith(".workspace.json")) continue;
      const path = join(directory, name), saved = await identifiableCustodyRecord(path);
      if (saved === undefined) continue;
      const workItemId = saved["workItemId"];
      if (typeof workItemId !== "string" || !workItemId.startsWith("shared-checkout\0")) continue;
      if (name !== direct && (typeof saved["workspace"] !== "string" || !isAbsolute(saved["workspace"]) ||
          this.#ownedLocation(saved["workspace"]) !== attempt.workspace)) continue;
      if (name !== `${safeKey(workItemId)}.workspace.json`) fail("PROJECT_GIT_AGENT_WORKSPACE_INVALID");
      const shared = await this.#readTaskWorkspace(path, attempt.projectId, workItemId);
      if (shared?.workspace !== attempt.workspace) continue;
      if (shared.gitDirectory !== attempt.gitDirectory || shared.gitCommonDirectory !== attempt.gitCommonDirectory) {
        fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      }
      return true;
    }
    return false;
  }

  /** Return a positively completed immutable operation, without requiring its former writer to remain current. */
  async readTaskDependencyRepair(input: { readonly projectId: string; readonly operationId: string }):
    Promise<(ProjectGitDependencyRepair & { readonly workItemId: string }) | undefined> {
    identifier(input.projectId); identifier(input.operationId);
    const directory = join(this.#projectState(input.projectId), "dependency-repairs");
    const completed = await readJsonIfPresent(join(directory, `${safeKey(input.operationId)}.completed.json`));
    if (completed === undefined) return undefined;
    const intent = object(await readJsonIfPresent(join(directory, `${safeKey(input.operationId)}.json`)));
    const selection = object(intent["selection"]), result = object(completed);
    if (intent["schemaVersion"] !== "orchestra.git-dependency-repair.v1" || selection["projectId"] !== input.projectId ||
        selection["operationId"] !== input.operationId || typeof selection["workItemId"] !== "string" ||
        !["repaired", "alreadyIntegrated"].includes(result["status"] as string) || intent["outcome"] !== result["status"] ||
        typeof result["previousCommit"] !== "string" || !SHA.test(result["previousCommit"]) ||
        typeof result["commitSha"] !== "string" || !SHA.test(result["commitSha"]) ||
        result["previousCommit"] !== intent["previousCommit"] || result["commitSha"] !== intent["commitSha"] ||
        Object.keys(result).length !== 3) fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
    const selectedAttempt = selection as unknown as AllocateProjectGitWorkspace;
    validateAttemptInput(selectedAttempt);
    const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, selectedAttempt.attemptId));
    if (!attempt) fail("PROJECT_GIT_ATTEMPT_MISSING");
    requireAttempt(attempt, selectedAttempt);
    if (this.#ownedLocation(intent["workspace"]) !== attempt.workspace ||
        this.#ownedLocation(intent["gitDirectory"]) !== attempt.gitDirectory ||
        this.#ownedLocation(intent["commonDirectory"]) !== attempt.gitCommonDirectory ||
        typeof intent["branch"] !== "string" || !isLocalGitBranchName(intent["branch"])) {
      fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
    }
    const binding = await this.#requireBinding(input.projectId), git = parseTaskGitContract(selection["git"]);
    requireRepository(binding, git);
    await this.#requireCommit(binding.repositoryPath, result["commitSha"]);
    if (!await this.#ancestor(binding.repositoryPath, result["previousCommit"], result["commitSha"]) ||
        result["status"] === "alreadyIntegrated" && result["previousCommit"] !== result["commitSha"]) {
      fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
    }
    for (const selected of git.sourceCandidates ?? []) {
      const candidate = await this.#requireCandidate(binding, selected.candidateId);
      if (candidate.commitSha !== selected.commitSha || !await this.#ancestor(binding.repositoryPath, selected.commitSha, result["commitSha"])) {
        fail("PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT");
      }
    }
    return { status: result["status"] as "repaired" | "alreadyIntegrated", previousCommit: result["previousCommit"],
      commitSha: result["commitSha"], workItemId: selection["workItemId"] };
  }

  /** Pin the declared commit (legacy: observed HEAD), then verify its changes, custody and admitted sources. */
  seal(input: Parameters<ProjectGitWorkspacePort["seal"]>[0]): Promise<ProjectGitCommitCandidate> {
    validateAttemptInput(input);
    return this.#exclusive(`task:${input.projectId}:${input.workItemId}`, async () => {
      const binding = await this.#requireBinding(input.projectId);
      const attempt = await this.#readAttempt(this.#attemptFile(input.projectId, input.attemptId));
      if (attempt === undefined) fail("PROJECT_GIT_ATTEMPT_MISSING");
      requireAttempt(attempt, input);
      const active = await this.#activeAttempt(input.projectId, input.workItemId);
      if (active?.attemptId !== input.attemptId || active.fence !== input.fence) {
        fail("PROJECT_GIT_WORKSPACE_WRITER_CHANGED");
      }
      if (await canonicalDirectory(absolute(input.workspace)) !== attempt.workspace) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
      await this.#verifyAttemptDirectory(binding, attempt);
      if (input.allowedOutputRoot !== undefined) await verifyOutputMount(attempt.workspace, input.allowedOutputRoot);
      const publishes = taskGitHasTarget(attempt.git);
      const baseCommit = await this.#submissionBase(binding, attempt);
      // ADR-424: admission records the Task's source before settlement merges it.
      // Requiring target containment here would prevent the submission that starts
      // that merge. Target ancestry remains a separate merge-before-close fact.
      const sourceRoot = attempt.workspace;
      const source = await resolveSourceGit(sourceRoot, true);
      const delivery = input.repositoryChanges === undefined ? undefined : parseTaskRepositoryChanges(input.repositoryChanges);
      // Only the owner's explicitly declared files are checked. Other dirty files
      // remain untouched and do not gate submission; report-only has no declaration.
      // ADR-336: a declared path the rules refuse goes back to its owner, named.
      const declaredPaths = delivery?.paths ?? [];
      // Other feature writers may already have commits on this branch. Validate
      // each owner's report separately before inspecting the combined Git tree.
      const owned = attempt.git.ownedPaths;
      if (isFeatureCheckout(attempt.git.sharedCheckout) && owned) {
        requireNoRepairs(declaredPaths.filter(path => !ownsRepositoryPath(owned, path))
          .map(path => ({ path, rule: "unowned" as const })));
      }
      const selectedCommit = delivery?.commitSha ?? source.commit;
      if (delivery?.mode === "commit") requireNoRepairs(declaredPaths.flatMap(changedPathRepair));
      if (delivery?.mode === "commit" && delivery.commitSha === undefined) await this.#requireCommittedPaths(sourceRoot, declaredPaths);
      const branch = source.branch;
      if (branch === undefined) fail("PROJECT_GIT_ATTEMPT_BRANCH_REQUIRED");
      if (source.commonDirectory !== attempt.gitCommonDirectory) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      const scratch = await this.#scratch(input.projectId);
      try {
        await this.#initialize(scratch, source.commit.length, true);
        // Git objects are immutable: a private hard-linked view keeps source configuration,
        // hooks and index out of inspection without copying every history byte per report.
        await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
        await pairedGitReads(async () => {
          if (delivery?.commitSha === undefined) return this.#requireCommit(scratch, selectedCommit);
          const selected = await this.#command(scratch, ["rev-parse", "--verify", selectedCommit + "^{commit}"]);
          if (selected.code !== 0 || utf8(selected.stdout).trim() !== selectedCommit) fail("PROJECT_GIT_COMMIT_INVALID");
          // Equality proves membership only after validating the exact object and branch.
          if (selectedCommit !== source.commit && !await this.#ancestor(scratch, selectedCommit, source.commit)) {
            fail("PROJECT_GIT_SUBMISSION_COMMIT_NOT_IN_BRANCH");
          }
        }, () => this.#requireCommit(scratch, baseCommit));
        const rewrittenWork = !publishes && attempt.git.operation === "work" && attempt.git.historyPolicy === "rewrite";
        if (!rewrittenWork && !await this.#ancestor(scratch, baseCommit, selectedCommit)) fail("PROJECT_GIT_BASE_NOT_ANCESTOR");
        const { changedPaths, repairs: linkRepairs } = await this.#changeSummary(scratch, baseCommit, selectedCommit);
        if (delivery?.mode === "commit" && declaredPaths.some(path => !changedPaths.includes(path))) {
          fail("PROJECT_GIT_REPORTED_CHANGE_MISSING");
        }
        // Verification, push, or an already-applied merge can finish without a
        // new tree. Capture the observed commit; Task evidence proves the outcome.
        // ADR-336: the same rules apply, but a rule the Task's own changes break
        // goes back to the owning subagent with every such file named.
        const repairs: ProjectGitChangeRepair[] = [];
        for (const path of changedPaths) {
          const pathRepairs = changedPathRepair(path);
          repairs.push(...pathRepairs);
          if (pathRepairs.length === 0 && input.allowedOutputRoot !== undefined && path.split("/")[0]!.toLowerCase() === "output") {
            repairs.push({ path, rule: "outputFolder" });
          }
        }
        repairs.push(...linkRepairs);
        requireNoRepairs(repairs);
        await this.#verifyChanges(scratch, baseCommit, selectedCommit, changedPaths, repairs, input.reviewedAssets);
        requireNoRepairs(repairs);
        // A submitted result must contain every named source, so a merge really happened.
        for (const selected of attempt.git.sourceCandidates ?? []) {
          const candidate = await this.#requireCandidate(binding, selected.candidateId);
          if (candidate.commitSha !== selected.commitSha || !await this.#ancestor(scratch, selected.commitSha, selectedCommit)) {
            fail("PROJECT_GIT_SOURCE_NOT_INTEGRATED");
          }
        }
        if (publishes) {
          await this.#requireUpstreamSelection(binding, attempt.git);
          if (attempt.git.upstreamSource !== undefined && !await this.#ancestor(scratch, attempt.git.upstreamSource.commitSha, selectedCommit)) {
            fail("PROJECT_GIT_UPSTREAM_NOT_INTEGRATED");
          }
        }
        // ADR-182: the selected commit is the submission. Working files and the
        // index may contain unrelated edits or inputs and are never captured.
        // Recheck custody/HEAD before transferring this immutable commit graph.
        await this.#verifyAttemptDirectory(binding, attempt);
        if (input.allowedOutputRoot !== undefined) await verifyOutputMount(attempt.workspace, input.allowedOutputRoot);
        const finalRoot = attempt.workspace;
        const finalSource = await resolveSourceGit(finalRoot, true);
        if (delivery?.mode === "commit" && delivery.commitSha === undefined) await this.#requireCommittedPaths(finalRoot, declaredPaths);
        if (finalRoot !== sourceRoot || finalSource.commonDirectory !== source.commonDirectory || finalSource.branch !== branch ||
            finalSource.commit !== source.commit && (delivery?.commitSha === undefined ||
              !await this.#ancestor(finalSource.commonDirectory, selectedCommit, finalSource.commit))) {
          fail("PROJECT_GIT_ATTEMPT_CHANGED_DURING_CAPTURE");
        }
        const treeSha = await this.#text(scratch, ["rev-parse", `${selectedCommit}^{tree}`]);
        const candidateId = `git-candidate:${safeKey(`${input.projectId}\0${input.attemptId}\0${input.fence}\0${selectedCommit}`)}`;
        const existing = await this.readCandidate(input.projectId, candidateId);
        if (existing !== undefined) {
          if (existing.branch !== branch) fail("PROJECT_GIT_CANDIDATE_BRANCH_CONFLICT");
          return existing;
        }
        // Shared checkouts normally already store this exact object in the bound repository.
        // Repacking its entire reachable history would add no custody and can exceed a tool deadline.
        const retained = await this.#command(binding.repositoryPath, ["cat-file", "-e", `${selectedCommit}^{commit}`]);
        if (retained.code !== 0) await this.#transfer(scratch, binding.repositoryPath, [selectedCommit], true);
        const candidate: ProjectGitCommitCandidate = {
          candidateId, projectId: input.projectId, repositoryId: binding.repositoryId,
          repositoryGeneration: binding.repositoryGeneration, workItemId: input.workItemId,
          agentId: input.agentId, attemptId: input.attemptId, fence: input.fence,
          baseCommit, commitSha: selectedCommit, treeSha, branch,
          ...(baseCommit !== attempt.git.baseCommit && attempt.git.sharedCheckout === undefined ? { sharedCheckoutBase: true as const } : {}),
          changedPaths, git: attempt.git, sealedAt: timestamp(this.#options.now()),
        };
        // A process can die after the immutable ref is written but before its
        // metadata receipt. Replaying the same exact attempt can finish that
        // write; it must never replace a different object at this candidate ref.
        const ref = candidateRef(candidateId);
        const written = await this.#command(binding.repositoryPath, ["update-ref", ref, selectedCommit, zeroSha(selectedCommit)]);
        if (written.code !== 0 && await this.#text(binding.repositoryPath, ["rev-parse", "--verify", ref]) !== selectedCommit) {
          fail("PROJECT_GIT_CANDIDATE_DRIFT");
        }
        const destination = this.#candidateFile(input.projectId, candidateId);
        await ensureDirectory(this.#projectState(input.projectId), dirname(destination));
        await this.#immutableJson(destination, candidate);
        return candidate;
      } finally { await this.#removeScratch(scratch); }
    });
  }

  /** Only the corpus reader sees the internal repository path. */
  async findingsRepository(projectId: string, source: import("../../ports/index.js").FindingsSource) {
    const binding = await this.#requireBinding(projectId);
    const candidate = await this.#requireCandidate(binding, source.candidateId);
    if (candidate.workItemId !== source.workItemId || candidate.commitSha !== source.commitSha) {
      fail("PROJECT_GIT_DEPENDENCY_SOURCE_CHANGED");
    }
    return { root: binding.repositoryPath, targetRef: candidate.commitSha };
  }

  /** Require candidate metadata, immutable ref and tree hash to agree within the bound repository. */
  async readCandidate(projectId: string, candidateId: string): Promise<ProjectGitCommitCandidate | undefined> {
    identifier(projectId); identifier(candidateId);
    if (await this.#candidateDirectory(projectId) === undefined) return undefined;
    const candidate = await this.#readCandidateRecord(projectId, this.#candidateFile(projectId, candidateId));
    if (candidate === undefined) return undefined;
    if (candidate.candidateId !== candidateId) fail("PROJECT_GIT_CANDIDATE_METADATA_INVALID");
    await this.#verifyCandidates(projectId, [candidate]);
    return candidate;
  }

  /** Resolve named records directly. Scan retained metadata in bounded batches when the selection has no IDs. */
  async listCandidates(projectId: string, selection?: Parameters<ProjectGitWorkspacePort["listCandidates"]>[1]): Promise<readonly ProjectGitCommitCandidate[]> {
    identifier(projectId);
    const ids = selection?.candidateIds;
    if (ids?.length === 0) return [];
    const directory = await this.#candidateDirectory(projectId);
    if (directory === undefined) return [];
    const paths = ids === undefined
      ? (await readdir(directory)).filter(name => !CANDIDATE_PENDING_NAME.test(name)).map(name => {
          if (!CANDIDATE_RECORD_NAME.test(name)) fail("PROJECT_GIT_CANDIDATE_METADATA_INVALID");
          return join(directory, name);
        })
      : [...new Set(ids)].map(id => {
          identifier(id);
          return this.#candidateFile(projectId, id);
        });
    paths.sort();
    const candidates: ProjectGitCommitCandidate[] = [];
    for (let index = 0; index < paths.length; index += CANDIDATE_READ_BATCH) {
      const records = await Promise.all(paths.slice(index, index + CANDIDATE_READ_BATCH).map(path => this.#readCandidateRecord(projectId, path)));
      for (const candidate of records) {
        if (candidate === undefined) {
          if (ids === undefined) fail("PROJECT_GIT_CANDIDATE_MISSING");
          continue;
        }
        if (selection !== undefined && (
          selection.workItemId !== undefined && candidate.workItemId !== selection.workItemId ||
          selection.attemptId !== undefined && candidate.attemptId !== selection.attemptId ||
          selection.fence !== undefined && candidate.fence !== selection.fence ||
          selection.commitSha !== undefined && candidate.commitSha !== selection.commitSha
        )) continue;
        candidates.push(candidate);
      }
    }
    if (candidates.length > 0) await this.#verifyCandidates(projectId, candidates);
    return candidates;
  }

  /** Resolve the project-private directory without creating it or following linked descendants. */
  async #candidateDirectory(projectId: string): Promise<string | undefined> {
    const directory = join(this.#projectState(projectId), "candidates");
    try {
      await canonicalWithin(this.#options.stateRoot, directory);
      await canonicalDirectory(directory);
      return directory;
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  /** Match the stored identity to its deterministic filename before accepting its metadata. */
  async #readCandidateRecord(projectId: string, path: string): Promise<ProjectGitCommitCandidate | undefined> {
    const value = await readJsonIfPresent(path);
    if (value === undefined) return undefined;
    const candidate = validateCandidate(value);
    if (candidate.projectId !== projectId || path !== this.#candidateFile(projectId, candidate.candidateId)) {
      fail("PROJECT_GIT_CANDIDATE_METADATA_INVALID");
    }
    return candidate;
  }

  /** Check only selected refs and trees. Batch Git invocations without changing per-candidate custody. */
  async #verifyCandidates(projectId: string, candidates: readonly ProjectGitCommitCandidate[]): Promise<void> {
    const binding = await this.#requireBinding(projectId);
    for (let index = 0; index < candidates.length; index += CANDIDATE_VERIFY_BATCH) {
      const batch = candidates.slice(index, index + CANDIDATE_VERIFY_BATCH);
      const names = batch.flatMap(candidate => {
        requireRepository(binding, candidate);
        return [candidateRef(candidate.candidateId), `${candidate.commitSha}^{tree}`];
      });
      const lines = (await this.#text(binding.repositoryPath, ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
        Buffer.from(`${names.join("\n")}\n`))).split(/\r?\n/u);
      if (lines.length !== names.length || batch.some((candidate, offset) =>
        lines[offset * 2] !== `${candidate.commitSha} commit` ||
        lines[offset * 2 + 1] !== `${candidate.treeSha} tree`)) fail("PROJECT_GIT_CANDIDATE_DRIFT");
    }
  }

  /** Identify a submitted tip by ancestry, never by timestamps, Task order, or the live checkout HEAD. */
  async combinedCandidateTip(projectId: string, submissions: readonly { workItemId: string; candidateId: string }[]): Promise<string | undefined> {
    if (submissions.length < 2) return undefined;
    const binding = await this.#requireBinding(projectId);
    const owners = new Map(submissions.map(item => [item.candidateId, item.workItemId]));
    const candidates = await this.listCandidates(projectId, { candidateIds: [...owners.keys()] });
    if (candidates.length !== submissions.length || candidates.some(item => owners.get(item.candidateId) !== item.workItemId)) {
      fail("PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH");
    }
    const first = candidates[0]!;
    // A requested shared checkout can fall back to a retained branch. Keep
    // those results on the ordinary, individually fenced integration path.
    if (!first.git.sharedCheckout || candidates.some(item => item.git.sharedCheckout !== first.git.sharedCheckout ||
        item.branch !== first.branch || item.git.baseCommit !== first.git.baseCommit)) return undefined;
    const commits = [...new Set(candidates.map(candidate => candidate.commitSha))];
    const tip = commits.length === 1 ? commits[0] : await this.#text(binding.repositoryPath, ["merge-base", "--independent", ...commits]);
    // Multiple independent heads cannot equal one admitted SHA. A no-change
    // sibling must never suppress verification of an actual source change.
    return candidates.find(candidate => candidate.commitSha === tip && candidate.changedPaths.length > 0)?.candidateId;
  }

  /** Include every changed path relative to the actual project target. A join baseline may hide a sibling's earlier edits. */
  async prospectiveChanges(projectId: string, candidateId: string, targetRef: string, targetCommit: string) {
    const binding = await this.#requireBinding(projectId);
    const treeSha = await this.#mergeTree(binding, await this.#requireCandidate(binding, candidateId), targetRef, targetCommit);
    return { treeSha, paths: await this.#changedPaths(binding.repositoryPath, targetCommit, treeSha) };
  }

  /** Preview only the bound candidate and target in private custody. No index, checkout, hooks or target ref changes. */
  async previewCandidateMerge(projectId: string, candidateId: string, targetRef: string, targetCommit: string): Promise<string> {
    const binding = await this.#requireBinding(projectId);
    return this.#mergeTree(binding, await this.#requireCandidate(binding, candidateId), targetRef, targetCommit);
  }

  /** Use one Git strategy for both the prospective checks and publication, including structured conflict evidence. */
  async #mergeTree(binding: StoredBinding, candidate: ProjectGitCommitCandidate, targetRef: string, targetCommit: string): Promise<string> {
    if (targetRef !== binding.integrationRef || !SHA.test(targetCommit)) fail("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
    const merged = await this.#command(binding.repositoryPath, ["merge-tree", "--write-tree", "-z", "--name-only", targetCommit, candidate.commitSha]);
    if (merged.code === 1) throw new ProjectGitWorkspaceError("PROJECT_GIT_MERGE_CONFLICT", undefined, undefined,
      mergeConflictContext(merged.stdout, targetRef, targetCommit, candidate.commitSha));
    if (merged.code !== 0) fail("PROJECT_GIT_MERGE_FAILED");
    const treeSha = utf8(merged.stdout).split("\0", 1)[0]!;
    if (!SHA.test(treeSha)) fail("PROJECT_GIT_MERGE_FAILED");
    return treeSha;
  }

  /** Build a deterministic two-parent merge in private custody, return a target conflict when needed, and apply it through the bound-checkout publication fence. */
  mergeCandidate(input: ProjectGitMergeOperation, validate: () => Promise<void>): Promise<ProjectGitPublishReceipt> {
    return this.#exclusive("publish:" + input.projectId, async () => {
      identifier(input.operationId); timestamp(input.requestedAt);
      const binding = await this.#requireBinding(input.projectId);
      requireRepository(binding, input);
      const candidate = await this.#requireCandidate(binding, input.candidateId);
      if (input.commitSha !== candidate.commitSha || input.targetRef !== binding.integrationRef ||
        !SHA.test(input.expectedTargetCommit)) fail("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
      await validate();
      const observed = await this.#head(binding);
      if (await this.#ancestor(binding.repositoryPath, candidate.commitSha, observed)) {
        return publication("alreadyApplied", input, observed);
      }
      if (observed !== input.expectedTargetCommit) return conflictReceipt(input, observed);
      const directory = join(this.#projectState(input.projectId), "direct-merges");
      await ensureDirectory(this.#options.stateRoot, directory);
      const planPath = join(directory, safeKey(input.operationId) + ".json");
      const saved = await readJsonIfPresent(planPath);
      let commitSha: string;
      let treeSha: string;
      if (saved === undefined) {
        treeSha = await this.#mergeTree(binding, candidate, input.targetRef, input.expectedTargetCommit);
        const commit = await this.#command(binding.repositoryPath,
          ["commit-tree", treeSha, "-p", input.expectedTargetCommit, "-p", candidate.commitSha],
          Buffer.from("Merge submitted changes " + candidate.commitSha + "\n\nOrchestra operation: " + input.operationId + "\n"),
          MAX_METADATA_BYTES, false, undefined, input.requestedAt);
        commitSha = utf8(commit.stdout).trim();
        if (commit.code !== 0 || !SHA.test(commitSha)) fail("PROJECT_GIT_MERGE_FAILED");
        await this.#immutableJson(planPath, { input, commitSha, treeSha });
      } else {
        const plan = object(saved);
        if (JSON.stringify(plan["input"]) !== JSON.stringify(input) ||
          typeof plan["commitSha"] !== "string" || !SHA.test(plan["commitSha"]) ||
          typeof plan["treeSha"] !== "string" || !SHA.test(plan["treeSha"])) fail("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
        commitSha = plan["commitSha"]; treeSha = plan["treeSha"];
        if (await this.#text(binding.repositoryPath, ["show", "-s", "--format=%P", commitSha]) !==
          input.expectedTargetCommit + " " + candidate.commitSha ||
          await this.#text(binding.repositoryPath, ["rev-parse", commitSha + "^{tree}"]) !== treeSha) fail("PROJECT_GIT_MERGE_CONTRACT_CHANGED");
      }
      if (input.expectedTreeSha !== undefined && treeSha !== input.expectedTreeSha) fail("PROJECT_GIT_MERGE_TREE_CHANGED");
      const mergedCandidate = { ...candidate, commitSha, treeSha,
        git: { ...candidate.git, targetRef: input.targetRef, expectedTargetCommit: input.expectedTargetCommit } };
      const checkout = await this.#prepareWorkspacePublication(binding, mergedCandidate, input.operationId);
      try {
        await validate();
        await checkout.apply();
        await this.#retainRepositoryRevision(binding, commitSha);
        const after = await this.#head(binding);
        if (!await this.#ancestor(binding.repositoryPath, candidate.commitSha, after)) fail("PROJECT_GIT_MERGE_TARGET_NOT_UPDATED");
        return publication("applied", input, after);
      } finally { await checkout.close(); }
    });
  }

  /** Preview and publication share the exact same ancestry and three-way reversal logic. */
  async #undoSources(input: ProjectGitRevertOperation) {
    identifier(input.operationId); timestamp(input.requestedAt);
    const binding = await this.#requireBinding(input.projectId);
    requireRepository(binding, input);
    if (input.targetRef !== binding.integrationRef || !SHA.test(input.expectedTargetCommit) || !Array.isArray(input.candidates) ||
      input.candidates.length === 0 || input.candidates.length > MAX_UNDO_RESULTS ||
      typeof input.title !== "string" || input.title.length > 200) fail("PROJECT_GIT_UNDO_CONTRACT_CHANGED");
    const results = new Map<string, ProjectGitCommitCandidate>();
    for (const selected of input.candidates) {
      const candidate = await this.#requireCandidate(binding, selected.candidateId);
      if (candidate.commitSha !== selected.commitSha) fail("PROJECT_GIT_UNDO_CONTRACT_CHANGED");
      // Two owners can legitimately seal the same tip. Keep both scopes.
      results.set(candidate.candidateId, candidate);
    }
    return { binding, results };
  }

  /** Restore just this Task's side of a shared merge in a private temporary
   * index. Raw index records use literal paths and never change a live checkout. */
  async #featureUndoTree(binding: StoredBinding, before: string, after: string, owned: readonly string[]): Promise<string> {
    const repository = binding.repositoryPath;
    const paths = await this.#changedPaths(repository, before, after);
    const selected = new Set(paths.filter(path => ownsRepositoryPath(owned, path)));
    if (selected.size === paths.length) return this.#text(repository, ["rev-parse", before + "^{tree}"]);
    const removals = [...selected].map(path => `0 ${"0".repeat(before.length)}\t${path}\0`);
    const restores = (await this.#files(repository, before)).filter(file => selected.has(file.path))
      .map(file => `${file.mode} ${file.objectId}\t${file.path}\0`);
    const scratch = await this.#scratch(binding.projectId);
    try {
      const run = async (args: string[], input?: Buffer) => {
        const result = await this.#command(repository, args, input, MAX_METADATA_BYTES, false, join(scratch, "index"));
        if (result.code !== 0) fail("PROJECT_GIT_UNDO_FAILED");
        return result.stdout;
      };
      await run(["read-tree", after]);
      await run(["update-index", "-z", "--index-info"], Buffer.from([...removals, ...restores].join("")));
      const tree = utf8(await run(["write-tree"])).trim();
      if (!SHA.test(tree)) fail("PROJECT_GIT_UNDO_FAILED");
      return tree;
    } finally { await this.#removeScratch(scratch); }
  }

  async #undoTree(binding: StoredBinding, input: ProjectGitRevertOperation, results: ReadonlyMap<string, ProjectGitCommitCandidate>) {
    const observed = input.expectedTargetCommit;
    const applications = await this.#resultApplications(binding, observed, results);
    if (applications.length === 0) fail("PROJECT_GIT_UNDO_NOTHING_MERGED");
    let current = observed, treeSha = "";
    for (const { before, after, owned } of applications) {
      // A commit from `after` back to the tree before it: its merge base with the branch is `after`, so the
      // three-way merge takes out exactly what that merge brought in and keeps every later change.
      const beforeTree = owned ? await this.#featureUndoTree(binding, before, after, owned)
        : await this.#text(binding.repositoryPath, ["rev-parse", before + "^{tree}"]);
      const reversal = await this.#commitTree(binding, beforeTree, [after], "Reverse " + after, input.requestedAt);
      const merged = await this.#command(binding.repositoryPath, ["merge-tree", "--write-tree", current, reversal]);
      if (merged.code === 1) fail("PROJECT_GIT_UNDO_CONFLICT");
      if (merged.code !== 0) fail("PROJECT_GIT_UNDO_FAILED");
      treeSha = utf8(merged.stdout).trim().split("\n")[0]!;
      if (!SHA.test(treeSha)) fail("PROJECT_GIT_UNDO_FAILED");
      if (owned && (await this.#changedPaths(binding.repositoryPath, current, treeSha)).some(path => !ownsRepositoryPath(owned, path))) {
        fail("PROJECT_GIT_UNDO_CONFLICT");
      }
      current = await this.#commitTree(binding, treeSha, [current], "Undo step", input.requestedAt);
    }
    if (treeSha === await this.#text(binding.repositoryPath, ["rev-parse", observed + "^{tree}"])) fail("PROJECT_GIT_UNDO_NOTHING_MERGED");
    return { treeSha, revertedCommits: applications.map(({ after }) => after) };
  }

  /** Writes only unreachable Git objects. No intent, undo receipt, ref, index or working file changes. */
  async previewRevertMerges(input: ProjectGitRevertOperation) {
    const { binding, results } = await this.#undoSources(input);
    const { treeSha } = await this.#undoTree(binding, input, results);
    return this.#changedPaths(binding.repositoryPath, input.expectedTargetCommit, treeSha);
  }

  /**
   * ADR-343: reverse a request's merged results with one commit. Each result's merge is found on the branch's
   * first-parent history and reversed newest first as a three-way merge in private custody, so a conflict never
   * touches the folder; the commit then reaches the folder through the same fenced checkout update as a merge.
   */
  revertMerges(input: ProjectGitRevertOperation, validate: () => Promise<void>): Promise<ProjectGitRevertReceipt> {
    return this.#exclusive("publish:" + input.projectId, async () => {
      const { binding, results } = await this.#undoSources(input);
      await validate();
      const directory = join(this.#projectState(input.projectId), "request-undos");
      await ensureDirectory(this.#options.stateRoot, directory);
      const planPath = join(directory, safeKey(input.operationId) + ".json");
      const saved = await readJsonIfPresent(planPath);
      const observed = await this.#head(binding);
      let commitSha: string;
      let revertedCommits: readonly string[];
      if (saved === undefined) {
        if (observed !== input.expectedTargetCommit) return revertConflict(input, observed);
        const plan = await this.#undoTree(binding, input, results);
        const treeSha = plan.treeSha;
        revertedCommits = plan.revertedCommits;
        const title = input.title.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim() || "request";
        commitSha = await this.#commitTree(binding, treeSha, [observed],
          `Undo request: ${title}\n\nReverts ${revertedCommits.join(", ")}\n\nOrchestra operation: ${input.operationId}\n`, input.requestedAt);
        await this.#immutableJson(planPath, { input, commitSha, treeSha, revertedCommits });
      } else {
        const plan = object(saved);
        const reverted = plan["revertedCommits"];
        if (JSON.stringify(plan["input"]) !== JSON.stringify(input) || typeof plan["commitSha"] !== "string" || !SHA.test(plan["commitSha"]) ||
          !Array.isArray(reverted) || reverted.length === 0 || !reverted.every(value => typeof value === "string" && SHA.test(value))) {
          fail("PROJECT_GIT_UNDO_CONTRACT_CHANGED");
        }
        commitSha = plan["commitSha"]; revertedCommits = reverted as string[];
        if (await this.#text(binding.repositoryPath, ["show", "-s", "--format=%P", commitSha]) !== input.expectedTargetCommit) fail("PROJECT_GIT_UNDO_CONTRACT_CHANGED");
        if (observed !== input.expectedTargetCommit) {
          // A lost receipt: the undo already reached the branch, perhaps with later commits on top.
          if (await this.#ancestor(binding.repositoryPath, commitSha, observed)) return revertReceipt("alreadyApplied", input, commitSha, revertedCommits);
          return revertConflict(input, observed);
        }
      }
      const undo = { candidateId: input.operationId, commitSha,
        git: { expectedTargetCommit: input.expectedTargetCommit } } as unknown as ProjectGitCommitCandidate;
      const checkout = await this.#prepareWorkspacePublication(binding, undo, input.operationId);
      try {
        await validate();
        await checkout.apply();
        await this.#retainRepositoryRevision(binding, commitSha);
        if (!await this.#ancestor(binding.repositoryPath, commitSha, await this.#head(binding))) fail("PROJECT_GIT_UNDO_TARGET_NOT_UPDATED");
        return revertReceipt("applied", input, commitSha, revertedCommits);
      } finally { await checkout.close(); }
    });
  }

  /**
   * ADR-344: hold the project's check folder at a result's commit for one check run at a time. The folder is a worktree of
   * private custody, never the project folder or a Task's checkout; untracked files go before each run and ignored ones,
   * such as installed dependencies, stay. Custody's own configuration runs no filters, and hooks stay off.
   */
  withCheckFolder<T>(input: ProjectGitCheckFolderRequest, use: (root: string, inventory?: ProjectCheckInventory) => Promise<T>): Promise<T> {
    return this.#exclusive("checks:" + input.projectId, async () => {
      if (!SHA.test(input.commitSha)) fail("PROJECT_CHECKS_CONTRACT_CHANGED");
      const binding = await this.#requireBinding(input.projectId);
      requireRepository(binding, input);
      const candidate = await this.#requireCandidate(binding, input.candidateId);
      if (candidate.commitSha !== input.commitSha) fail("PROJECT_CHECKS_CONTRACT_CHANGED");
      let checkCommit = input.commitSha;
      if (input.merge !== undefined) {
        const { targetRef, targetCommit, treeSha } = input.merge;
        if (await this.#mergeTree(binding, candidate, targetRef, targetCommit) !== treeSha) fail("PROJECT_CHECKS_CONTRACT_CHANGED");
        // A detached two-parent commit exposes the combined files and history to checks. Never advance either branch.
        if (treeSha !== candidate.treeSha) {
          checkCommit = await this.#text(binding.repositoryPath, ["commit-tree", treeSha, "-p", targetCommit, "-p", candidate.commitSha],
            Buffer.from("Check submitted changes against the project branch\n"));
          if (!SHA.test(checkCommit)) fail("PROJECT_CHECKS_FOLDER_UNAVAILABLE");
        }
      }
      const folder = join(binding.workspaceRoot, ".orchestra", "checks", "repository");
      requireTaskWorkspacePath(folder);
      // A folder Git no longer knows as this worktree is rebuilt rather than trusted.
      if (await exists(folder) && !await boundGitWorktree(folder, binding.repositoryPath).then(() => true, () => false)) {
        await this.#removeAfterGitClose(folder, true);
      }
      if (!await exists(folder)) {
        await ensureDirectory(binding.workspaceRoot, dirname(folder));
        await this.#git(binding.repositoryPath, ["worktree", "prune"]);
        await this.#git(binding.repositoryPath, ["worktree", "add", "--quiet", "--detach", "--force", folder, checkCommit]);
      } else {
        await this.#git(folder, ["checkout", "--quiet", "--detach", "--force", checkCommit]);
      }
      await this.#git(folder, ["clean", "-ffdq"]);
      if (await this.#text(folder, ["rev-parse", "--verify", "HEAD^{commit}"]) !== checkCommit) fail("PROJECT_CHECKS_FOLDER_UNAVAILABLE");
      // Read the frozen combined tree only on explicit demand, inside this check-folder lease.
      return use(await canonicalDirectory(folder), {
        files: () => this.#files(binding.repositoryPath, checkCommit, this.#bounds()),
        unchanged: async () => {
          // A staged edit can cancel a working-copy edit in a plain diff. Check the
          // index, worktree, untracked sources and frozen HEAD in one observation.
          const status = utf8(await this.#git(folder, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"]));
          const rows = status.split("\0").filter(Boolean);
          return rows.includes(`# branch.oid ${checkCommit}`) && rows.every(row => row.startsWith("# "));
        },
      });
    });
  }

  /**
   * ADR-343: where each result reached the branch, newest first: a first-parent merge whose other parent is the
   * result, or a result published by fast-forward, which runs from its recorded target to its own commit.
   */
  async #resultApplications(binding: StoredBinding, head: string, results: ReadonlyMap<string, ProjectGitCommitCandidate>):
    Promise<readonly { readonly before: string; readonly after: string; readonly owned?: readonly string[] }[]> {
    const history = (await this.#text(binding.repositoryPath, ["rev-list", "--first-parent", "--parents", `--max-count=${MAX_UNDO_HISTORY}`, head]))
      .split("\n").filter(Boolean).map(line => line.split(" "));
    const firstParents = new Set(history.map(([commit]) => commit));
    const targets = new Map<string, ProjectGitCommitCandidate>();
    const selected = new Map<string, string[]>();
    for (const candidate of results.values()) {
      const { git, commitSha } = candidate;
      if (!isFeatureCheckout(git.sharedCheckout) || !git.ownedPaths?.length || git.targetRef) {
        targets.set(commitSha, candidate);
        continue;
      }
      // A covered member need not be a direct parent. Find the first merge
      // that introduced this candidate, even if many later merges contain it.
      let lo = 0, hi = history.length;
      while (lo < hi) {
        const index = Math.floor((lo + hi) / 2);
        if (await this.#ancestor(binding.repositoryPath, commitSha, history[index]![0]!)) lo = index + 1;
        else hi = index;
      }
      const [commit, first, second] = history[lo - 1] ?? [];
      if (!commit || !first || !second || await this.#ancestor(binding.repositoryPath, commitSha, first)) continue;
      selected.set(commit, [...(selected.get(commit) ?? []), ...git.ownedPaths]);
    }
    const applications: { before: string; after: string; owned?: readonly string[] }[] = [];
    for (const [commit, first, ...others] of history) {
      if (commit === undefined || first === undefined) continue;
      const owned = selected.get(commit);
      if (owned) { applications.push({ before: first, after: commit, owned }); continue; }
      if (others.some(parent => targets.has(parent))) { applications.push({ before: first, after: commit }); continue; }
      const target = targets.get(commit)?.git.expectedTargetCommit;
      if (target !== undefined && SHA.test(target) && firstParents.has(target)) applications.push({ before: target, after: commit });
    }
    return applications;
  }

  /** Write one commit object in private custody with the operation's own time, so a retry builds the same commit. */
  async #commitTree(binding: StoredBinding, tree: string, parents: readonly string[], message: string, time: string): Promise<string> {
    const result = await this.#command(binding.repositoryPath, ["commit-tree", tree, ...parents.flatMap(parent => ["-p", parent])],
      Buffer.from(message), MAX_METADATA_BYTES, false, undefined, time);
    const commit = utf8(result.stdout).trim();
    if (result.code !== 0 || !SHA.test(commit)) fail("PROJECT_GIT_UNDO_FAILED");
    return commit;
  }

  /** Serialize publication for this project before checking the exact candidate and target contract. */
  publish(input: { readonly projectId: string; readonly candidateId: string;
    readonly targetRef: string; readonly expectedTargetCommit: string }, validate?: () => Promise<void>): Promise<ProjectGitPublishReceipt> {
    return this.#exclusive(`publish:${input.projectId}`, () => this.#publish(input, validate));
  }

  /** Require selected-source ancestry and the expected target, apply the prepared checkout update and retain its commit as evidence. */
  async #publish(input: { readonly projectId: string; readonly candidateId: string;
    readonly targetRef: string; readonly expectedTargetCommit: string }, validate?: () => Promise<void>): Promise<ProjectGitPublishReceipt> {
    const binding = await this.#requireBinding(input.projectId);
    const candidate = await this.#requireCandidate(binding, input.candidateId);
    if (!taskGitHasTarget(candidate.git) || input.targetRef !== binding.integrationRef ||
      candidate.git.targetRef !== input.targetRef || candidate.git.expectedTargetCommit !== input.expectedTargetCommit ||
      !SHA.test(input.expectedTargetCommit)) fail("PROJECT_GIT_PUBLICATION_CONTRACT_MISMATCH");
    for (const selected of candidate.git.sourceCandidates ?? []) {
      const source = await this.#requireCandidate(binding, selected.candidateId);
      if (source.commitSha !== selected.commitSha || !await this.#ancestor(binding.repositoryPath, source.commitSha, candidate.commitSha)) {
        fail("PROJECT_GIT_SOURCE_NOT_INTEGRATED");
      }
    }
    await this.#requireUpstreamSelection(binding, candidate.git);
    if (candidate.git.upstreamSource !== undefined && !await this.#ancestor(binding.repositoryPath, candidate.git.upstreamSource.commitSha, candidate.commitSha)) fail("PROJECT_GIT_UPSTREAM_NOT_INTEGRATED");
    if (!await this.#ancestor(binding.repositoryPath, input.expectedTargetCommit, candidate.commitSha)) {
      fail("PROJECT_GIT_BASE_NOT_ANCESTOR");
    }
    const observed = await this.#head(binding);
    if (observed !== candidate.commitSha && observed !== input.expectedTargetCommit) return conflictReceipt(input, observed);
    const checkout = await this.#prepareWorkspacePublication(binding, candidate);
    try {
      await validate?.();
      await checkout.apply();
      // ADR-184: publication is the bound repository update. Private Git is
      // immutable evidence custody and cannot advance a second project head.
      await this.#retainRepositoryRevision(binding, candidate.commitSha);
      return publication(observed === candidate.commitSha ? "alreadyApplied" : "applied", input, candidate.commitSha);
    } finally { await checkout.close(); }
  }

  /** Prepare a receipt-bound checkout update using owned Git locks and a private index; partial application requires exact-tree reconciliation rather than blind replay. */
  async #prepareWorkspacePublication(binding: StoredBinding, candidate: ProjectGitCommitCandidate, receiptId = candidate.candidateId): Promise<{
    apply(): Promise<void>; close(): Promise<void>;
  }> {
    const root = await this.#repositoryRoot(binding);
    return this.#prepareCheckoutUpdate(binding, { root, targetRef: binding.integrationRef,
      expected: candidate.git.expectedTargetCommit!, commitSha: candidate.commitSha,
      identity: { candidateId: candidate.candidateId }, receiptId });
  }

  /** Share the hardened index/ref transaction without treating a Task fast-forward as project publication. */
  async #prepareCheckoutUpdate(binding: StoredBinding, update: {
    readonly root: string; readonly targetRef: string; readonly expected: string; readonly commitSha: string;
    readonly identity: { readonly candidateId: string } | { readonly repairId: string }; readonly receiptId: string;
  }): Promise<{ apply(): Promise<void>; close(): Promise<void> }> {
    const { root, expected, commitSha, targetRef, receiptId } = update;
    const source = await resolveSourceGit(root).catch(() => { fail("PROJECT_GIT_WORKSPACE_SETUP_REQUIRED"); });
    const branch = targetRef.slice(11);
    if (source.branch !== branch) fail("PROJECT_GIT_WORKSPACE_BRANCH_CHANGED");
    if (source.commit !== expected && source.commit !== commitSha) fail("PROJECT_GIT_WORKSPACE_COMMIT_CHANGED");
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge"]) {
      if (await exists(join(source.gitDirectory, marker))) fail("PROJECT_GIT_WORKSPACE_OPERATION_IN_PROGRESS");
    }
    const receiptDirectory = join(this.#projectState(binding.projectId), "workspace-publications");
    await ensureDirectory(this.#options.stateRoot, receiptDirectory);
    const receiptPath = join(receiptDirectory, `${safeKey(receiptId)}.json`);
    const saved = await readJsonIfPresent(receiptPath);
    const coordinate = { projectId: binding.projectId, ...update.identity, root,
      gitDirectory: source.gitDirectory, commonDirectory: source.commonDirectory, branch,
      previousCommit: expected, commitSha };
    let token: string;
    const textConfiguration = await this.#workspaceTextConfiguration(binding.repositoryPath, root, source.gitDirectory);
    if (saved === undefined) {
      // ADR-336: a refused update leaves no receipt. A folder already at the candidate keeps the clean-tree rule below.
      const accepted = source.commit === expected
        ? await this.#folderAcceptsCheckout(binding, root, source, expected, commitSha, textConfiguration)
        : (await this.inspectWorkspace(root, false)).git === "clean";
      if (!accepted) fail("PROJECT_GIT_WORKSPACE_DIRTY");
      token = this.#options.createId();
      await this.#immutableJson(receiptPath, { ...coordinate, token, textConfiguration });
    } else {
      const prior = object(saved); token = prior["token"] as string; identifier(token);
      const { token: _token, textConfiguration: savedTextConfiguration, ...originalCoordinate } = prior;
      // The immutable receipt still proves the original operation. Resolve only its
      // three custody locations; commits, tokens and authored input stay byte-for-byte.
      const savedCoordinate = { ...originalCoordinate,
        root: this.#ownedLocation(originalCoordinate["root"]),
        gitDirectory: this.#ownedLocation(originalCoordinate["gitDirectory"]),
        commonDirectory: this.#ownedLocation(originalCoordinate["commonDirectory"]) };
      if (JSON.stringify(savedCoordinate) !== JSON.stringify(coordinate)) fail("PROJECT_GIT_WORKSPACE_RECEIPT_CONFLICT");
      // Legacy receipts predate text settings. Their exact candidate, source
      // coordinate and clean/complete-tree checks still fence reconciliation.
      if (savedTextConfiguration !== undefined && JSON.stringify(savedTextConfiguration) !== JSON.stringify(textConfiguration)) {
        fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_CHANGED");
      }
    }
    const scratch = await this.#scratch(binding.projectId);
    const locks: { path: string; marker: Buffer; final: Buffer; consumed: boolean }[] = [];
    let mayHaveAppliedFiles = false;

    // Remove only lock bytes owned by this receipt; never delete an unrelated writer’s lock.
    const close = async () => {
      // A private-index child can still update the source folder after the stop
      // deadline. Keep this transaction's source locks together with its scratch.
      if (this.#hasActiveGitProcess(scratch)) return;
      for (const lock of [...locks].reverse()) {
        if (lock.consumed) continue;
        const current = await boundedRead(lock.path, MAX_METADATA_BYTES).catch(() => undefined);
        if (current !== undefined && (current.equals(lock.marker) || lock.final.equals(current))) await rm(lock.path);
      }
      await this.#removeScratch(scratch);
    };
    try {
      await this.#initialize(scratch, commitSha.length, true);
      await this.#configureWorkspaceText(scratch, textConfiguration);
      // The transaction changes its private index and the checkout, never immutable object bytes.
      // Borrow retained history instead of buffering its complete graph for this local inspection.
      await copyObjects(binding.repositoryPath, scratch, false, this.#bounds(), true);
      await this.#git(scratch, ["update-ref", "refs/heads/workspace", commitSha]);
      await this.#git(scratch, ["symbolic-ref", "HEAD", "refs/heads/workspace"]);
      await writeFile(join(scratch, "info", "exclude"), await workspaceExclusions(source.commonDirectory));
      await this.#git(scratch, ["read-tree", commitSha]);
      const finalIndex = await boundedRead(join(scratch, "index"), MAX_METADATA_BYTES);
      const headBytes = Buffer.from(`ref: ${targetRef}\n`), finalRef = Buffer.from(`${commitSha}\n`);
      const refPath = join(source.commonDirectory, ...targetRef.split("/"));
      await ensureDirectory(source.commonDirectory, dirname(refPath));
      for (const [path, final] of [[join(source.gitDirectory, "HEAD.lock"), headBytes],
        [join(source.gitDirectory, "index.lock"), finalIndex], [`${refPath}.lock`, finalRef]] as const) {
        const marker = Buffer.from(`orchestra-workspace-publication:${token}\n`);
        if (await exists(path)) {
          const bytes = await boundedRead(path, MAX_METADATA_BYTES);
          if (saved === undefined || (!bytes.equals(marker) && !bytes.equals(final))) fail("PROJECT_GIT_WORKSPACE_BUSY");
        } else await durableWrite(path, marker, true);
        locks.push({ path, marker, final, consumed: false });
      }
      const current = await resolveSourceGit(root);
      if (current.branch !== branch || current.gitDirectory !== source.gitDirectory || current.commonDirectory !== source.commonDirectory ||
        (current.commit !== expected && current.commit !== commitSha)) fail("PROJECT_GIT_WORKSPACE_COMMIT_CHANGED");
      // Only a complete exact target tree allows recovery after checkout but
      // before index/ref publication. A partly applied checkout fails the
      // two-way preflight below, so it still requires a Lead decision.
      const targetStatus = await this.#git(scratch, ["--work-tree", root, "status", "--porcelain=v2", "--untracked-files=no"]);
      // Files the update deletes read as untracked against the target index, so status alone would call a folder
      // that still holds them complete and leave them behind (ADR-343).
      const alreadyTarget = targetStatus.length === 0 && !await this.#deletedPathsRemain(scratch, root, expected, commitSha);
      // Perform the read-only checkout preflight before advancing custody's
      // ref. In particular, a clean CRLF checkout needs the same text rules
      // here as inspection and the eventual two-tree checkout.
      if (!alreadyTarget && (current.commit !== expected || !await this.#checkoutAllowed(scratch, root, source.gitDirectory, expected, commitSha))) {
        fail(saved === undefined ? "PROJECT_GIT_WORKSPACE_DIRTY" : "PROJECT_GIT_WORKSPACE_RECONCILIATION_REQUIRED");
      }
      // Only new result objects need retention in the root repository; its existing history stays in place.
      await this.#transfer(binding.repositoryPath, source.commonDirectory, [expected, commitSha], true);
      return {
        // Files can change before index/ref publication completes. Failure after checkout records a reconciliation requirement.
        apply: async () => {
          try {
            const observedText = await this.#workspaceTextConfiguration(scratch, root, source.gitDirectory);
            if (JSON.stringify(observedText) !== JSON.stringify(textConfiguration)) fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_CHANGED");
            if (!alreadyTarget) {
              mayHaveAppliedFiles = true;
              await this.#git(scratch, ["--work-tree", root, "read-tree", "-m", "-u", expected, commitSha]);
            }
            for (const [index, destination] of [[1, join(source.gitDirectory, "index")], [2, refPath]] as const) {
              const lock = locks[index]!;
              await durableWrite(lock.path, lock.final, false);
              await rename(lock.path, destination); lock.consumed = true;
            }
            await excludePrivateWorkspace(source.commonDirectory);
          } catch (error) {
            if (error instanceof ProjectGitWorkspaceError && (error.reasonCode === "PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_CHANGED" ||
              error.terminationConfirmed === false)) throw error;
            fail(mayHaveAppliedFiles ? "PROJECT_GIT_WORKSPACE_RECONCILIATION_REQUIRED" : "PROJECT_GIT_WORKSPACE_UPDATE_FAILED");
          }
        }, close,
      };
    } catch (error) { await close(); throw error; }
  }

  /** Whether a file the update from `expected` to `candidate` deletes is still in the folder. */
  async #deletedPathsRemain(scratch: string, root: string, expected: string, candidate: string): Promise<boolean> {
    if (expected === candidate) return false;
    const deleted = utf8(await this.#git(scratch, ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", expected, candidate]))
      .split("\0").filter(Boolean);
    for (const path of deleted) {
      if (await lstat(join(root, ...path.split("/"))).then(() => true, () => false)) return true;
    }
    return false;
  }

  /** The pre-receipt form of #checkoutAllowed, in a private repository of its own. */
  async #folderAcceptsCheckout(binding: StoredBinding, root: string, source: { readonly gitDirectory: string; readonly commonDirectory: string },
    expected: string, candidate: string, textConfiguration: GitTextConfiguration): Promise<boolean> {
    const scratch = await this.#scratch(binding.projectId);
    try {
      await this.#initialize(scratch, candidate.length, true);
      await this.#configureWorkspaceText(scratch, textConfiguration);
      await copyObjects(binding.repositoryPath, scratch, false, this.#bounds(), true);
      await writeFile(join(scratch, "info", "exclude"), await workspaceExclusions(source.commonDirectory));
      return await this.#checkoutAllowed(scratch, root, source.gitDirectory, expected, candidate);
    } finally { await this.#removeScratch(scratch); }
  }

  /**
   * ADR-336: whether the folder takes the update from `expected` to `candidate` as Git's two-way
   * merge decides it. Edits and untracked files on paths the update leaves alone stay as the
   * human left them; an edit or untracked file on a path it changes refuses, and so do changes
   * staged in the folder's own index, since publication replaces that index. Runs in a private
   * repository holding both commits under service-owned config, and leaves its index at
   * `expected`, refreshed against the folder, for the checkout.
   */
  async #checkoutAllowed(scratch: string, root: string, gitDirectory: string, expected: string, candidate: string): Promise<boolean> {
    const sourceIndex = join(scratch, "source-index");
    const folderIndex = join(gitDirectory, "index");
    // A folder index that cannot be read or compared right now is not a dirty folder: it is reported as busy, so the
    // update can be tried again. A missing index stages nothing, and one beyond the bound the merge reads its own
    // index within is too large. A linked index is still refused.
    const index = await boundedRead(folderIndex, MAX_METADATA_BYTES).catch((error: unknown): Buffer | undefined | null => {
      if (missing(error)) return undefined;
      if (!(error instanceof ProjectGitWorkspaceError)) fail("PROJECT_GIT_WORKSPACE_BUSY");
      if (error.reasonCode === "PROJECT_GIT_FILE_LINK_FORBIDDEN") return null;
      fail("PROJECT_GIT_TREE_LIMIT");
    });
    if (index === null) return false;
    if (index !== undefined) {
      await writeFile(sourceIndex, index);
      // Comparing index entries with the commit's tree reads no file contents; it exits 1 for staged changes.
      const staged = await this.#command(scratch, ["diff-index", "--cached", "--quiet", expected, "--"], undefined, MAX_METADATA_BYTES, false, sourceIndex);
      if (staged.code === 1) return false;
      if (staged.code !== 0) fail("PROJECT_GIT_WORKSPACE_BUSY");
    }
    await this.#git(scratch, ["read-tree", expected]);
    // -q continues past edited files, which stay unrefreshed so the merge treats them as edited.
    const refreshed = await this.#command(scratch, ["--work-tree", root, "update-index", "-q", "--refresh"]);
    if (refreshed.code !== 0) return false;
    // Git checks only paths this update would overwrite, including untracked
    // collisions. Unrelated files and nested worktrees do not block delivery.
    const preflight = await this.#command(scratch, ["--work-tree", root, "read-tree", "-n", "-m", "-u", expected, candidate]);
    return preflight.code === 0;
  }

  /** List one directory of an admitted immutable commit, validating each exposed product path. */
  async readTree(projectId: string, commit?: string, prefix = "", source?: ProjectGitUpstreamSource): Promise<ProjectGitTree> {
    const binding = await this.#requireBinding(projectId);
    const selected = await this.#readableCommit(binding, commit, source);
    if (prefix !== "") safeProductPath(prefix, "directory");
    const tree = prefix === "" ? selected : `${selected}:${prefix}`;
    const bytes = await this.#git(binding.repositoryPath, ["ls-tree", "-l", "-z", tree]);
    const entries: ProjectGitTreeEntry[] = parseTree(bytes, true, this.#bounds()).map((file) => ({
      path: prefix === "" ? file.path : `${prefix}/${file.path}`,
      kind: file.mode === "040000" ? "directory" : "file", objectId: file.objectId,
      sizeBytes: file.sizeBytes,
    }));
    for (const entry of entries) safeProductPath(entry.path, entry.kind);
    return { commitSha: selected, entries };
  }

  /** Capture the current filtered folder and return one level, rejecting a caller’s stale folder revision. */
  async readFolderTree(projectId: string, revision?: string, prefix = ""): Promise<ProjectGitTree> {
    const binding = await this.#requireBinding(projectId);
    if (prefix !== "") safeProductPath(prefix, "directory");
    const folder = await this.#captureFolder(binding, "paths");
    if (revision !== undefined && revision !== folder.revision) fail("PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE");
    if (prefix !== "" && !folder.entries.some((entry) => entry.path === prefix && entry.kind === "directory")) fail("PROJECT_GIT_WORKSPACE_DIRECTORY_UNAVAILABLE");
    const boundary = prefix === "" ? "" : `${prefix}/`;
    return { commitSha: folder.revision, entries: folder.entries.filter((entry) => entry.path.startsWith(boundary) &&
      !entry.path.slice(boundary.length).includes("/") && entry.path !== prefix) };
  }

  /** Read one file from a fresh folder capture only when its revision still matches the requested snapshot. */
  async readFolderFile(projectId: string, revision: string, path: string): Promise<Uint8Array> {
    const binding = await this.#requireBinding(projectId); safeProductPath(path);
    const folder = await this.#captureFolder(binding);
    if (revision !== folder.revision) fail("PROJECT_GIT_WORKSPACE_REVISION_UNAVAILABLE");
    const bytes = folder.files.get(path);
    const withheld = folder.withheld.get(path);
    if (withheld !== undefined) fail(withheld === "large" ? "PROJECT_GIT_FILE_LIMIT" : "PROJECT_GIT_FILE_HIDDEN");
    if (bytes === undefined) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    return bytes;
  }

  /** ADR-387: one current file under the folder view's rules, read on its own rather than from a whole-folder capture. */
  async readCurrentFolderFile(projectId: string, path: string): Promise<Uint8Array> {
    const binding = await this.#requireBinding(projectId);
    const root = await this.#repositoryRoot(binding);
    let target: string;
    try { target = await this.#viewedFolderFile(root, path, false); }
    catch (error) {
      // A file the view does not show reads as absent, as it does in the tree.
      if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_FILE_REFUSED") fail("PROJECT_GIT_FILE_UNAVAILABLE");
      throw error;
    }
    const bytes = await currentFolderBytes(target, this.#bounds().fileBytes);
    if (bytes === undefined) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    if (PRIVATE_CONTENT.test(bytes.toString("utf8"))) fail("PROJECT_GIT_FILE_HIDDEN");
    return bytes;
  }

  /**
   * ADR-387: the human's save of one current file. The fence is that file's own bytes, so agents may change other files
   * meanwhile; a retry whose text is already in place succeeds again. Saves in one project run one at a time.
   */
  async writeFolderFile(projectId: string, input: ProjectFolderFileWrite): Promise<ProjectFolderFileReceipt> {
    const binding = await this.#requireBinding(projectId);
    const content = Buffer.from(input.content);
    if (content.length > Math.min(PROJECT_FOLDER_FILE_WRITE_BYTES, this.#bounds().fileBytes)) fail("PROJECT_GIT_FILE_LIMIT");
    if (input.expectedSha256 !== null && !/^[a-f0-9]{64}$/u.test(input.expectedSha256)) fail("PROJECT_GIT_FILE_CHANGED");
    // Agents read project files, so text that looks like a credential stays out of them, as the folder view withholds it.
    if (PRIVATE_CONTENT.test(content.toString("utf8"))) fail("PROJECT_GIT_FILE_CREDENTIAL");
    return this.#exclusive(`folder-file:${projectId}`, async () => {
      const root = await this.#repositoryRoot(binding);
      const target = await this.#viewedFolderFile(root, input.path, true);
      const sha256 = digest(content);
      const current = await currentFolderBytes(target, this.#bounds().fileBytes);
      const currentSha256 = current === undefined ? null : digest(current);
      if (currentSha256 === sha256) return { path: input.path, sha256 };
      if (currentSha256 !== input.expectedSha256) fail("PROJECT_GIT_FILE_CHANGED");
      if (currentSha256 === null) await createFolderFile(root, input.path, content);
      else await replaceFolderFile(target, content, currentSha256, this.#bounds().fileBytes, this.#options.createId());
      return { path: input.path, sha256 };
    });
  }

  /** ADR-387: the human's deletion of one current file under the same rules and fence; a file already gone succeeds again. */
  async deleteFolderFile(projectId: string, input: { readonly path: string; readonly expectedSha256: string }): Promise<{ readonly path: string }> {
    const binding = await this.#requireBinding(projectId);
    if (!/^[a-f0-9]{64}$/u.test(input.expectedSha256)) fail("PROJECT_GIT_FILE_CHANGED");
    return this.#exclusive(`folder-file:${projectId}`, async () => {
      const root = await this.#repositoryRoot(binding);
      let target: string;
      try { target = await this.#viewedFolderFile(root, input.path, false); }
      catch (error) {
        if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_FILE_UNAVAILABLE") return { path: input.path };
        throw error;
      }
      const current = await currentFolderBytes(target, this.#bounds().fileBytes);
      if (current === undefined) return { path: input.path };
      if (digest(current) !== input.expectedSha256) fail("PROJECT_GIT_FILE_CHANGED");
      await rm(target).catch((error: unknown) => { if (!missing(error)) throw folderWriteError(error); });
      return { path: input.path };
    });
  }

  /**
   * ADR-387: where a file the folder view shows, or would show once created, lives: the product path rules, the view's
   * name rules part by part, no folder reached through a link, and Git's ignore rules as the view applies them (a
   * tracked file is never ignored). A missing folder refuses unless the file is being created.
   */
  async #viewedFolderFile(root: string, path: string, creating: boolean): Promise<string> {
    safeProductPath(path);
    const pieces = path.split("/");
    let cursor = root, present = true;
    for (const [index, piece] of pieces.entries()) {
      const partial = pieces.slice(0, index + 1).join("/");
      const kind = index === pieces.length - 1 ? "file" : "directory";
      if (folderViewOmits(partial, piece) || !isProductPath(partial, kind)) fail("PROJECT_GIT_FILE_REFUSED");
      cursor = join(cursor, piece);
      if (!present || kind === "file") continue;
      const info = await lstat(cursor).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
      if (info === undefined) {
        if (!creating) fail("PROJECT_GIT_FILE_UNAVAILABLE");
        present = false;
      } else if (info.isSymbolicLink() || !info.isDirectory()) fail("PROJECT_GIT_FILE_REFUSED");
    }
    const ignored = await this.#command(root, ["check-ignore", "-q", "--", path]);
    if (ignored.code === 0) fail("PROJECT_GIT_FILE_REFUSED");
    if (ignored.code !== 1) fail("PROJECT_GIT_OPERATION_FAILED");
    return cursor;
  }

  /** Search one bounded capture of the live project folder using the shared search implementation. */
  async searchFolder(projectId: string, kind: ProjectWorkspaceSearchKind, query: string, site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse> {
    const binding = await this.#requireBinding(projectId);
    const folder = await this.#captureFolder(binding, kind === "files" ? "paths" : "contents");
    const result = searchProjectWorkspaceFiles({ revision: folder.revision, files: folder.files, kind, query, ...(site === undefined ? {} : { site }),
      ...(this.#options.limits === undefined ? {} : { limits: this.#options.limits }) });
    // A text search cannot cover a source file whose bytes were outside the preview budget.
    if (kind !== "files" && !result.truncated) {
      for (const [path, reason] of folder.withheld) {
        if (reason === "large" && isSearchableProjectTextPath(path)) return { ...result, truncated: true };
      }
    }
    return result;
  }

  /** Search the same admitted immutable revision as the Code tree, without checking it out. */
  async searchRevision(projectId: string, commit: string, kind: ProjectWorkspaceSearchKind, query: string, source?: ProjectGitUpstreamSource,
    site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse> {
    const binding = await this.#requireBinding(projectId);
    const selected = await this.#readableCommit(binding, commit, source);
    const entries = parseTree(await this.#git(binding.repositoryPath, ["ls-tree", "-r", "-l", "-z", selected]), true, this.#bounds());
    const files = new Map<string, Uint8Array>();
    const textFiles: TreeFile[] = [];
    let bytes = 0, truncated = false;
    for (const entry of entries) {
      safeProductPath(entry.path);
      if (!["100644", "100755"].includes(entry.mode)) continue;
      if (kind === "files") { files.set(entry.path, new Uint8Array()); continue; }
      if (!isSearchableProjectTextPath(entry.path)) continue;
      if (textFiles.length >= 2_000 || entry.sizeBytes > 1_048_576 || bytes + entry.sizeBytes > 16 * 1_048_576) { truncated = true; continue; }
      bytes += entry.sizeBytes;
      textFiles.push(entry);
    }
    if (textFiles.length > 0) {
      // One bounded Git process for the snapshot, rather than one process per source file.
      const batch = await this.#git(binding.repositoryPath, ["cat-file", "--batch"],
        Buffer.from(`${textFiles.map(file => file.objectId).join("\n")}\n`), bytes + textFiles.length * 128);
      let offset = 0;
      for (const file of textFiles) {
        const end = batch.indexOf(10, offset);
        if (end < 0 || batch.subarray(offset, end).toString("ascii") !== `${file.objectId} blob ${file.sizeBytes}` ||
            batch[end + 1 + file.sizeBytes] !== 10) fail("PROJECT_GIT_TREE_INVALID");
        files.set(file.path, batch.subarray(end + 1, end + 1 + file.sizeBytes));
        offset = end + file.sizeBytes + 2;
      }
      if (offset !== batch.length) fail("PROJECT_GIT_TREE_INVALID");
    }
    const result = searchProjectWorkspaceFiles({ revision: selected, files, kind, query, ...(site === undefined ? {} : { site }),
      ...(this.#options.limits === undefined ? {} : { limits: this.#options.limits }) });
    return { ...result, truncated: truncated || result.truncated };
  }

  /** Use one source and exclusion policy for folder browsing, file reads and search. */
  async #captureFolder(binding: StoredBinding, mode: "paths" | "contents" = "contents"): Promise<Awaited<ReturnType<typeof captureProjectFolder>>> {
    const root = await this.#repositoryRoot(binding);
    const exclusions = () => this.#git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
      "--exclude=/.worktrees/", "--exclude=/.coordination/", "--exclude=/.orchestra/"]);
    return readWhileFolderSettles(async () => {
      const before = await exclusions();
      const folder = await captureProjectFolder(root, new Set(utf8(before).split("\0").filter(Boolean)), this.#bounds(), mode);
      if (!before.equals(await exclusions())) fail("PROJECT_GIT_WORKSPACE_CHANGED");
      return folder;
    });
  }

  /** Read one bounded regular blob from an admitted commit; links, submodules and ambiguous paths are unavailable. */
  async readFile(projectId: string, commit: string, path: string, source?: ProjectGitUpstreamSource): Promise<Uint8Array> {
    safeProductPath(path);
    const binding = await this.#requireBinding(projectId);
    await this.#readableCommit(binding, commit, source);
    const entries = parseTree(await this.#git(binding.repositoryPath, ["ls-tree", "-l", "-z", commit, "--", path]), true, this.#bounds());
    const entry = entries[0];
    if (entries.length !== 1 || entry?.path !== path || !["100644", "100755"].includes(entry.mode)) fail("PROJECT_GIT_FILE_UNAVAILABLE");
    if (entry.sizeBytes > this.#bounds().fileBytes) fail("PROJECT_GIT_FILE_LIMIT");
    return this.#git(binding.repositoryPath, ["cat-file", "blob", entry.objectId], undefined, this.#bounds().fileBytes);
  }

  /** Return the verified file-change projection for one immutable candidate. */
  async readCandidateChanges(projectId: string, candidateId: string): Promise<ProjectGitCandidateChanges> {
    const binding = await this.#requireBinding(projectId);
    const candidate = await this.#requireCandidate(binding, candidateId);
    return this.#candidateChanges(binding, candidate);
  }

  /** Page fifty commits from an admitted revision, optionally restricted to a literal path, with one lookahead entry for continuation. */
  async readHistory(projectId: string, revision: string, path?: string, offset = 0, source?: ProjectGitUpstreamSource): Promise<import("../../ports/index.js").ProjectGitHistory> {
    if (path !== undefined) safeProductPath(path);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) fail("PROJECT_GIT_HISTORY_INVALID");
    const binding = await this.#requireBinding(projectId);
    await this.#readableCommit(binding, revision, source);
    const hashes = (await this.#text(binding.repositoryPath, ["log", "--topo-order", "--format=%H",
      `--skip=${offset}`, "--max-count=51", revision, "--", ...(path === undefined ? [] : [`:(literal)${path}`])])).split("\n").filter(Boolean);
    const entries: import("../../ports/index.js").ProjectGitHistoryEntry[] = [];
    for (const commitSha of hashes.slice(0, 50)) entries.push(await this.#historyEntry(binding, commitSha));
    return { revision, ...(path === undefined ? {} : { path }), offset, entries,
      ...(hashes.length > 50 ? { nextOffset: offset + 50 } : {}) };
  }

  /**
   * Read bounded commit metadata and its first parent. ADR-336: display text is made safe rather
   * than refusing the page: control characters become spaces, long text is shortened, and an author
   * or subject that looks like it contains a credential is replaced by a note.
   */
  async #historyEntry(binding: StoredBinding, commitSha: string): Promise<import("../../ports/index.js").ProjectGitHistoryEntry> {
    if (!SHA.test(commitSha)) fail("PROJECT_GIT_HISTORY_INVALID");
    const fields = (await this.#text(binding.repositoryPath, ["show", "--no-patch", "--format=%P%x00%an%x00%cI%x00%s", commitSha])).split("\0");
    if (fields.length !== 4) fail("PROJECT_GIT_HISTORY_INVALID");
    const parentCommit = fields[0]!.split(" ").filter(Boolean)[0];
    if (parentCommit !== undefined && !SHA.test(parentCommit)) fail("PROJECT_GIT_HISTORY_INVALID");
    const committedAt = fields[2]!;
    if (!Number.isFinite(Date.parse(committedAt))) fail("PROJECT_GIT_HISTORY_INVALID");
    const display = (value: string, maximum: number) => {
      if (PRIVATE_CONTENT.test(value)) return "(hidden: it looks like it contains a credential)";
      const plain = value.replace(/[\u0000-\u001f\u007f]/gu, " ");
      return plain.length > maximum ? `${plain.slice(0, maximum - 1)}…` : plain;
    };
    return { commitSha, ...(parentCommit === undefined ? {} : { parentCommit }), author: display(fields[1]!, 1024), committedAt,
      subject: display(fields[3]!, 4096) };
  }

  /** Require the historical commit to belong to the admitted revision and bound its first-parent/root patch with path and known-secret checks. */
  async readHistoryDiff(projectId: string, revision: string, commit: string, path?: string, source?: ProjectGitUpstreamSource): Promise<import("../../ports/index.js").ProjectGitHistoryDiff> {
    if (!SHA.test(commit)) fail("PROJECT_GIT_HISTORY_INVALID");
    if (path !== undefined) safeProductPath(path);
    const binding = await this.#requireBinding(projectId);
    await this.#readableCommit(binding, revision, source);
    if (!await this.#ancestor(binding.repositoryPath, commit, revision)) fail("PROJECT_GIT_REVISION_UNAVAILABLE");
    const entry = await this.#historyEntry(binding, commit);
    const comparison = entry.parentCommit === undefined
      ? ["diff-tree", "--root", "--no-commit-id", "-r"] : ["diff"];
    const revisions = entry.parentCommit === undefined ? [commit] : [entry.parentCommit, commit];
    const paths = path === undefined ? [] : [`:(literal)${path}`];
    // Historical objects may predate source admission. ADR-336: the same private-path
    // and secret-content fences leave files out of the patch instead of refusing it.
    const changed = utf8(await this.#git(binding.repositoryPath, [...comparison, "--name-only", "--no-renames",
      "--no-ext-diff", "--no-textconv", "-z", ...revisions, "--", ...paths])).split("\0").filter(Boolean);
    const leftOut = changed.filter((name) => !isProductPath(name, "file"));
    if (leftOut.length > 100) fail("PROJECT_GIT_DIFF_LIMIT");
    let bytes: Buffer;
    try {
      bytes = await this.#git(binding.repositoryPath, [...comparison, "--patch", "--full-index", "--unified=3",
        "--src-prefix=a/", "--dst-prefix=b/", ...CANDIDATE_DIFF_OPTIONS, ...revisions, "--", ...paths,
        ...leftOut.map((name) => `:(exclude,literal)${name}`)], undefined, MAX_DIFF_BYTES);
    } catch (error) {
      if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_OPERATION_LIMIT") fail("PROJECT_GIT_DIFF_LIMIT");
      throw error;
    }
    // A file whose changes look like they contain a credential is left out whole, so nearby text stays hidden too.
    const sections = utf8(bytes).split(/(?=^diff --git )/mu).filter((section) => section !== "");
    const shown = sections.filter((section) => !PRIVATE_CONTENT.test(section));
    const patch = shown.join("");
    const lines = patch === "" ? 0 : patch.split("\n").length - (patch.endsWith("\n") ? 1 : 0);
    if (lines > MAX_DIFF_LINES) fail("PROJECT_GIT_DIFF_LIMIT");
    const omittedFiles = leftOut.length + sections.length - shown.length;
    return { revision, commitSha: commit, ...(entry.parentCommit === undefined ? {} : { parentCommit: entry.parentCommit }),
      ...(path === undefined ? {} : { path }), patch, ...(omittedFiles === 0 ? {} : { omittedFiles }) };
  }

  /** Render a bounded candidate patch, optionally selecting an exact changed file and both names of a rename. */
  async readCandidateDiff(projectId: string, candidateId: string, path?: string): Promise<ProjectGitCandidateDiff> {
    if (path !== undefined) safeProductPath(path);
    const binding = await this.#requireBinding(projectId);
    const candidate = await this.#requireCandidate(binding, candidateId);
    const changes = await this.#candidateChanges(binding, candidate);
    const file = path === undefined ? undefined : changes.files.find((entry) => entry.path === path);
    if (path !== undefined && file === undefined) fail("PROJECT_GIT_DIFF_FILE_UNAVAILABLE");
    // Literal pathspecs admit only this exact changed file; selecting a rename
    // includes its old name so Git renders one rename instead of an addition.
    const paths = file === undefined ? [] : [file.previousPath, file.path]
      .filter((entry): entry is string => entry !== undefined).map((entry) => `:(literal)${entry}`);
    let bytes: Buffer;
    try {
      bytes = await this.#git(binding.repositoryPath, ["diff", "--patch", "--full-index", "--unified=3",
        "--src-prefix=a/", "--dst-prefix=b/", ...CANDIDATE_DIFF_OPTIONS, candidate.baseCommit, candidate.commitSha, "--", ...paths], undefined, MAX_DIFF_BYTES);
    } catch (error) {
      if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_OPERATION_LIMIT") fail("PROJECT_GIT_DIFF_LIMIT");
      throw error;
    }
    const patch = utf8(bytes);
    let lines = 0;
    for (const character of patch) if (character === "\n" && ++lines > MAX_DIFF_LINES) fail("PROJECT_GIT_DIFF_LIMIT");
    if (!patch.endsWith("\n") && patch.length > 0 && ++lines > MAX_DIFF_LINES) fail("PROJECT_GIT_DIFF_LIMIT");
    return { candidateId, baseCommit: candidate.baseCommit, commitSha: candidate.commitSha,
      ...(path === undefined ? {} : { path }), patch };
  }

  /** Join name/status and numeric diffs, then require their path inventory to match the sealed candidate before projecting totals. */
  async #candidateChanges(binding: StoredBinding, candidate: ProjectGitCommitCandidate): Promise<ProjectGitCandidateChanges> {
    const args = [...CANDIDATE_DIFF_OPTIONS, "-z", candidate.baseCommit, candidate.commitSha, "--"];
    let names: Buffer; let counts: Buffer;
    try {
      [names, counts] = await Promise.all([
        this.#git(binding.repositoryPath, ["diff", "--name-status", ...args]),
        this.#git(binding.repositoryPath, ["diff", "--numstat", ...args]),
      ]);
    } catch (error) {
      if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_OPERATION_LIMIT") fail("PROJECT_GIT_CHANGESET_LIMIT");
      throw error;
    }
    const files = parseCandidateChanges(names, counts, this.#bounds());
    // Compare the diff inventory with the paths recorded at sealing. Do not
    // disclose a new path if private metadata or an object graph has drifted.
    const expected = new Set(candidate.changedPaths);
    const observed = new Set(files.flatMap((file) => file.previousPath === undefined ? [file.path] : [file.previousPath, file.path]));
    if (observed.size !== expected.size || [...observed].some((path) => !expected.has(path))) fail("PROJECT_GIT_CANDIDATE_DRIFT");
    return { candidateId: candidate.candidateId, baseCommit: candidate.baseCommit, commitSha: candidate.commitSha,
      filesChanged: files.length, additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
      binaryFiles: files.filter((file) => file.binary).length, files };
  }

  /** Require the worktree to remain under the project’s managed Task area with the bound common Git directory and permitted operation state. */
  async #verifyAttemptDirectory(binding: StoredBinding, attempt: StoredAttempt, preserveOperation = false): Promise<void> {
    requireRepository(binding, attempt);
    await this.#hydrateCheckout(binding.projectId, attempt.workspace, attempt.gitDirectory);
    const expectedRoot = join(binding.workspaceRoot, ".orchestra", "workspaces");
    await canonicalWithin(binding.workspaceRoot, attempt.workspace);
    if (!isWithin(expectedRoot, attempt.workspace)) fail("PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH");
    const source = await resolveSourceGit(await this.#repositoryRoot(binding));
    if (attempt.gitCommonDirectory !== source.commonDirectory) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
    const { gitDirectory } = await boundGitWorktree(attempt.workspace, source.commonDirectory, attempt.gitDirectory);
    for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge"]) {
      if (!preserveOperation && await exists(join(gitDirectory, marker))) fail("PROJECT_GIT_UNRESOLVED_OPERATION");
    }
  }

  /** Check every tree path, spelling and size, then scan only the requested blob bodies for recognized secret patterns. */
  async #verifyTree(repository: string, commit: string, scan: "all" | ReadonlySet<string>,
    onProgress?: (progress: import("../../ports/index.js").ProjectWorkspacePreparationProgress) => void,
    repairs?: ProjectGitChangeRepair[]): Promise<void> {
    const files = await this.#files(repository, commit, this.#bounds());
    let completedFiles = 0;
    onProgress?.({ stage: "checking", completedFiles, totalFiles: files.length });
    let total = 0;
    const spelling = new Map<string, string>();
    // ADR-336: with repairs, a collision or credential in a scanned (changed) file is named for its owner.
    const changedUnder = (prefix: string) => scan === "all" ? undefined
      : [...scan].find((path) => path === prefix || path.startsWith(`${prefix}/`));
    for (const file of files) {
      safeProductPath(file.path);
      const pieces = file.path.split("/");
      for (let index = 1; index <= pieces.length; index += 1) {
        const path = pieces.slice(0, index).join("/");
        const key = path.toLowerCase();
        const existing = spelling.get(key);
        if (existing !== undefined && existing !== path) {
          const changed = repairs === undefined ? []
            : [changedUnder(existing), changedUnder(path)].filter((value): value is string => value !== undefined);
          if (changed.length === 0) fail("PROJECT_GIT_PATH_COLLISION");
          for (const changedPath of changed) {
            if (!repairs!.some((repair) => repair.path === changedPath && repair.rule === "caseCollision")) {
              repairs!.push({ path: changedPath, rule: "caseCollision" });
            }
          }
          continue;
        }
        spelling.set(key, path);
      }
      total += file.sizeBytes;
      if (total > this.#bounds().treeBytes || file.sizeBytes > this.#bounds().fileBytes) fail("PROJECT_GIT_TREE_LIMIT");
    }
    for await (const { file, bytes } of readGitBlobBatches(files.filter((file) => scan === "all" || scan.has(file.path)),
      (input, maxBuffer) => this.#git(repository, ["cat-file", "--batch"], input, maxBuffer), this.#bounds().fileBytes)) {
      const text = bytes.toString("utf8");
      if (PRIVATE_CONTENT.test(text)) {
        if (repairs === undefined) fail("PROJECT_GIT_SECRET_MATERIAL");
        const line = credentialLine(text);
        repairs.push({ path: file.path, rule: "credential", ...(line === undefined ? {} : { line }) });
      }
      onProgress?.({ stage: "checking", completedFiles: ++completedFiles, totalFiles: files.length });
    }
  }

  /**
   * ADR-336: at submission, check what the Task's commit changes rather than the tree it started
   * from. Git already owns the local source; neither its tree nor the sum of changed blobs is a
   * captured snapshot. Bound each blob actually read for content scanning, retain path/case and
   * mode checks, and count credential-like text only on lines the commit adds. Collisions and
   * credentials go back to the owning subagent named; a single-file read beyond its bound refuses.
   */
  async #verifyChanges(repository: string, base: string, head: string, changedPaths: readonly string[],
    repairs: ProjectGitChangeRepair[], reviewedAssets?: readonly ReviewedAssetBinding[]): Promise<void> {
    // The selected immutable commit must carry the pinned bytes, even when an earlier
    // dependency already introduced the file. Staged and working-tree copies prove nothing.
    const assets = new Map<string, string>();
    if (reviewedAssets?.some(asset => asset.projectPath !== undefined)) {
      if (!validReviewedAssets(reviewedAssets)) fail("REVIEWED_ASSET_BINDING_INVALID");
      for (const pin of reviewedAssets) {
        if (pin.projectPath === undefined) continue;
        if (pin.purpose !== "implementation" || pin.projectPath !== reviewedProjectPath(pin)) fail("REVIEWED_ASSET_BINDING_INVALID");
        assets.set(pin.projectPath, pin.sha256);
      }
    }
    const changed = new Set(changedPaths), bounds = this.#bounds();
    const [files, rawChanges] = await pairedGitReads(() => this.#files(repository, head),
      () => this.#git(repository, ["diff", "--raw", "-z", "--no-abbrev", "-M", "--no-ext-diff", "--no-textconv", base, head, "--"]));
    const changedUnder = (prefix: string) => changedPaths.find((path) => path === prefix || path.startsWith(`${prefix}/`));
    const spelling = new Map<string, string>();
    for (const file of files) {
      safeProductPath(file.path);
      const pieces = file.path.split("/");
      for (let index = 1; index <= pieces.length; index += 1) {
        const path = pieces.slice(0, index).join("/"), key = path.toLowerCase();
        const existing = spelling.get(key);
        if (existing === undefined) { spelling.set(key, path); continue; }
        // A collision already in the project before the Task stays as it was.
        for (const changedPath of existing === path ? [] : [changedUnder(existing), changedUnder(path)]) {
          if (changedPath !== undefined && !repairs.some((repair) => repair.path === changedPath && repair.rule === "caseCollision")) {
            repairs.push({ path: changedPath, rule: "caseCollision" });
          }
        }
      }
      if (!changed.has(file.path) && !assets.has(file.path)) continue;
      if (file.sizeBytes > bounds.fileBytes) fail("PROJECT_GIT_TREE_LIMIT");
    }
    if (assets.size && files.filter(file => assets.has(file.path)).length !== assets.size) fail("PROJECT_GIT_ASSET_MISSING");
    // The base side of each changed regular file, from Git's raw change list. A renamed file's base side is its old
    // path's content, so the lines it already held stay as they were.
    const prior: { path: string; objectId: string; sizeBytes: number }[] = [];
    const tokens = utf8(rawChanges).split("\0");
    const regular = (mode: string | undefined) => mode === "100644" || mode === "100755";
    for (let index = 0; index < tokens.length;) {
      const header = tokens[index]!;
      if (!header.startsWith(":")) { index += 1; continue; }
      // ":old-mode new-mode old-object new-object status", then one path, or the old and new paths of a rename or copy.
      const fields = header.slice(1).split(" "), paired = /^[RC]/u.test(fields[4] ?? "");
      const path = tokens[index + (paired ? 2 : 1)] ?? "";
      index += paired ? 3 : 2;
      if (path === "" || !regular(fields[0]) || !regular(fields[1]) || !SHA.test(fields[2] ?? "")) continue;
      prior.push({ path, objectId: fields[2]!, sizeBytes: 0 });
    }
    const sized = await this.#blobSizes(repository, prior.map(({ objectId }) => objectId));
    const before = new Map<string, ReadonlySet<string>>();
    for await (const { file, bytes } of readGitBlobBatches(prior.map((entry) => ({ ...entry, sizeBytes: sized.get(entry.objectId) ?? 0 }))
      .filter((entry) => entry.sizeBytes <= bounds.fileBytes),
      (input, maxBuffer) => this.#git(repository, ["cat-file", "--batch"], input, maxBuffer), bounds.fileBytes)) {
      before.set(file.path, new Set(bytes.toString("utf8").split(/\r?\n/u)));
    }
    for await (const { file, bytes } of readGitBlobBatches(files.filter(file => changed.has(file.path) || assets.has(file.path)),
      (input, maxBuffer) => this.#git(repository, ["cat-file", "--batch"], input, maxBuffer), bounds.fileBytes)) {
      const expected = assets.get(file.path);
      if (expected !== undefined && (file.mode !== "100644" || createHash("sha256").update(bytes).digest("hex") !== expected)) {
        fail("PROJECT_GIT_ASSET_CHANGED");
      }
      if (!changed.has(file.path)) continue;
      const kept = before.get(file.path);
      const lines = bytes.toString("utf8").split(/\r?\n/u);
      const added = kept === undefined ? lines : lines.filter((line) => !kept.has(line));
      if (!PRIVATE_CONTENT.test(added.join("\n"))) continue;
      const index = lines.findIndex((line) => PRIVATE_CONTENT.test(line) && !(kept?.has(line) ?? false));
      repairs.push({ path: file.path, rule: "credential", ...(index < 0 ? {} : { line: index + 1 }) });
    }
  }

  /** Read blob sizes in one batch-check call, so a base file is read only when it fits the single-file size. */
  async #blobSizes(repository: string, objectIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
    const sizes = new Map<string, number>();
    if (objectIds.length === 0) return sizes;
    const unique = [...new Set(objectIds)];
    const output = utf8(await this.#git(repository, ["cat-file", "--batch-check"], Buffer.from(`${unique.join("\n")}\n`)));
    for (const row of output.split("\n").filter(Boolean)) {
      const match = /^([a-f0-9]{40,64}) blob ([0-9]+)$/u.exec(row);
      if (match === null) fail("PROJECT_GIT_TREE_INVALID");
      sizes.set(match[1]!, Number(match[2]));
    }
    return sizes;
  }

  /** The same no-rename diff gives both paths (including deletions) and new modes. */
  async #changeSummary(repository: string, base: string, head: string) {
    const tokens = utf8(await this.#git(repository, ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, head, "--"]))
      .split("\0");
    if (tokens.pop() !== "" || tokens.length % 2) fail("PROJECT_GIT_TREE_INVALID");
    const paths = new Set<string>(), repairs: ProjectGitChangeRepair[] = [];
    for (let index = 0; index < tokens.length; index += 2) {
      const header = tokens[index]!, path = tokens[index + 1]!;
      const newMode = /^:[0-7]{6} ([0-7]{6}) /u.exec(header)?.[1];
      if (!newMode || !path) fail("PROJECT_GIT_TREE_INVALID");
      paths.add(path);
      if (newMode === "120000") repairs.push({ path, rule: "link" });
      else if (newMode === "160000") repairs.push({ path, rule: "submodule" });
    }
    return { changedPaths: [...paths].sort(), repairs };
  }

  /** Native committed metadata is not a snapshot; actual full-copy callers supply their capture bounds. */
  async #files(repository: string, commit: string, captureBounds?: CheckoutBounds): Promise<readonly TreeFile[]> {
    return parseTree(await this.#git(repository, ["ls-tree", "-r", "-l", "-z", "--full-tree", commit]), false, captureBounds);
  }

  /** Require declared paths to match the index under the checkout's text rules, without executing source filters or ambient Git helpers. */
  async #requireCommittedPaths(repository: string, paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      safeProductPath(path);
      const info = await lstat(join(repository, ...path.split("/"))).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined; // Declared deletions are valid.
        throw error;
      });
      if (info?.isDirectory()) requireNoRepairs([{ path, rule: "directory" }]);
    }
    const source = await resolveSourceGit(repository);
    const scratch = await this.#scratch("reported-paths");
    try {
      await this.#initialize(scratch, source.commit.length, true);
      const textConfiguration = await this.#workspaceTextConfiguration(scratch, repository, source.gitDirectory);
      await this.#configureWorkspaceText(scratch, textConfiguration);
      // `--work-tree` supplies the validated source checkout, while an explicit
      // non-bare passive view makes Git apply checkout normalization semantics.
      await this.#git(scratch, ["config", "core.bare", "false"]);
      await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
      await this.#requireCommit(scratch, source.commit);
      await this.#git(scratch, ["update-ref", "refs/heads/reported-paths", source.commit]);
      await this.#git(scratch, ["symbolic-ref", "HEAD", "refs/heads/reported-paths"]);
      const indexPath = join(source.gitDirectory, "index");
      if (await exists(indexPath)) await writeFile(join(scratch, "index"), await boundedRead(indexPath, MAX_METADATA_BYTES));
      await writeFile(join(scratch, "info", "exclude"), await workspaceExclusions(source.commonDirectory));
      const pathspecs = paths.map(path => `:(literal)${path}`);
      const status = await this.#git(scratch, ["--git-dir=.", "--work-tree", repository, "status", "--porcelain=v1", "-z",
        "--untracked-files=all", "--ignored=matching", "--", ...pathspecs], undefined, MAX_DIFF_BYTES);
      const staged = await this.#git(scratch, ["--git-dir=.", "--work-tree", repository, "diff", "--cached", "--binary",
        "--no-ext-diff", "--no-textconv", "--no-renames", source.commit, "--", ...pathspecs], undefined, MAX_DIFF_BYTES);
      const unstaged = await this.#git(scratch, ["--git-dir=.", "--work-tree", repository, "diff", "--binary",
        "--no-ext-diff", "--no-textconv", "--no-renames", "--", ...pathspecs], undefined, MAX_DIFF_BYTES);
      const uncommittedPath = utf8(status).split("\0").some(record => record.startsWith("?? ") || record.startsWith("!! "));
      if (uncommittedPath || staged.length || unstaged.length) fail("PROJECT_GIT_REPORTED_EDITS_UNCOMMITTED");
      const after = await resolveSourceGit(repository);
      if (after.commit !== source.commit || after.branch !== source.branch || after.commonDirectory !== source.commonDirectory) {
        fail("PROJECT_GIT_ATTEMPT_CHANGED_DURING_CAPTURE");
      }
    } finally {
      await this.#removeScratch(scratch);
    }
  }

  /** Read a bounded unique path set between commits without rename collapsing, external diff commands or text conversion. */
  async #changedPaths(repository: string, base: string, head: string): Promise<readonly string[]> {
    const value = await this.#git(repository, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", base, head, "--"]);
    const paths = utf8(value).split("\0").filter(Boolean);
    return [...new Set(paths)].sort();
  }

  /** Write admitted blobs exclusively into a managed root using bounded Git batches and preserve executable file modes. */
  async #materialize(repository: string, commit: string, root: string,
    onProgress?: (progress: import("../../ports/index.js").ProjectWorkspacePreparationProgress) => void): Promise<void> {
    const files = await this.#files(repository, commit, this.#bounds());
    let completedFiles = 0;
    onProgress?.({ stage: "materializing", completedFiles, totalFiles: files.length });
    for (const file of files) safeProductPath(file.path);
    for await (const { file, bytes } of readGitBlobBatches(files,
      (input, maxBuffer) => this.#git(repository, ["cat-file", "--batch"], input, maxBuffer), this.#bounds().fileBytes)) {
      const destination = join(root, ...file.path.split("/"));
      await ensureDirectory(root, dirname(destination));
      await writeFile(destination, bytes, { flag: "wx", mode: file.mode === "100755" ? 0o755 : 0o644 });
      onProgress?.({ stage: "materializing", completedFiles: ++completedFiles, totalFiles: files.length });
    }
  }

  /** Initialize owned Git custody with the commit hash format and fixed local defaults for non-bare scratch repositories. */
  async #initialize(repository: string, shaLength: number, bare: boolean, branch = "baseline"): Promise<void> {
    await ensureDirectory(dirname(repository), repository);
    await this.#git(repository, ["init", "--quiet", ...(bare ? ["--bare"] : []),
      `--object-format=${shaLength === 64 ? "sha256" : "sha1"}`, `--initial-branch=${branch}`]);
    if (!bare) {
      await this.#git(repository, ["config", "user.name", "Orchestra Task Agent"]);
      await this.#git(repository, ["config", "user.email", "task-agent@orchestra.invalid"]);
      await this.#git(repository, ["config", "core.autocrlf", "false"]);
      await this.#git(repository, ["config", "core.filemode", "false"]);
      await this.#git(repository, ["config", "core.longpaths", "true"]);
      await this.#git(repository, ["config", "commit.gpgsign", "false"]);
    }
  }

  /** Read only the fixed text-setting vocabulary through Git’s configuration precedence and normalize supported scalar values. */
  async #workspaceTextConfiguration(repository: string, root: string, gitDirectory: string): Promise<GitTextConfiguration> {
    // Git's config builtin resolves system/global/local/worktree precedence and
    // conditional includes without running hooks, filters, helpers or aliases.
    // Only these closed scalar values can cross into an operational Git child.
    const result = await this.#command(repository, ["--git-dir", gitDirectory, "--work-tree", root,
      "config", "--includes", "--null", "--get-regexp", TEXT_CONFIGURATION_QUERY], undefined, 64 * 1024, true);
    if (result.code !== 0 && result.code !== 1) fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_UNAVAILABLE");
    const settings = { "core.autocrlf": "false", "core.eol": "native", "core.safecrlf": "false" };
    for (const entry of utf8(result.stdout).split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\n");

      const key = (separator < 0 ? entry : entry.slice(0, separator)).toLowerCase();
      const value = separator < 0 ? "true" : entry.slice(separator + 1).trim().toLowerCase();
      if (key === "core.eol") {
        if (!["lf", "crlf", "native"].includes(value)) fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_UNSUPPORTED");
        settings[key] = value;
      } else if (key === "core.autocrlf" || key === "core.safecrlf") {
        if (["true", "yes", "on", "1"].includes(value)) settings[key] = "true";
        else if (["false", "no", "off", "0", ""].includes(value)) settings[key] = "false";
        else if ((key === "core.autocrlf" && value === "input") || (key === "core.safecrlf" && value === "warn")) settings[key] = value;
        else fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_UNSUPPORTED");
      } else fail("PROJECT_GIT_WORKSPACE_TEXT_CONFIGURATION_UNSUPPORTED");
    }
    return settings;
  }

  /** Apply previously validated text conversion settings to a private repository used for inspection or publication. */
  async #configureWorkspaceText(repository: string, settings: GitTextConfiguration): Promise<void> {
    for (const [key, value] of Object.entries(settings)) await this.#git(repository, ["config", key, value]);
  }

  /** Transfer only new reachable objects within the copy budget; retained history is not copied again. */
  async #transfer(source: string, destination: string, commits: readonly string[], retainLocalObjects = false): Promise<void> {
    const requested = [...new Set(commits)];
    // Existing destination objects never excuse an invalid or unavailable declared source.
    const [, held] = await pairedGitReads(async () => {
      for (const commit of requested) await this.#requireCommit(source, commit);
    }, () => this.#completeCommits(destination, requested));
    if (requested.every(commit => held.has(commit))) return;
    const refs = utf8(await this.#git(destination, ["for-each-ref", "--format=%(objectname)"]))
      .split(/\r?\n/u).filter(Boolean);
    for (const commit of refs) if (!SHA.test(commit)) fail("PROJECT_GIT_COMMIT_INVALID");
    // A ref or commit object alone does not prove that its descendants are retained. Only complete
    // destination graphs with the exact same source commit may be excluded; unrelated branches are harmless.
    const retained = await this.#completeCommits(destination, [...new Set([...refs, ...held])]);
    const shared = await this.#existingCommits(source, [...retained]);
    const revisions = [...requested, ...[...shared].map(commit => `^${commit}`)];
    if (retainLocalObjects) {
      // Decide from Git's compact object-size metadata before allocating a large pack buffer.
      // The unchanged destination graph is already excluded above; small native deltas keep the ordinary path.
      const bytes = await this.#text(source, ["rev-list", "--objects", "--disk-usage", "--stdin"], Buffer.from(`${revisions.join("\n")}\n`));
      if (!/^[0-9]+$/u.test(bytes) || !Number.isSafeInteger(Number(bytes))) fail("PROJECT_GIT_COMMIT_INVALID");
      if (Number(bytes) > this.#bounds().historyBytes) {
        await this.#retainLocalObjects(source, destination, requested);
        return;
      }
    }
    let pack: Buffer;
    try {
      pack = await this.#git(source, ["pack-objects", "--stdout", "--revs"], Buffer.from(`${revisions.join("\n")}\n`), this.#bounds().historyBytes);
    } catch (error) {
      // A bound local Task already owns these immutable bytes. An oversized read-only repack may
      // stop, then retain verified links instead of duplicating them into a whole-history buffer.
      // Import/adoption never takes this path; an unconfirmed child or any other Git error still fails.
      if (!retainLocalObjects || !(error instanceof ProjectGitWorkspaceError) ||
          error.reasonCode !== "PROJECT_GIT_OPERATION_LIMIT" || error.terminationConfirmed !== true) throw error;
      await this.#retainLocalObjects(source, destination, requested);
      return;
    }
    await this.#git(destination, ["index-pack", "--stdin", "--strict"], pack, MAX_METADATA_BYTES);
  }

  /** Validate a private view before retaining only immutable native object files, never source Git configuration or mutable caches. */
  async #retainLocalObjects(source: string, destination: string, commits: readonly string[]): Promise<void> {
    const validation = await this.#scratch("native-object-validation");
    try {
      await this.#initialize(validation, commits[0]!.length, true);
      await copyObjects(source, validation, false, this.#bounds(), true, true);
      // Full strict fsck is intentional here: --no-full misses corrupt packed blobs. This rare
      // large-retention path validates the borrowed source object view, not the accumulated destination.
      await this.#git(validation, ["fsck", "--strict", "--full", "--no-reflogs", "--no-dangling", "--no-progress", ...commits]);
      await copyObjects(validation, destination, true, this.#bounds(), true, true);
      const complete = await this.#completeCommits(destination, commits);
      if (commits.some(commit => !complete.has(commit))) fail("PROJECT_GIT_COMMIT_INVALID");
    } finally { await this.#removeScratch(validation); }
  }

  /** Prove reachable commit/tree/blob presence without reading blob bodies before skipping or excluding retained history. */
  async #completeCommits(repository: string, commits: readonly string[]): Promise<ReadonlySet<string>> {
    const present = [...await this.#existingCommits(repository, commits)];
    if (present.length === 0) return new Set();
    const complete = async (heads: readonly string[]) => (await this.#command(repository,
      ["rev-list", "--objects", "--missing=error", "--quiet", "--stdin"], Buffer.from(`${heads.join("\n")}\n`))).code === 0;
    // Healthy history is checked together. One damaged ref cannot hide another complete base that
    // still lets strict import repair the missing descendants within the actual new-copy budget.
    if (await complete(present)) return new Set(present);
    if (present.length === 1) return new Set();
    const retained = new Set<string>();
    for (const commit of present) if (await complete([commit])) retained.add(commit);
    return retained;
  }

  /** Batch-check exact object identities without reading their bodies or treating tags and missing refs as commits. */
  async #existingCommits(repository: string, commits: readonly string[]): Promise<ReadonlySet<string>> {
    if (commits.length === 0) return new Set();
    for (const commit of commits) if (!SHA.test(commit)) fail("PROJECT_GIT_COMMIT_INVALID");
    const lines = utf8(await this.#git(repository, ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      Buffer.from(`${commits.join("\n")}\n`))).trim().split(/\r?\n/u);
    if (lines.length !== commits.length) fail("PROJECT_GIT_COMMIT_INVALID");
    const present = new Set<string>();
    for (const [index, line] of lines.entries()) {
      const fields = line.split(" ");
      if (fields.length !== 2 || fields[0] !== commits[index] ||
          !["commit", "tree", "blob", "tag", "missing"].includes(fields[1]!)) fail("PROJECT_GIT_COMMIT_INVALID");
      if (fields[1] === "commit") present.add(commits[index]!);
    }
    return present;
  }

  /** Require an exact full object ID that peels to that same commit. */
  async #requireCommit(repository: string, commit: string): Promise<void> {
    if (!SHA.test(commit) || await this.#text(repository, ["rev-parse", "--verify", `${commit}^{commit}`]) !== commit) fail("PROJECT_GIT_COMMIT_INVALID");
  }
  /** Distinguish non-ancestry from Git failure when checking a candidate or retained history. */
  async #ancestor(repository: string, base: string, head: string): Promise<boolean> {
    const result = await this.#command(repository, ["merge-base", "--is-ancestor", base, head]);
    if (result.code > 1) fail("PROJECT_GIT_COMMIT_INVALID");
    return result.code === 0;
  }
  /** Admit only the current target, initial/retained revisions, sealed candidates or an exact upstream receipt. */
  async #readableCommit(binding: StoredBinding, commit?: string, source?: ProjectGitUpstreamSource): Promise<string> {
    if (source !== undefined) {
      source = parseProjectGitUpstreamSource(source);
      const receipt = await this.readUpstreamReceipt(binding.projectId, source.receiptId);
      if (receipt === undefined || receipt.commitSha !== source.commitSha || commit !== source.commitSha) fail("PROJECT_GIT_REVISION_UNAVAILABLE");
      return source.commitSha;
    }
    if (commit === undefined) return this.#head(binding);
    if (!SHA.test(commit)) fail("PROJECT_GIT_REVISION_UNAVAILABLE");
    if (commit === binding.initialCommit || await this.isRepositoryRevision(binding.projectId, commit) ||
        (await this.listCandidates(binding.projectId, { commitSha: commit })).some(candidate => candidate.commitSha === commit)) return commit;
    if (commit === await this.#head(binding)) return commit;
    fail("PROJECT_GIT_REVISION_UNAVAILABLE");
  }
  /** Require an existing candidate whose repository identity matches the current binding. */
  async #requireCandidate(binding: StoredBinding, id: string): Promise<ProjectGitCommitCandidate> {
    const candidate = await this.readCandidate(binding.projectId, id);
    if (candidate === undefined) fail("PROJECT_GIT_CANDIDATE_MISSING");
    requireRepository(binding, candidate);
    return candidate;
  }
  /** Require an authored upstream selection to resolve to the exact imported receipt commit. */
  async #requireUpstreamSelection(binding: StoredBinding, git: import("../../domain/index.js").TaskGitContract): Promise<void> {
    if (git.upstreamSource === undefined) return;
    const receipt = await this.readUpstreamReceipt(binding.projectId, git.upstreamSource.receiptId);
    if (receipt === undefined || receipt.commitSha !== git.upstreamSource.commitSha) fail("PROJECT_GIT_UPSTREAM_NOT_ADMITTED");
  }
  /** Read persisted source coordinates and validate their project/repository identity and absolute path shape. */
  async #storedUpstream(binding: StoredBinding): Promise<StoredUpstream | undefined> {
    const value = await readJsonIfPresent(join(this.#projectState(binding.projectId), "upstream.json"));
    if (value === undefined) return undefined;
    const upstream = object(value) as unknown as StoredUpstream;
    if (upstream.projectId !== binding.projectId) fail("PROJECT_GIT_UPSTREAM_BINDING_INVALID");
    requireRepository(binding, upstream);
    absolute(upstream.sourceRoot); absolute(upstream.commonDirectory);
    return { ...upstream, sourceRoot: this.#ownedLocation(upstream.sourceRoot),
      commonDirectory: this.#ownedLocation(upstream.commonDirectory) };
  }
  /** Require the saved upstream directory and common Git directory to retain their canonical identity. */
  async #sourceIdentity(upstream: StoredUpstream): Promise<void> {
    try {
      if (await canonicalDirectory(upstream.sourceRoot) !== upstream.sourceRoot ||
        (await resolveSourceGit(upstream.sourceRoot)).commonDirectory !== upstream.commonDirectory) fail("PROJECT_GIT_UPSTREAM_SOURCE_CHANGED");
    } catch (error) { sourceUnavailable(error); }
  }
  /** Serialize fresh target observations and retain newly observed related history without scanning source contents or moving the target. */
  async #head(binding: StoredBinding): Promise<string> {
    // Context and UI reads can overlap. Serialize their private object retention
    // while giving each caller a fresh source observation, even after a failure.
    const previous = this.#headObservations.get(binding.projectId);
    const observation = (previous ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const root = await this.#repositoryRoot(binding);
      const source = await resolveSourceGit(root, false, binding.integrationRef);
      // Retain the previous private integration head when opening legacy data.
      // Its ref remains evidence; source observation never resets Task work.
      const retained = await optionalText(join(binding.repositoryPath, ...binding.integrationRef.split("/")), 4096);
      if (retained !== undefined && SHA.test(retained.trim())) await this.#retainRepositoryRevision(binding, retained.trim());
      if (!await this.#hasRepositoryRevision(binding, source.commit)) {
        const scratch = await this.#scratch(binding.projectId);
        try {
          await this.#initialize(scratch, source.commit.length, true);
          await copyObjects(source.commonDirectory, scratch, false, this.#bounds(), true);
          await this.#requireCommit(scratch, source.commit);
          await this.#requireCommit(scratch, binding.initialCommit);
          if ((await this.#command(scratch, ["merge-base", binding.initialCommit, source.commit])).code !== 0) {
            fail("PROJECT_GIT_UPSTREAM_HISTORY_UNRELATED");
          }
          // Observing a moved Git ref must not scan source content (ADR-224).
          await this.#transfer(scratch, binding.repositoryPath, [source.commit], true);
          const after = await resolveSourceGit(await this.#repositoryRoot(binding), false, binding.integrationRef);
          if (after.commit !== source.commit || after.commonDirectory !== source.commonDirectory) fail("PROJECT_GIT_UPSTREAM_REF_CHANGED");
          await this.#retainRepositoryRevision(binding, source.commit);
        } finally { await this.#removeScratch(scratch); }
      }
      return source.commit;
    });
    this.#headObservations.set(binding.projectId, observation);
    try { return await observation; }
    finally {
      if (this.#headObservations.get(binding.projectId) === observation) this.#headObservations.delete(binding.projectId);
    }
  }

  /** Resolve and observe this project's assigned folder and its configured local tracking ref. */
  async observeCandidateMerge(projectId: string, candidateId: string) {
    const binding = await this.#requireBinding(projectId);
    const candidate = await this.#requireCandidate(binding, candidateId);
    const targetCommit = await this.#head(binding);
    const targetRepositoryPath = await this.#repositoryRoot(binding);
    return { targetRef: binding.integrationRef, targetCommit, targetRepositoryPath,
      containsCandidate: await this.#ancestor(binding.repositoryPath, candidate.commitSha, targetCommit),
      remoteTracking: await this.#boundRemoteTracking(targetRepositoryPath, binding.integrationRef, targetCommit) };
  }

  /** Compare refs from the supplied bound folder only, without discovery, network access or remote URL reads. */
  async #boundRemoteTracking(root: string, targetRef: string, targetCommit: string): Promise<ProjectGitRemoteTracking> {
    const branch = targetRef.slice("refs/heads/".length);
    const config = async (key: string): Promise<string | undefined> => {
      const result = await this.#command(root, ["config", "--local", "--no-includes", "--get", key], undefined, 4096);
      if (result.code === 1) return undefined;
      if (result.code !== 0) fail("PROJECT_GIT_REMOTE_TRACKING_UNAVAILABLE");
      const value = utf8(result.stdout).trim();
      if (!value || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) fail("PROJECT_GIT_REMOTE_TRACKING_INVALID");
      return value;
    };
    const remote = await config(`branch.${branch}.remote`), merge = await config(`branch.${branch}.merge`);
    if (remote === undefined || merge === undefined || remote === "." || !merge.startsWith("refs/heads/")) return { status: "untracked" };
    const ref = `refs/remotes/${remote}/${merge.slice("refs/heads/".length)}`;
    if (!ref.startsWith("refs/remotes/") || !isProjectGitUpstreamRef(ref)) return { status: "untracked" };
    const observed = await this.#command(root, ["rev-parse", "--verify", `${ref}^{commit}`], undefined, 4096);
    if (observed.code !== 0) return { status: "unavailable", ref };
    const commitSha = utf8(observed.stdout).trim();
    if (!SHA.test(commitSha)) fail("PROJECT_GIT_REMOTE_TRACKING_INVALID");
    const counts = await this.#command(root, ["rev-list", "--left-right", "--count", `${targetCommit}...${commitSha}`], undefined, 4096);
    if (counts.code !== 0) return { status: "unavailable", ref };
    const match = /^(\d+)\s+(\d+)\s*$/u.exec(utf8(counts.stdout));
    if (match === null) fail("PROJECT_GIT_REMOTE_TRACKING_INVALID");
    const aheadBy = Number(match[1]), behindBy = Number(match[2]);
    if (![aheadBy, behindBy].every(Number.isSafeInteger)) fail("PROJECT_GIT_REMOTE_TRACKING_INVALID");
    const status = aheadBy === 0 && behindBy === 0 ? "upToDate"
      : aheadBy > 0 && behindBy === 0 ? "ahead"
        : aheadBy === 0 ? "behind" : "diverged";
    return { status, ref, commitSha, aheadBy, behindBy };
  }
  /** Return the canonical bound repository root and integration ref for an authorized native operation. */
  async nativeRepository(projectId: string): Promise<{ readonly root: string; readonly targetRef: string }> {
    const binding = await this.#requireBinding(projectId);
    return { root: await this.#repositoryRoot(binding), targetRef: binding.integrationRef };
  }

  /** Resolve imported Git projects through their checked upstream binding and managed projects through their saved workspace root. */
  async #repositoryRoot(binding: StoredBinding): Promise<string> {
    if (binding.sourceKind !== "git") return canonicalDirectory(binding.workspaceRoot);
    const upstream = await this.#storedUpstream(binding);
    if (upstream === undefined) fail("PROJECT_GIT_UPSTREAM_NOT_CONNECTED");
    await this.#sourceIdentity(upstream);
    return upstream.sourceRoot;
  }
  /** Check the exact retained-revision ref and reject a ref whose stored object ID has drifted. */
  async #hasRepositoryRevision(binding: StoredBinding, commit: string): Promise<boolean> {
    const saved = await optionalText(join(binding.repositoryPath, "refs", "orchestra", "repository", commit), 4096);
    if (saved === undefined) return false;
    if (saved.trim() !== commit) fail("PROJECT_GIT_REPOSITORY_DRIFT");
    return true;
  }
  /** Create an immutable evidence ref for the observed commit, accepting only an identical concurrent result. */
  async #retainRepositoryRevision(binding: StoredBinding, commit: string): Promise<void> {
    if (await this.#hasRepositoryRevision(binding, commit)) return;
    const ref = `refs/orchestra/repository/${commit}`;
    const result = await this.#command(binding.repositoryPath, ["update-ref", ref, commit, zeroSha(commit)]);
    if (result.code !== 0 && !await this.#hasRepositoryRevision(binding, commit)) fail("PROJECT_GIT_REPOSITORY_DRIFT");
  }
  /** Project persisted binding fields with a freshly observed target commit. */
  async #observedBinding(binding: StoredBinding): Promise<ProjectGitWorkspaceBinding> {
    return { ...publicBinding(binding), currentCommit: await this.#head(binding) };
  }
  /** Validate private binding metadata while leaving live selected-folder checks to operations that need the folder. */
  async #storedBinding(projectId: string): Promise<StoredBinding | undefined> {
    identifier(projectId);
    const value = await readJsonIfPresent(join(this.#projectState(projectId), "binding.json"));
    if (value === undefined) return undefined;
    const binding = object(value) as unknown as StoredBinding;
    if (binding.projectId !== projectId || binding.repositoryGeneration !== 1 || !SHA.test(binding.initialCommit) ||
      !SHA.test(binding.currentCommit) || !SHA.test(binding.requestDigest) ||
      !["managed", "selected"].includes(binding.mode) || !["empty", "files", "git"].includes(binding.sourceKind)) fail("PROJECT_GIT_BINDING_INVALID");
    identifier(binding.repositoryId);
    absolute(binding.repositoryPath); absolute(binding.workspaceRoot);
    const repositoryPath = this.#ownedLocation(binding.repositoryPath);
    const workspaceRoot = this.#ownedLocation(binding.workspaceRoot);
    const expectedRepository = await canonicalWithin(this.#options.stateRoot, join(this.#projectState(projectId), "repository.git"));
    if ((binding.repositoryPath !== expectedRepository &&
        binding.repositoryPath !== previousOwnedPath(expectedRepository, this.#options.dataRootRelocation)) || repositoryPath !== expectedRepository ||
      (!binding.integrationRef.startsWith("refs/heads/") ||
        !isLocalGitBranchName(binding.integrationRef.slice(11)))) fail("PROJECT_GIT_BINDING_INVALID");
    // Reading immutable custody must survive a temporarily unavailable selected
    // folder. Operations that access it validate its live path and identity there.
    return { ...binding, repositoryPath, workspaceRoot };
  }
  /** Reject an unknown project rather than manufacturing repository custody. */
  async #requireBinding(projectId: string): Promise<StoredBinding> {
    const binding = await this.#storedBinding(projectId);
    if (binding === undefined) fail("PROJECT_GIT_BINDING_MISSING");
    return binding;
  }
  /** Reuse validated Task custody or create its own Git worktree from a durable intent, preserving matching files during interrupted creation. */
  async #taskWorkspace(binding: StoredBinding, workItemId: string, predecessor?: ProjectGitWorkspaceAttempt, initialCommit?: string,
    timing?: GitPreparationTiming): Promise<StoredTaskWorkspace> {
    timing?.start("gitReadWorkspace");
    if (predecessor !== undefined && (predecessor.projectId !== binding.projectId || predecessor.workItemId !== workItemId)) {
      fail("PROJECT_GIT_AGENT_WORKSPACE_CONFLICT");
    }
    const defaultWorkspace = this.#defaultTaskWorkspace(binding, workItemId);
    const path = this.#taskFile(binding.projectId, workItemId, "workspace");
    const saved = await this.#readTaskWorkspace(path, binding.projectId, workItemId, true, timing);
    // ADR-287: a checkout handed to a dependent Task is no longer this Task's; a reopened
    // Task starts a fresh checkout from its authored base instead of restoring the old one.
    if (saved === undefined && predecessor !== undefined && await exists(`${path}.handedover`)) predecessor = undefined;
    if (saved !== undefined) {
      timing?.start("gitVerifyRetainedCheckout");
      const retained = saved;
      if (retained.projectId !== binding.projectId || retained.workItemId !== workItemId ||
          typeof retained.gitDirectory !== "string" || typeof retained.gitCommonDirectory !== "string" ||
          !isLocalGitBranchName(retained.branch)) fail("PROJECT_GIT_AGENT_WORKSPACE_INVALID");
      if (predecessor !== undefined && predecessor.workspace !== retained.workspace) fail("PROJECT_GIT_AGENT_WORKSPACE_CONFLICT");
      await canonicalWithin(binding.workspaceRoot, retained.workspace);
      const source = await resolveSourceGit(await this.#repositoryRoot(binding));
      if (retained.gitCommonDirectory !== source.commonDirectory) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      await boundGitWorktree(retained.workspace, source.commonDirectory, retained.gitDirectory);
      return retained;
    }
    let workspace: string;
    let branch: string;
    let coordinates: BoundGitWorktree;
    const creating = `${path}.creating`;
    if (predecessor !== undefined) {
      timing?.start("gitRecoverAttempt");
      await this.restoreAttempt(predecessor);
      workspace = predecessor.workspace;
      branch = predecessor.branch;
      coordinates = await boundGitWorktree(workspace, predecessor.gitCommonDirectory!, predecessor.gitDirectory);
    } else {
      timing?.start("gitCreateIntent");
      if (initialCommit === undefined) fail("PROJECT_GIT_AGENT_WORKSPACE_MISSING");
      workspace = defaultWorkspace;
      const root = await this.#repositoryRoot(binding);
      const source = await resolveSourceGit(root);
      await ensureDirectory(this.#projectState(binding.projectId), dirname(path));
      // A retained creation intent permits exact recovery of this worktree; a pre-existing unrelated directory remains a conflict.
      const priorIntent = await readJsonIfPresent(creating);
      if (priorIntent === undefined && await exists(workspace)) fail("PROJECT_GIT_AGENT_WORKSPACE_PATH_EXISTS");
      const intent = priorIntent === undefined ? {
        projectId: binding.projectId, workItemId, workspace, baseCommit: initialCommit,
        branch: await this.#availableWorkBranch(source.commonDirectory, workBranch(binding.projectId, workItemId)),
        gitCommonDirectory: source.commonDirectory,
      } : { ...object(priorIntent), workspace: this.#ownedLocation(object(priorIntent)["workspace"]),
        gitCommonDirectory: this.#ownedLocation(object(priorIntent)["gitCommonDirectory"]) };
      if (intent.projectId !== binding.projectId || intent.workItemId !== workItemId || intent.workspace !== workspace ||
          intent.gitCommonDirectory !== source.commonDirectory || typeof intent.baseCommit !== "string" || !SHA.test(intent.baseCommit) ||
          typeof intent.branch !== "string" || !isLocalGitBranchName(intent.branch)) fail("PROJECT_GIT_AGENT_WORKSPACE_INVALID");
      branch = intent.branch;
      await this.#immutableJson(creating, priorIntent ?? intent);
      requireTaskWorkspacePath(workspace);
      await ensureDirectory(binding.workspaceRoot, dirname(workspace));
      if (!await exists(workspace)) {
        if ((await this.#command(source.commonDirectory, ["cat-file", "-e", `${intent.baseCommit}^{commit}`])).code !== 0) {
          timing?.start("gitTransferBase");
          await this.#transfer(binding.repositoryPath, source.commonDirectory, [intent.baseCommit], true);
        }
        // Register with Git but never run source filters or checkout hooks in a
        // service process. Materialize the admitted tree from passive custody.
        timing?.start("gitRegisterWorktree");
        await this.#git(root, ["--git-dir", source.commonDirectory, "--work-tree", root,
          "worktree", "add", "--quiet", "--no-checkout", "-b", branch, workspace, intent.baseCommit]);
      } else if (priorIntent === undefined) fail("PROJECT_GIT_AGENT_WORKSPACE_PATH_EXISTS");
      coordinates = await boundGitWorktree(workspace, source.commonDirectory);
      const observed = await resolveSourceGit(workspace, true);
      if (observed.branch !== branch || observed.commit !== intent.baseCommit) fail("PROJECT_GIT_WORKTREE_BINDING_CHANGED");
      timing?.start("gitListFiles");
      const files = await this.#files(binding.repositoryPath, intent.baseCommit);
      for (const file of files) safeProductPath(file.path);
      const materialization = await this.#scratch(binding.projectId);
      try {
        timing?.start("gitReadTree");
        const index = join(materialization, "index"), tree = join(materialization, "tree");
        await mkdir(tree);
        // The temporary index never replaces retained staging on recovery.
        const indexed = await this.#command(binding.repositoryPath, ["read-tree", intent.baseCommit],
          undefined, MAX_METADATA_BYTES, false, index);
        if (indexed.code !== 0) fail("PROJECT_GIT_OPERATION_FAILED");
        // A preparation plan belongs only to this allocation. Never share writable
        // files or cache trust in a path across a retry or another checkout.
        const preparation = { directories: 0, levels: 0, directoriesCreated: 0 };
        timing?.start("gitPrepareDirectories", preparation);
        const destinationOf = (path: string) => join(workspace, ...path.split("/"));
        const verifyDestination = await prepareCheckoutDirectories(workspace, files, preparation);
        // Apply the Git deadline to each bounded batch, so a large source tree
        // can make progress while retaining the same passive checkout semantics.
        const counts = { files: files.length, batches: 0, checkoutIndexMs: 0, copyFilesMs: 0 };
        timing?.start("gitMaterializeFiles", counts);
        for (const batch of taskCheckoutBatches(files)) {
          counts.batches++;
          const paths = Buffer.from(batch.map(file => `${file.path}\0`).join(""));
          const checkout = await GitPreparationTiming.batch(timing, counts, "checkoutIndexMs", () => this.#command(
            binding.repositoryPath, ["--work-tree", tree, "checkout-index", "-z", "--stdin"], paths, MAX_METADATA_BYTES, false, index));
          if (checkout.code !== 0) fail("PROJECT_GIT_OPERATION_FAILED");
          // The extraction above can take seconds. Recheck each destination
          // directory in this batch before touching any existing or new file.
          const parents = new Set(batch.map(file => dirname(destinationOf(file.path))));
          await forEachBounded([...parents], WORKSPACE_COPY_CONCURRENCY, verifyDestination);
          await GitPreparationTiming.batch(timing, counts, "copyFilesMs", () => forEachBounded(batch, WORKSPACE_COPY_CONCURRENCY, async (file) => {
            const sourceFile = join(tree, ...file.path.split("/")), destination = destinationOf(file.path);
            if (await exists(destination)) {
              if (!await sameRegularFileContents(destination, sourceFile)) {
                fail("PROJECT_GIT_WORKSPACE_CHANGED_DURING_CREATION");
              }
            } else await copyFile(sourceFile, destination, fsConstants.COPYFILE_EXCL);
            await rm(sourceFile);
          }));
        }
        timing?.start("gitInstallIndex");
        const worktreeIndex = join(coordinates.gitDirectory, "index");
        if (!await exists(worktreeIndex)) await copyFile(index, worktreeIndex, fsConstants.COPYFILE_EXCL);
      } catch (error) {
        timing?.end("failed");
        throw error;
      } finally {
        timing?.start("gitCleanupScratch");
        await this.#removeScratch(materialization);
        timing?.end("succeeded");
      }
      timing?.start("gitSaveWorkspace");
      await excludePrivateWorkspace(source.commonDirectory);
    }
    if (predecessor !== undefined) timing?.start("gitSaveWorkspace");
    const retained: StoredTaskWorkspace = { projectId: binding.projectId, workItemId, workspace: await canonicalDirectory(workspace),
      branch, ...coordinates, ...(predecessor === undefined ? {} : { predecessorAttemptId: predecessor.attemptId }) };
    await ensureDirectory(this.#projectState(binding.projectId), dirname(path));
    await this.#immutableJson(path, retained);
    if (await exists(creating)) await rm(creating);
    return retained;
  }
  /** Read the Task’s current durable writer coordinate and require a positive safe fence. */
  async #activeAttempt(projectId: string, workItemId: string): Promise<{ attemptId: string; fence: number } | undefined> {
    const saved = await readJsonIfPresent(this.#taskFile(projectId, workItemId, "active"));
    if (saved === undefined) return undefined;
    const active = object(saved) as { attemptId: string; fence: number };
    identifier(active.attemptId);
    if (!Number.isSafeInteger(active.fence) || active.fence < 1) fail("PROJECT_GIT_AGENT_WORKSPACE_INVALID");
    return active;
  }
  /** Locate workspace or writer metadata under a hashed Task coordinate. */
  #taskFile(projectId: string, workItemId: string, kind: "workspace" | "active"): string {
    return join(this.#projectState(projectId), "tasks", `${safeKey(workItemId)}.${kind}.json`);
  }
  /** Validate an attempt packet’s contract, branch, commit and Git/workspace path shapes before returning it. */
  async #readAttempt(path: string): Promise<StoredAttempt | undefined> {
    const value = await readJsonIfPresent(path);
    if (value === undefined) return undefined;
    const attempt = object(value) as unknown as StoredAttempt;
    validateAttemptInput(attempt);
    if (!SHA.test(attempt.baseCommit) || typeof attempt.branch !== "string" || !isLocalGitBranchName(attempt.branch) ||
        typeof attempt.gitDirectory !== "string" || typeof attempt.gitCommonDirectory !== "string") fail("PROJECT_GIT_ATTEMPT_METADATA_INVALID");
    absolute(attempt.gitDirectory); absolute(attempt.gitCommonDirectory);
    requireTaskWorkspacePath(absolute(attempt.workspace));
    return { ...attempt, workspace: this.#ownedLocation(attempt.workspace),
      gitDirectory: this.#ownedLocation(attempt.gitDirectory), gitCommonDirectory: this.#ownedLocation(attempt.gitCommonDirectory) };
  }
  /** Resolve only a validated path field from private custody; authored strings and digests are never rewritten. */
  #ownedLocation(value: unknown): string {
    if (typeof value !== "string") fail("PROJECT_GIT_METADATA_INVALID");
    return relocatedOwnedPath(absolute(value), this.#options.dataRootRelocation);
  }
  /** Read only the documented location fields of a retained Task checkout after validating the original metadata. */
  async #readTaskWorkspace(path: string, projectId: string, workItemId: string, hydrate = true,
    timing?: GitPreparationTiming): Promise<StoredTaskWorkspace | undefined> {
    const value = await readJsonIfPresent(path);
    if (value === undefined) return undefined;
    const retained = object(value) as unknown as StoredTaskWorkspace;
    if (retained.projectId !== projectId || retained.workItemId !== workItemId ||
      !isLocalGitBranchName(retained.branch)) fail("PROJECT_GIT_AGENT_WORKSPACE_INVALID");
    const current = { ...retained, workspace: this.#ownedLocation(retained.workspace),
      gitDirectory: this.#ownedLocation(retained.gitDirectory), gitCommonDirectory: this.#ownedLocation(retained.gitCommonDirectory) };
    if (hydrate) await this.#hydrateCheckout(projectId, current.workspace, current.gitDirectory, timing);
    return current;
  }
  /** Derive the private project-state directory from a full identity hash. */
  #projectState(projectId: string): string { return join(this.#options.stateRoot, safeKey(projectId)); }
  /** Locate the attempt’s immutable custody record without embedding raw identifiers in its filename. */
  #attemptFile(projectId: string, attemptId: string): string { return join(this.#projectState(projectId), "attempts", `${safeKey(attemptId)}.json`); }
  /** Locate the candidate metadata paired with its immutable Git ref. */
  #candidateFile(projectId: string, candidateId: string): string { return join(this.#projectState(projectId), "candidates", `${safeKey(candidateId)}.json`); }
  /** Locate an imported source receipt beneath this project’s private state. */
  #upstreamReceiptFile(projectId: string, receiptId: string): string { return join(this.#projectState(projectId), "upstream-receipts", `${safeKey(receiptId)}.json`); }
  /** Create and validate the owned private-state root. */
  async #ensureState(): Promise<void> { await ensureDirectory(dirname(this.#options.stateRoot), this.#options.stateRoot); }
  /** Create a fresh project staging directory with an exclusive generated name. */
  async #scratch(projectId: string): Promise<string> {
    const directory = join(this.#projectState(projectId), "staging");
    await ensureDirectory(this.#options.stateRoot, directory);
    const path = join(directory, safeKey(this.#options.createId()).slice(0, 24));
    await mkdir(path, { recursive: false });
    return path;
  }
  /** Require canonical containment and the exact staging-directory shape before deleting scratch data. */
  async #removeScratch(path: string): Promise<void> {
    await canonicalWithin(this.#options.stateRoot, path);
    if (relative(this.#options.stateRoot, path).split(sep).length !== 3 || dirname(path).split(sep).at(-1) !== "staging") fail("PROJECT_GIT_CLEANUP_SCOPE_INVALID");
    // A bounded stop that did not observe close is still an owned process. Keep
    // its private files for reconciliation; neither cleanup nor a later command
    // may assume that killing the child proved termination.
    await this.#removeAfterGitClose(path, true, true);
  }
  /** Match only paths a still-owned child can use, including a containing cleanup directory. */
  #hasActiveGitProcess(path: string): boolean {
    return [...this.#activeGitProcesses].some(([scope, children]) => children.size > 0 &&
      (isWithin(path, scope) || isWithin(scope, path)));
  }
  /** Cleanup on a failed operation preserves its original error; an explicit removal reports the pending stop. */
  async #removeAfterGitClose(path: string, recursive: boolean, preserveActive = false): Promise<void> {
    if (this.#hasActiveGitProcess(path)) {
      if (preserveActive) return;
      throw new ProjectGitWorkspaceError("PROJECT_GIT_STOP_UNCONFIRMED", undefined, false);
    }
    await rm(path, { recursive, force: true });
  }
  /** Sync then publish bounded metadata with a no-replace hard link, accepting an existing value only when its serialized content agrees. */
  async #immutableJson(path: string, value: object): Promise<void> {
    const encoded = Buffer.from(`${JSON.stringify(value)}\n`);
    if (encoded.length > MAX_METADATA_BYTES) fail("PROJECT_GIT_METADATA_LIMIT");
    await canonicalWithin(this.#options.stateRoot, dirname(path));
    const existing = await readJsonIfPresent(path);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(value)) fail("PROJECT_GIT_METADATA_CONFLICT");
      return;
    }
    const temporary = `${path}.${safeKey(this.#options.createId())}.pending`;
    await durableWrite(temporary, encoded, true);
    try {
      // Atomic no-replace publication. The temporary service-owned metadata
      // link is removed below, leaving the published receipt with one name.
      await link(temporary, path).catch(async (error: unknown) => {
        if (objectError(error)?.code !== "EEXIST") throw error;
        if (JSON.stringify(await readJsonIfPresent(path)) !== JSON.stringify(value)) fail("PROJECT_GIT_METADATA_CONFLICT");
      });
    } finally { await rm(temporary, { force: true }); }
  }
  /**
   * ADR-353: the repository identity and integration commit an archive records. The code itself travels through Git:
   * the human pushes the integration branch and clones or pulls it on the other machine.
   */
  async describeProjectRepository(projectId: string): Promise<ProjectRepositoryFacts> {
    const binding = await this.#requireBinding(projectId);
    const currentCommit = await this.#head(binding);
    return { repositoryId: binding.repositoryId, repositoryGeneration: 1, integrationRef: binding.integrationRef,
      initialCommit: binding.initialCommit, currentCommit, objectFormat: binding.initialCommit.length === 64 ? "sha256" : "sha1" };
  }

  /**
   * ADR-353: bind an arriving project to the human's own Git checkout of its code, keeping the archived repository
   * identity. The checkout's integration branch must hold the archived initial and current commits; its objects are
   * copied into private custody as when a Git folder is opened, and the checkout itself is never changed.
   */
  async adoptProjectRepository(input: AdoptProjectRepository): Promise<ProjectGitWorkspaceBinding> {
    identifier(input.projectId);
    const facts = parseProjectRepositoryFacts(input.facts);
    identifier(facts.repositoryId);
    if (!/^[a-f0-9]{64}$/u.test(input.restoreDigest)) fail("PROJECT_GIT_ARCHIVE_INVALID");
    return this.#exclusive(`prepare:${input.projectId}`, async () => {
      const projectState = this.#projectState(input.projectId);
      const repositoryPath = join(projectState, "repository.git");
      if (await exists(join(projectState, "binding.json")) || await exists(repositoryPath)) fail("PROJECT_GIT_ARCHIVE_TARGET_PRESENT");
      const sourceRoot = await canonicalDirectory(absolute(input.sourceRoot)).catch(sourceUnavailable);
      const stateRoot = await canonicalLocation(this.#options.stateRoot);
      const managedRoot = await canonicalLocation(this.#options.workspaceRoot);
      if (isWithin(sourceRoot, stateRoot) || isWithin(stateRoot, sourceRoot) ||
        isWithin(sourceRoot, managedRoot) || isWithin(managedRoot, sourceRoot)) fail("PROJECT_GIT_WORKSPACE_OVERLAP");
      if (!await exists(join(sourceRoot, ".git"))) fail("PROJECT_GIT_ARCHIVE_NOT_GIT");
      const source = await resolveSourceGit(sourceRoot, false, facts.integrationRef).catch((error: unknown) => {
        if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_SOURCE_HEAD_MISSING") fail("PROJECT_GIT_ARCHIVE_BRANCH_MISSING");
        return sourceUnavailable(error);
      });
      if (source.commit.length !== facts.currentCommit.length) fail("PROJECT_GIT_ARCHIVE_COMMIT_MISSING");
      const setupInspection = await this.inspectWorkspace(sourceRoot, true, false);
      requireGitDirectoryPath(repositoryPath);
      requireGitDirectoryPath(join(projectState, "staging", "0".repeat(24)));
      requireTaskWorkspacePath(join(sourceRoot, ".orchestra", "workspaces", "@" + "0".repeat(19), "repository"));
      await this.#ensureState();
      const fresh = !await exists(projectState);
      let bound = false;
      try {
        const scratch = await this.#scratch(input.projectId);
        try {
          await this.#initialize(scratch, source.commit.length, true);
          await copyObjects(source.commonDirectory, scratch, false, this.#bounds());
          await this.#requireCommit(scratch, source.commit);
          for (const commit of [facts.initialCommit, facts.currentCommit]) {
            const present = await this.#command(scratch, ["cat-file", "-e", `${commit}^{commit}`]);
            if (present.code !== 0 || !await this.#ancestor(scratch, commit, source.commit)) fail("PROJECT_GIT_ARCHIVE_COMMIT_MISSING");
          }
          const upstream: StoredUpstream = { projectId: input.projectId, repositoryId: facts.repositoryId,
            repositoryGeneration: facts.repositoryGeneration, sourceRoot, commonDirectory: source.commonDirectory };
          await this.#sourceIdentity(upstream);
          await this.#initialize(repositoryPath, source.commit.length, true);
          await this.#transfer(scratch, repositoryPath, [source.commit]);
          await this.#git(repositoryPath, ["update-ref", facts.integrationRef, source.commit, zeroSha(source.commit)]);
          await this.#git(repositoryPath, ["symbolic-ref", "HEAD", facts.integrationRef]);
          const binding: StoredBinding = {
            projectId: input.projectId, repositoryId: facts.repositoryId, repositoryGeneration: facts.repositoryGeneration,
            mode: "selected", sourceKind: "git", repositoryPath: await canonicalDirectory(repositoryPath), workspaceRoot: sourceRoot,
            integrationRef: facts.integrationRef, initialCommit: facts.initialCommit, currentCommit: source.commit,
            requestDigest: input.restoreDigest, setupInspection,
          };
          await this.#immutableJson(join(projectState, "upstream.json"), upstream);
          await this.#immutableJson(join(projectState, "binding.json"), binding);
          bound = true;
          return publicBinding(binding);
        } finally {
          await this.#removeScratch(scratch);
        }
      } finally {
        // Remove failed custody only after every child using that exact scope
        // has closed. A bounded unconfirmed stop retains it for reconciliation.
        if (!bound) {
          await this.#removeAfterGitClose(repositoryPath, true, true);
          await this.#removeAfterGitClose(join(projectState, "upstream.json"), false, true);
          if (fresh) await this.#removeAfterGitClose(projectState, true, true);
        }
      }
    });
  }

  /** ADR-353: remove an unfinished import's private custody; the human's folder and any other binding are never touched. */
  async discardRestoredProject(projectId: string, restoreDigest: string): Promise<void> {
    identifier(projectId);
    return this.#exclusive(`prepare:${projectId}`, async () => {
      const projectState = this.#projectState(projectId);
      const stored = await readJsonIfPresent(join(projectState, "binding.json"));
      if (stored !== undefined && (object(stored)["requestDigest"] !== restoreDigest || object(stored)["projectId"] !== projectId)) {
        fail("PROJECT_GIT_ARCHIVE_DISCARD_REFUSED");
      }
      await this.#removeAfterGitClose(projectState, true);
    });
  }

  /** Serialize operations sharing a key within this instance; rejected predecessors do not poison later deliveries. */
  async #exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    // Contention within this service is scheduling, not a repository conflict.
    // Each action re-reads its fences after the preceding operation settles.
    const previous = this.#operations.get(key);
    const operation = (previous ?? Promise.resolve()).catch(() => undefined).then(() => this.#withCheckoutUse(action));
    this.#operations.set(key, operation);
    try { return await operation; } finally {
      if (this.#operations.get(key) === operation) this.#operations.delete(key);
    }
  }
  /** Decode successful Git stdout as strict UTF-8 and trim surrounding whitespace. */
  async #text(repository: string, args: readonly string[], input?: Buffer, signal?: AbortSignal): Promise<string> {
    return utf8(await this.#git(repository, args, input, MAX_METADATA_BYTES, signal)).trim();
  }
  /** Require a successful bounded Git invocation and return its stdout bytes. */
  async #git(repository: string, args: readonly string[], input?: Buffer, maximum = MAX_METADATA_BYTES, signal?: AbortSignal): Promise<Buffer> {
    const result = await this.#command(repository, args, input, maximum, false, undefined, undefined, signal);
    if (result.code !== 0) fail("PROJECT_GIT_OPERATION_FAILED");
    return result.stdout;
  }
  /** Launch hardened Git outside agent-writable cwd, bound combined output and duration, and allow ambient config only for the fixed text-settings query. */
  #command(repository: string, args: readonly string[], input?: Buffer, maximum = MAX_METADATA_BYTES, readTextConfiguration = false, indexFile?: string, mergeTime?: string, signal?: AbortSignal): Promise<GitResult> {
    if (signal?.aborted) throw new ProjectGitWorkspaceError("PROJECT_GIT_OPERATION_CANCELLED");
    requireGitDirectoryPath(repository);
    const scopes = new Set([repository, ...(indexFile === undefined ? [] : [dirname(indexFile)])]);
    for (let index = 0; index < args.length; index += 1) {
      const argument = args[index]!;
      if (argument === "--") break;
      if (argument === "--git-dir" || argument === "--work-tree") scopes.add(resolve(repository, args[++index]!));
      else if (argument.startsWith("--git-dir=") || argument.startsWith("--work-tree=")) scopes.add(resolve(repository, argument.slice(argument.indexOf("=") + 1)));
    }
    if ([...scopes].some(scope => [...this.#unconfirmedGitScopes].some(pending =>
      isWithin(scope, pending) || isWithin(pending, scope)))) throw new ProjectGitWorkspaceError("PROJECT_GIT_STOP_UNCONFIRMED", undefined, false);
    const parentEnvironment = this.#options.parentEnvironment ?? process.env;
    const environment = hardenedGitEnvironment(parentEnvironment);
    if (readTextConfiguration) {
      // This exception is exclusive to a fixed read-only query. File operations
      // cannot opt into source/ambient config through this path.
      if (args.length !== 9 || args[0] !== "--git-dir" || args[2] !== "--work-tree" || args[4] !== "config" ||
        args[5] !== "--includes" || args[6] !== "--null" || args[7] !== "--get-regexp" || args[8] !== TEXT_CONFIGURATION_QUERY) {
        fail("PROJECT_GIT_CONFIGURATION_INVALID");
      }
      const configurationEnvironment = new Map(Object.entries(parentEnvironment).map(([key, value]) => [key.toUpperCase(), value]));
      for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]) {
        const value = configurationEnvironment.get(key);
        if (value === undefined) delete environment[key];
        else environment[key] = value;
      }
    }
    const instant = timestamp(mergeTime ?? this.#options.now());
    const author = mergeTime === undefined ? "Orchestra Source Import" : "Orchestra";
    // Resolve Git from the trusted host directory, never imported project data.
    const launch = this.#options.spawnGit ?? ((executable, arguments_, options) => spawn(executable, [...arguments_], options));
    let child: ChildProcessWithoutNullStreams;
    try { child = launch(this.#options.gitExecutable ?? "git", hardenedGitArguments(["-C", repository, ...args]), {
        cwd: dirname(process.execPath), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
        env: { ...environment, ...(indexFile === undefined ? {} : { GIT_INDEX_FILE: indexFile }), GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: "source-import@orchestra.invalid",
          GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: "source-import@orchestra.invalid",
          GIT_AUTHOR_DATE: instant, GIT_COMMITTER_DATE: instant },
    }); } catch { return Promise.reject(new ProjectGitWorkspaceError("PROJECT_GIT_UNAVAILABLE", undefined, true)); }
    for (const scope of scopes) {
      const children = this.#activeGitProcesses.get(scope) ?? new Set<ChildProcessWithoutNullStreams>();
      children.add(child); this.#activeGitProcesses.set(scope, children);
    }
    return observeOwnedGitCommand({ child, ...(input === undefined ? {} : { input }), maximum,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: limitAmount(this.#options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "gitOperationSeconds"),
      stopTimeoutMs: limitAmount(this.#options.limits ?? DEFAULT_ADJUSTABLE_LIMITS, "runtimeStopSeconds"),
      ...(this.#options.schedule === undefined ? {} : { schedule: this.#options.schedule }),
      ...(this.#options.unschedule === undefined ? {} : { unschedule: this.#options.unschedule }),
      onUnconfirmed: () => { for (const scope of scopes) this.#unconfirmedGitScopes.add(scope); },
      onClose: () => {
        for (const scope of scopes) {
          const children = this.#activeGitProcesses.get(scope)!;
          children.delete(child);
          if (children.size === 0) { this.#activeGitProcesses.delete(scope); this.#unconfirmedGitScopes.delete(scope); }
        }
      },
    });
  }
}

/** Observe one already-owned child. A failed command releases its caller only
 * after close, or a bounded unconfirmed stop that must retain its workspace. */
export function observeOwnedGitCommand(options: {
  readonly child: ChildProcessWithoutNullStreams;
  readonly input?: Buffer;
  readonly maximum: number;
  readonly timeoutMs: number;
  readonly stopTimeoutMs: number;
  readonly signal?: AbortSignal;
  readonly schedule?: (callback: () => void, delayMs: number) => unknown;
  readonly unschedule?: (handle: unknown) => void;
  readonly onUnconfirmed: () => void;
  readonly onClose: () => void;
}): Promise<GitResult> {
    const { child, input, maximum } = options;
    return new Promise((accept, reject) => {
      const output: Buffer[] = [];
      const schedule = options.schedule ?? ((callback: () => void, delay: number) => setTimeout(callback, delay));
      const unschedule = options.unschedule ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
      let total = 0;
      let settled = false;
      let failureCode: string | undefined;
      let terminationTimer: unknown;

      const finish = (action: () => void): void => {
        if (!settled) { settled = true; options.signal?.removeEventListener("abort", cancel); unschedule(timer); if (terminationTimer !== undefined) unschedule(terminationTimer); action(); }
      };

      const abort = (code: string, terminate = true): void => {
        if (settled || failureCode !== undefined) return;
        failureCode = code; unschedule(timer); output.length = 0;
        // ADR-327: use the existing native stop-confirmation budget. Expiry
        // returns the original failure while retaining the unconfirmed scope.
        terminationTimer = schedule(() => {
          options.onUnconfirmed();
          finish(() => reject(new ProjectGitWorkspaceError(code, undefined, false)));
        }, options.stopTimeoutMs);
        if (terminate) { try { child.kill(); } catch { /* close or the stop deadline decides the outcome */ } }
      };
      const cancel = () => abort("PROJECT_GIT_OPERATION_CANCELLED");
      // ADR-327: one minute by default; the human sets gitOperationSeconds.
      const timer = schedule(() => abort("PROJECT_GIT_OPERATION_TIMEOUT"), options.timeoutMs);
      child.stdout.on("data", (bytes: Buffer) => { if (settled || failureCode !== undefined) return;
        total += bytes.length; if (total > maximum) abort("PROJECT_GIT_OPERATION_LIMIT"); else output.push(Buffer.from(bytes)); });
      child.stderr.on("data", (bytes: Buffer) => { if (settled || failureCode !== undefined) return;
        total += bytes.length; if (total > maximum) abort("PROJECT_GIT_OPERATION_LIMIT"); });
      child.once("error", () => abort("PROJECT_GIT_UNAVAILABLE", false));
      child.once("close", (code) => {
        options.onClose();
        finish(() => failureCode === undefined ? accept({ code: code ?? -1, stdout: Buffer.concat(output) })
          : reject(new ProjectGitWorkspaceError(failureCode, undefined, true)));
      });
      child.stdin.on("error", () => undefined);
      options.signal?.addEventListener("abort", cancel, { once: true });
      // A supplied launcher may synchronously abort before this observer owns its listeners.
      if (options.signal?.aborted) cancel();
      child.stdin.end(input);
    });
}

/** Parse only merge-tree's NUL-delimited tree/path section; human-readable diagnostics never become repair metadata. */
function mergeConflictContext(output: Buffer, targetRef: string, targetCommit: string, candidateCommit: string): ProjectGitMergeConflict | undefined {
  const treeEnd = output.indexOf(0);
  if (treeEnd < 0) return undefined;
  const decode = (bytes: Buffer): string | undefined => { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; } };
  if (!SHA.test(decode(output.subarray(0, treeEnd)) ?? "")) return undefined;
  const paths: string[] = [], seen = new Set<string>();
  let ended = false, truncated = false;
  // Reserve the truncation marker before adding paths, so crossing this stored-record envelope never fails the merge command.
  const base = { targetRef, targetCommit, candidateCommit, conflictingPaths: paths, pathsTruncated: true };
  let bytes = Buffer.byteLength(JSON.stringify(base));
  for (let cursor = treeEnd + 1; cursor < output.length;) {
    const end = output.indexOf(0, cursor);
    if (end < 0) return undefined;
    if (end === cursor) { ended = true; break; }
    const start = cursor; cursor = end + 1;
    if (truncated) continue;
    const path = decode(output.subarray(start, end));
    if (path === undefined) return undefined;
    if (seen.has(path)) continue;
    if (parseProjectGitMergeConflict({ ...base, conflictingPaths: [path] }) === undefined) return undefined;
    const added = Buffer.byteLength(JSON.stringify(path)) + (paths.length === 0 ? 0 : 1);
    if (bytes + added > PROJECT_GIT_MERGE_CONFLICT_BYTES) { truncated = true; continue; }
    bytes += added; paths.push(path); seen.add(path);
  }
  if (!ended) return undefined;
  return parseProjectGitMergeConflict({ targetRef, targetCommit, candidateCommit, conflictingPaths: paths,
    ...(truncated ? { pathsTruncated: true } : {}) });
}

/** Require valid identity fields, a positive safe fence and a domain-valid Task Git contract. */
function validateAttemptInput(input: AllocateProjectGitWorkspace): void {
  for (const id of [input.projectId, input.workItemId, input.agentId, input.attemptId]) identifier(id);
  if (!Number.isSafeInteger(input.fence) || input.fence < 1) fail("PROJECT_GIT_FENCE_INVALID");
  parseTaskGitContract(input.git);
}

/** Require exact Task, owner, attempt, fence and normalized Git contract equality. */
function requireAttempt(attempt: StoredAttempt, input: AllocateProjectGitWorkspace): void {
  if (attempt.projectId !== input.projectId || attempt.workItemId !== input.workItemId || attempt.agentId !== input.agentId ||
    attempt.attemptId !== input.attemptId || attempt.fence !== input.fence ||
    !isDeepStrictEqual(parseTaskGitContract(attempt.git), parseTaskGitContract(input.git))) fail("PROJECT_GIT_ATTEMPT_FENCE_MISMATCH");
}

/** Fence an operation to the binding’s repository identity and generation. */
function requireRepository(binding: ProjectGitWorkspaceBinding, coordinate: { repositoryId: string; repositoryGeneration: number }): void {
  if (binding.repositoryId !== coordinate.repositoryId || binding.repositoryGeneration !== coordinate.repositoryGeneration) fail("PROJECT_GIT_REPOSITORY_MISMATCH");
}

/** Remove the internal idempotency digest from the public repository binding. */
function publicBinding(value: StoredBinding): ProjectGitWorkspaceBinding { const { requestDigest: _, ...binding } = value; return binding; }

/** Return a shallow copy of the attempt custody record. */
function publicAttempt(value: StoredAttempt): ProjectGitWorkspaceAttempt { return { ...value }; }

/** Short deterministic coordinates avoid leaking Task text into a ref name. */
function workBranch(projectId: string, workItemId: string): string {
  return `orchestra/work-${physicalKey(projectId)}-${physicalKey(workItemId)}`;
}

/** Derive an immutable candidate ref from its full identifier hash. */
function candidateRef(id: string): string { return `refs/orchestra/candidates/${safeKey(id)}`; }

/** Report the requested previous target and observed applied commit without implying a remote push. */
function publication(status: "applied" | "alreadyApplied", input: { projectId: string; candidateId: string; targetRef: string; expectedTargetCommit: string }, commit: string): ProjectGitPublishReceipt {
  return { status, projectId: input.projectId, candidateId: input.candidateId, targetRef: input.targetRef, previousCommit: input.expectedTargetCommit, commitSha: commit };
}

/** Return the actual target commit alongside the rejected publication expectation. */
function conflictReceipt(input: { projectId: string; candidateId: string; targetRef: string; expectedTargetCommit: string }, actualTargetCommit: string): ProjectGitPublishReceipt {
  return { status: "conflict", ...input, actualTargetCommit };
}

/** ADR-343: the receipt of one request's undo commit. */
function revertReceipt(status: "applied" | "alreadyApplied", input: ProjectGitRevertOperation, commitSha: string,
  revertedCommits: readonly string[]): ProjectGitRevertReceipt {
  return { status, projectId: input.projectId, targetRef: input.targetRef, previousCommit: input.expectedTargetCommit, commitSha,
    revertedCommits: [...revertedCommits] };
}

/** ADR-343: the branch moved since the human asked; nothing was changed. */
function revertConflict(input: ProjectGitRevertOperation, actualTargetCommit: string): ProjectGitRevertReceipt {
  return { status: "conflict", projectId: input.projectId, targetRef: input.targetRef, expectedTargetCommit: input.expectedTargetCommit,
    actualTargetCommit };
}

/** Validate stored candidate identity, Git contract, object IDs, branch, changed paths and seal timestamp. */
function validateCandidate(value: unknown): ProjectGitCommitCandidate {
  const candidate = object(value) as unknown as ProjectGitCommitCandidate;
  validateAttemptInput(candidate);
  identifier(candidate.candidateId); identifier(candidate.repositoryId);
  if (candidate.repositoryGeneration !== candidate.git.repositoryGeneration || candidate.repositoryId !== candidate.git.repositoryId ||
    // ADR-440: physical shared custody can outlive its authored label.
    (candidate.sharedCheckoutBase !== undefined && candidate.sharedCheckoutBase !== true) ||
    (candidate.git.sharedCheckout === undefined && candidate.sharedCheckoutBase !== true
      ? candidate.baseCommit !== candidate.git.baseCommit : !SHA.test(candidate.baseCommit)) ||
    !SHA.test(candidate.commitSha) || !SHA.test(candidate.treeSha) ||
    !isLocalGitBranchName(candidate.branch) ||
    !Array.isArray(candidate.changedPaths)) fail("PROJECT_GIT_CANDIDATE_METADATA_INVALID");
  for (const path of candidate.changedPaths) safeProductPath(path);
  timestamp(candidate.sealedAt);
  return candidate;
}

/** Reconcile NUL-delimited status and numstat streams, including rename pairs and binary counts, rejecting unmatched paths. */
function parseCandidateChanges(names: Buffer, counts: Buffer, bounds: CheckoutBounds = DEFAULT_CHECKOUT_BOUNDS): readonly ProjectGitFileChange[] {

  const tokens = (bytes: Buffer): string[] => {
    const value = utf8(bytes);
    if (value !== "" && !value.endsWith("\0")) fail("PROJECT_GIT_CHANGESET_INVALID");
    return value === "" ? [] : value.slice(0, -1).split("\0");
  };
  const statuses = new Map<string, Pick<ProjectGitFileChange, "path" | "previousPath" | "status">>();
  const namesList = tokens(names);
  for (let index = 0; index < namesList.length;) {
    const code = namesList[index++]!;
    const first = safeProductPath(namesList[index++]!);
    const status = code === "A" ? "added" : code === "M" ? "modified" : code === "D" ? "deleted" : code === "T" ? "typeChanged" : /^R\d{1,3}$/u.test(code) ? "renamed" : undefined;
    if (status === undefined) fail("PROJECT_GIT_CHANGESET_INVALID");
    const path = status === "renamed" ? safeProductPath(namesList[index++]!) : first;
    if (statuses.has(path)) fail("PROJECT_GIT_CHANGESET_INVALID");
    statuses.set(path, { path, status, ...(status === "renamed" ? { previousPath: first } : {}) });
    if (statuses.size > bounds.files) fail("PROJECT_GIT_CHANGESET_LIMIT");
  }
  const files: ProjectGitFileChange[] = [];
  const countList = tokens(counts);
  for (let index = 0; index < countList.length;) {
    const row = /^(\d+|-)\t(\d+|-)\t(.*)$/u.exec(countList[index++]!);
    if (row === null) fail("PROJECT_GIT_CHANGESET_INVALID");
    const previousPath = row[3] === "" ? safeProductPath(countList[index++]!) : undefined;
    const path = safeProductPath(previousPath === undefined ? row[3]! : countList[index++]!);
    const status = statuses.get(path);
    if (status === undefined || status.previousPath !== previousPath) fail("PROJECT_GIT_CHANGESET_INVALID");
    const binary = row[1] === "-" && row[2] === "-";
    const additions = binary ? null : Number(row[1]);
    const deletions = binary ? null : Number(row[2]);
    if (!binary && (![additions, deletions].every((value) => Number.isSafeInteger(value) && value! >= 0))) fail("PROJECT_GIT_CHANGESET_INVALID");
    files.push({ ...status, additions, deletions, binary });
    statuses.delete(path);
  }
  if (statuses.size !== 0) fail("PROJECT_GIT_CHANGESET_INVALID");
  return files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

/** Decode bounded Git output; only snapshot/rendering callers impose a captured-file count. */
function parseTree(bytes: Buffer, allowDirectories: boolean, bounds?: CheckoutBounds): TreeFile[] {
  const rows = utf8(bytes).split("\0").filter(Boolean);
  if (bounds !== undefined && rows.length > bounds.files) fail("PROJECT_GIT_TREE_LIMIT");
  return rows.map((row) => {
    const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40,64}) +([0-9]+|-)\t(.+)$/u.exec(row);
    if (match === null || !SHA.test(match[3]!) ||
      !(["100644", "100755"].includes(match[1]!) || (allowDirectories && match[1] === "040000" && match[2] === "tree"))) {
      fail("PROJECT_GIT_LINK_OR_SUBMODULE_FORBIDDEN");
    }
    const sizeBytes = match[4] === "-" ? 0 : Number(match[4]);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) fail("PROJECT_GIT_TREE_INVALID");
    return { path: match[5]!, objectId: match[3]!, mode: match[1]!, sizeBytes };
  });
}

/** Require portable relative product paths while excluding private names, device names and unsupported separators. */
function safeProductPath(value: string, kind: "file" | "directory" = "file"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 ||
    /[\x00-\x1f\x7f\\:<>"|?*]/u.test(value) || value.startsWith("/")) fail("PROJECT_GIT_PATH_INVALID");
  // Tracked repository skill documents are source, not a native runtime profile.
  // Only this exact root-relative shape and its tree-navigation ancestors are
  // admitted; source-only import still omits private directories wholesale.
  const repositorySkillSource = isRepositorySkillSourcePath(value, kind);
  for (const piece of value.split("/")) {
    if (piece === "" || piece === "." || piece === ".." || piece.length > 255 || /[. ]$/u.test(piece) ||
      /^(?:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(piece)) fail("PROJECT_GIT_PATH_INVALID");
    if (PRIVATE_DIRECTORIES.has(piece.toLowerCase()) &&
      !(piece === ".claude" && repositorySkillSource)) fail("PROJECT_GIT_PRIVATE_PATH_FORBIDDEN");
  }
  if (PRIVATE_PATH.test(value)) fail("PROJECT_GIT_PRIVATE_PATH_FORBIDDEN");
  return value;
}

/** Admit only the exact tracked Claude skill-file shape and the directories needed to browse it. */
function isRepositorySkillSourcePath(value: string, kind: "file" | "directory"): boolean {
  if (kind === "directory" && (value === ".claude" || value === ".claude/skills")) return true;
  const pieces = value.split("/");
  if (pieces[0] !== ".claude" || pieces[1] !== "skills" ||
    pieces[2] === undefined || pieces[2].length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(pieces[2])) return false;
  return kind === "directory" ? pieces.length === 3 : pieces.length === 4 && pieces[3] === "SKILL.md";
}

/** Read Git directory pointers and loose/packed refs without running source configuration, rejecting unsupported alternate, shallow or replacement history. */
async function resolveSourceGit(root: string, requireAttemptBranch = false, selectedSourceRef?: string): Promise<{
  commonDirectory: string; gitDirectory: string; commit: string; branch?: string;
}> {
  const entry = join(root, ".git");
  const metadata = await lstat(entry).catch(() => { fail("PROJECT_GIT_SOURCE_REPOSITORY_MISSING"); });
  if (metadata.isSymbolicLink()) fail("PROJECT_GIT_SOURCE_LINK_FORBIDDEN");
  let gitDirectory: string;
  if (metadata.isDirectory()) gitDirectory = await canonicalDirectory(entry);
  else if (metadata.isFile()) {
    const link = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(utf8(await boundedRead(entry, 4096)));
    if (link === null) fail("PROJECT_GIT_SOURCE_LINK_INVALID");
    gitDirectory = await canonicalDirectory(resolve(root, link[1]!));
  } else fail("PROJECT_GIT_SOURCE_INVALID");
  const common = await optionalText(join(gitDirectory, "commondir"), 4096);
  const commonDirectory = common === undefined ? gitDirectory : await canonicalDirectory(resolve(gitDirectory, common.trim()));
  for (const privateState of ["objects/info/alternates", "objects/info/http-alternates", "info/grafts", "shallow"]) {
    if (await exists(join(commonDirectory, ...privateState.split("/")))) fail("PROJECT_GIT_SOURCE_HISTORY_UNSUPPORTED");
  }
  if ((await directoryEntriesIfPresent(join(commonDirectory, "refs", "replace"))).length > 0) fail("PROJECT_GIT_SOURCE_HISTORY_UNSUPPORTED");
  const head = selectedSourceRef === undefined ? (await optionalText(join(gitDirectory, "HEAD"), 4096))?.trim() : `ref: ${sourceRef(selectedSourceRef)}`;
  if (head === undefined) fail("PROJECT_GIT_SOURCE_HEAD_MISSING");
  if (requireAttemptBranch && !head.startsWith("ref: refs/heads/")) fail("PROJECT_GIT_ATTEMPT_BRANCH_REQUIRED");
  if (SHA.test(head)) return { commonDirectory, gitDirectory, commit: head };
  const reference = head.startsWith("ref: ") ? head.slice(5) : "";
  if (reference.startsWith("refs/heads/") ? !isLocalGitBranchName(reference.slice("refs/heads/".length)) :
    requireAttemptBranch || !/^refs\/(?:tags|remotes)\/[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(reference) || reference.includes("..") || reference.split("/").some((piece) => piece === "" || piece.endsWith(".lock"))) {
    fail("PROJECT_GIT_SOURCE_HEAD_INVALID");
  }
  const loose = await optionalText(join(commonDirectory, ...reference.split("/")), 4096);
  let commit = loose?.trim();
  if (commit === undefined) {
    const packed = await optionalText(join(commonDirectory, "packed-refs"), MAX_METADATA_BYTES);
    commit = packed?.split(/\r?\n/u).find((line) => line.endsWith(` ${reference}`))?.split(" ")[0];
  }
  if (commit === undefined || !SHA.test(commit)) fail("PROJECT_GIT_SOURCE_HEAD_MISSING");
  return { commonDirectory, gitDirectory, commit,
    ...(reference.startsWith("refs/heads/") ? { branch: reference.slice("refs/heads/".length) } : {}) };
}

/** Require a supported exact upstream ref spelling before reading its metadata. */
function sourceRef(value: string): string {
  if (!isProjectGitUpstreamRef(value)) fail("PROJECT_GIT_UPSTREAM_REF_INVALID");
  return value;
}

/** Derive the immutable custody ref for a particular imported-source receipt. */
function upstreamRef(receiptId: string): string { return `refs/orchestra/upstream/${safeKey(receiptId)}`; }

/** Read only loose/packed local refs. Symbolic remote HEAD is not an exact commit grant. */
async function sourceReferences(commonDirectory: string): Promise<{ readonly refs: readonly { readonly sourceRef: string; readonly commitSha: string }[]; readonly refsOmitted?: number }> {
  const refs = new Map<string, string>();

  const add = (name: string, commit: string): void => {
    sourceRef(name);
    if (!SHA.test(commit)) fail("PROJECT_GIT_UPSTREAM_REF_INVALID");
    refs.set(name, commit);
    if (refs.size > 10_000) fail("PROJECT_GIT_UPSTREAM_REF_LIMIT");
  };
  const packed = await optionalText(join(commonDirectory, "packed-refs"), MAX_METADATA_BYTES);
  for (const line of packed?.split(/\r?\n/u) ?? []) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const [commit, name] = line.split(" ");
    if (name?.startsWith("refs/heads/") || name?.startsWith("refs/remotes/")) add(name, commit!);
  }
  let visited = 0;

  /** Read bounded loose branch/remote refs, reject links and remove symbolic refs from the exact-commit discovery index. */
  async function visit(directory: string, prefix: string, depth: number): Promise<void> {
    if (depth > 32) fail("PROJECT_GIT_UPSTREAM_REF_LIMIT");
    for (const name of await directoryEntriesIfPresent(directory)) {
      if (++visited > 20_000) fail("PROJECT_GIT_UPSTREAM_REF_LIMIT");
      const path = join(directory, name); const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) fail("PROJECT_GIT_SOURCE_LINK_FORBIDDEN");
      const ref = `${prefix}/${name}`;
      if (metadata.isDirectory()) { sourceRef(ref); await visit(path, ref, depth + 1); }
      else if (metadata.isFile()) {

        const value = (await optionalText(path, 4096))?.trim();
        if (value?.startsWith("ref: ")) { refs.delete(ref); continue; }
        add(ref, value ?? "");
      } else fail("PROJECT_GIT_UPSTREAM_REF_INVALID");
    }
  }
  await visit(join(commonDirectory, "refs", "heads"), "refs/heads", 0);
  await visit(join(commonDirectory, "refs", "remotes"), "refs/remotes", 0);
  // A namespace-fair bounded discovery index, not a preferred integration ref.
  // Shallow named branches remain discoverable in repositories with hundreds of
  // feature refs. Exact omitted counts prevent a bounded view claiming absence.
  const ordered = [...refs].sort(([left], [right]) => left.split("/").length - right.split("/").length ||
    (left < right ? -1 : left > right ? 1 : 0));
  const heads = ordered.filter(([name]) => name.startsWith("refs/heads/"));
  const remotes = ordered.filter(([name]) => name.startsWith("refs/remotes/"));
  const selected: { sourceRef: string; commitSha: string }[] = [];
  for (let index = 0; index < Math.max(heads.length, remotes.length); index += 1) {
    for (const [sourceRef, commitSha] of [heads[index], remotes[index]].filter((entry): entry is [string, string] => entry !== undefined)) {
      const next = { sourceRef, commitSha };
      if (selected.length >= 100 || Buffer.byteLength(JSON.stringify(JSON.stringify([...selected, next]))) > 8 * 1024) {
        return { refs: selected, refsOmitted: refs.size - selected.length };
      }
      selected.push(next);
    }
  }
  return { refs: selected };
}

/** Retain regular objects without following links; only physically copied bytes consume the transfer budget. */
async function copyObjects(sourceGit: string, targetGit: string, preserveExisting = false,
  bounds: CheckoutBounds = DEFAULT_CHECKOUT_BOUNDS, shareImmutable = false, contentAddressedOnly = false): Promise<void> {
  const source = await canonicalDirectory(join(sourceGit, "objects"));
  const target = join(targetGit, "objects");
  let total = 0; let count = 0;

  /** Walk portable object names and retain immutable links or separately budgeted physical copies. */
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      if (!/^[A-Za-z0-9._-]+$/u.test(name)) fail("PROJECT_GIT_OBJECT_PATH_INVALID");
      const path = join(directory, name);
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) fail("PROJECT_GIT_OBJECT_LINK_FORBIDDEN");
      const suffix = relative(source, path);
      const destination = join(target, suffix);
      if (metadata.isDirectory()) { await ensureDirectory(target, destination); await visit(path); }
      else if (metadata.isFile()) {
        // Fixed-name commit graphs, multi-pack indexes and cache files are mutable. Durable native
        // custody retains only content-addressed loose objects and exact pack/index pairs.
        const objectPath = suffix.split(sep).join("/");
        if (contentAddressedOnly && !/^(?:[a-f0-9]{2}\/(?:[a-f0-9]{38}|[a-f0-9]{62})|pack\/pack-(?:[a-f0-9]{40}|[a-f0-9]{64})\.(?:pack|idx))$/u.test(objectPath)) continue;
        await ensureDirectory(target, dirname(destination));
        const copy = async (exclusive: boolean) => {
          const nextTotal = total + metadata.size, nextCount = count + 1;
          if (nextTotal > bounds.historyBytes || nextCount > 100_000) {
            // An identical concurrent arrival costs no physical copy budget, even after a link fallback.
            if (exclusive && preserveExisting && await exists(destination)) {
              if (!await sameRegularFileContents(destination, path)) fail("PROJECT_GIT_OBJECT_CONFLICT");
              return;
            }
            fail("PROJECT_GIT_HISTORY_LIMIT");
          }
          try { await copyFile(path, destination, exclusive ? fsConstants.COPYFILE_EXCL : 0); }
          catch (error) {
            if (!exclusive || !preserveExisting || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            if (!await sameRegularFileContents(destination, path)) fail("PROJECT_GIT_OBJECT_CONFLICT");
            return;
          }
          total = nextTotal; count = nextCount;
        };
        if (preserveExisting && await exists(destination)) {
          if (!await sameRegularFileContents(destination, path)) fail("PROJECT_GIT_OBJECT_CONFLICT");
        } else if (shareImmutable) {
          // Git objects are immutable. Links copy no history bytes; a different filesystem or
          // unsupported link operation still pays the ordinary physical-copy budget.
          if (!await linkImmutableGitObject(path, destination, preserveExisting)) await copy(true);
        } else await copy(preserveExisting);
      } else fail("PROJECT_GIT_OBJECT_PATH_INVALID");
    }
  }
  await visit(source);
}

/** Retain a previously validated immutable source without overwriting a concurrent arrival. */
export async function linkImmutableGitObject(source: string, destination: string, preserveExisting = false): Promise<boolean> {
  try { await link(source, destination); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (preserveExisting && code === "EEXIST") {
      if (!await sameRegularFileContents(destination, source)) fail("PROJECT_GIT_OBJECT_CONFLICT");
      return true;
    }
    if (["EXDEV", "EPERM", "ENOTSUP"].includes(code ?? "")) return false;
    throw error;
  }
}
/** Import a bounded plain source tree, skipping private/dependency paths and links while rejecting recognized secret content. */
async function importFiles(source: string, target: string, bounds: CheckoutBounds = DEFAULT_CHECKOUT_BOUNDS): Promise<void> {
  let total = 0; let count = 0;

  /** Copy admitted regular source files exclusively, preserving executable mode and enforcing aggregate import limits. */
  async function visit(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const absolutePath = join(directory, name);
      const path = relative(source, absolutePath).split(sep).join("/");
      if (PRIVATE_DIRECTORIES.has(name.toLowerCase()) || IMPORT_EXCLUSIONS.has(name.toLowerCase()) || PRIVATE_PATH.test(path)) continue;
      safeProductPath(path);
      const metadata = await lstat(absolutePath);
      if (metadata.isSymbolicLink()) continue;
      if (metadata.isDirectory()) await visit(absolutePath);
      else if (metadata.isFile()) {
        total += metadata.size; count += 1;
        if (total > bounds.treeBytes || metadata.size > bounds.fileBytes || count > bounds.files) fail("PROJECT_GIT_TREE_LIMIT");
        const bytes = await boundedRead(absolutePath, bounds.fileBytes);
        if (PRIVATE_CONTENT.test(bytes.toString("utf8"))) fail("PROJECT_GIT_SECRET_MATERIAL");
        const destination = join(target, ...path.split("/"));
        await ensureDirectory(target, dirname(destination));
        await writeFile(destination, bytes, { flag: "wx", mode: metadata.mode & 0o111 ? 0o755 : 0o644 });
      }
    }
  }
  await visit(source);
}

/** Require Output to be either the ordinary checkout directory or a legacy exact managed mount. */
async function verifyOutputMount(workspace: string, allowedOutputRoot: string): Promise<void> {
  const target = await canonicalDirectory(absolute(allowedOutputRoot));
  const mount = join(workspace, "output");
  const metadata = await lstat(mount).catch(() => { fail("PROJECT_GIT_OUTPUT_MOUNT_INVALID"); });
  if (metadata.isSymbolicLink()) {
    if (isWithin(workspace, target) || isWithin(target, workspace) || await realpath(mount) !== target) {
      fail("PROJECT_GIT_OUTPUT_MOUNT_INVALID");
    }
    return;
  }
  const root = await canonicalDirectory(workspace);
  if (!metadata.isDirectory() || target !== await canonicalDirectory(mount) || relative(root, target) !== "output") {
    fail("PROJECT_GIT_OUTPUT_MOUNT_INVALID");
  }
}
/**
 * An inert, bounded view of the actual project folder, including uncommitted files. ADR-336: what
 * the view cannot show is left out of it rather than refusing the whole folder: a link, a name
 * Windows cannot hold, or anything but a file or folder is omitted; a file beyond the single-file
 * or checkout size, or whose text looks like a credential, is listed with its contents withheld.
 */
async function captureProjectFolder(root: string, ignored: ReadonlySet<string>, bounds: CheckoutBounds, mode: "paths" | "contents"): Promise<{
  revision: string; entries: ProjectGitTreeEntry[]; files: Map<string, Buffer>; withheld: Map<string, "large" | "credential">;
}> {
  await canonicalDirectory(root);
  const files = new Map<string, Buffer>(), entries: ProjectGitTreeEntry[] = [];
  const withheld = new Map<string, "large" | "credential">();
  const observations: { path: string; size: number; mtimeMs: number; ctimeMs: number; names?: string[] }[] = [];
  // The revision still hashes the same bytes. Tree and name lookups retain no bodies, even for readable files.
  const pathOnly = mode === "paths" ? Buffer.alloc(0) : undefined;
  let total = 0, totalBytes = 0;

  const names = async (directory: string) => (await readdir(directory)).filter((name) => {
    const path = relative(root, join(directory, name)).split(sep).join("/");
    return !ignored.has(path) && !ignored.has(`${path}/`) && !folderViewOmits(path, name);
  }).sort();

  /** Capture filtered directory names and bounded regular-file bodies, retaining metadata for a post-read change check. */
  async function visit(directory: string, parent: string): Promise<void> {
    const children = await names(directory), metadata = await lstat(directory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail("PROJECT_GIT_DIRECTORY_LINK_FORBIDDEN");
    observations.push({ path: directory, size: metadata.size, mtimeMs: metadata.mtimeMs, ctimeMs: metadata.ctimeMs, names: children });
    for (const name of children) {
      const path = parent === "" ? name : `${parent}/${name}`, local = join(directory, name), info = await lstat(local);
      if (++total > bounds.files * 2) fail("PROJECT_GIT_TREE_LIMIT");
      if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile()) || !isProductPath(path, info.isDirectory() ? "directory" : "file")) continue;
      if (info.isDirectory()) {
        entries.push({ path, kind: "directory", objectId: digest(`directory:${path}`), sizeBytes: 0 });
        await visit(local, path);
        continue;
      }
      observations.push({ path: local, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs });
      if (info.size > bounds.fileBytes || totalBytes + info.size > bounds.treeBytes) {
        withheld.set(path, "large");
        entries.push({ path, kind: "file", objectId: digest(`unread:${path}:${info.size}:${info.mtimeMs}`), sizeBytes: info.size });
        continue;
      }
      const bytes = await boundedRead(local, bounds.fileBytes);
      totalBytes += bytes.length;
      entries.push({ path, kind: "file", objectId: digest(bytes), sizeBytes: bytes.length });
      if (PRIVATE_CONTENT.test(bytes.toString("utf8"))) { withheld.set(path, "credential"); continue; }
      files.set(path, pathOnly ?? bytes);
      if (files.size > bounds.files) fail("PROJECT_GIT_TREE_LIMIT");
    }
  }
  await visit(root, "");
  for (const before of observations) {
    const after = await lstat(before.path);
    if (after.isSymbolicLink() || (before.names === undefined && (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)) ||
      (before.names !== undefined && JSON.stringify(before.names) !== JSON.stringify(await names(before.path)))) fail("PROJECT_GIT_WORKSPACE_CHANGED");
  }
  entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  // Withheld files are visible in the tree. Include only their names for path lookups, never their contents.
  if (pathOnly !== undefined) for (const path of withheld.keys()) files.set(path, pathOnly);
  return { revision: `folder:${digest(JSON.stringify(entries))}`, entries, files, withheld };
}

/** Whether the folder view leaves a name out by its own rules; Git's ignore rules are checked apart from these. */
function folderViewOmits(path: string, name: string): boolean {
  if ([".worktrees", ".coordination"].includes(name.toLowerCase())) return true;
  const skillSource = isRepositorySkillSourcePath(path, "directory") || isRepositorySkillSourcePath(path, "file");
  return !((!PRIVATE_DIRECTORIES.has(name.toLowerCase()) || (name === ".claude" && skillSource)) &&
    (!path.startsWith(".claude/") || skillSource) && !(name !== "output" && IMPORT_EXCLUSIONS.has(name.toLowerCase())) && !PRIVATE_PATH.test(path));
}

/** ADR-387: a current file's bytes, or nothing when it does not exist; a link or anything but a regular file is refused. */
async function currentFolderBytes(target: string, maximum: number): Promise<Buffer | undefined> {
  const info = await lstat(target).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
  if (info === undefined) return undefined;
  if (info.isSymbolicLink() || !info.isFile()) fail("PROJECT_GIT_FILE_REFUSED");
  return boundedRead(target, maximum);
}

/** ADR-387: create a file that must not exist yet, making its missing folders within the project folder. */
async function createFolderFile(root: string, path: string, content: Buffer): Promise<void> {
  const pieces = path.split("/");
  let cursor = root;
  for (const piece of pieces.slice(0, -1)) {
    cursor = join(cursor, piece);
    await mkdir(cursor).catch((error: unknown) => { if (objectError(error)?.code !== "EEXIST") throw folderWriteError(error); });
    const info = await lstat(cursor);
    if (info.isSymbolicLink() || !info.isDirectory()) fail("PROJECT_GIT_FILE_REFUSED");
  }
  const target = join(cursor, pieces.at(-1)!);
  const handle = await open(target, "wx", 0o666).catch((error: unknown) => {
    if (objectError(error)?.code === "EEXIST") fail("PROJECT_GIT_FILE_CHANGED");
    throw folderWriteError(error);
  });
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(target, { force: true });
    throw folderWriteError(error);
  }
  await handle.close();
}

/** ADR-387: replace a file atomically, keeping its mode, after one last look that it still holds the bytes the human opened. */
async function replaceFolderFile(target: string, content: Buffer, expectedSha256: string, maximum: number, id: string): Promise<void> {
  const mode = (await lstat(target)).mode & 0o777;
  const temporary = join(dirname(target), `.orchestra-save-${digest(id).slice(0, 16)}.tmp`);
  const handle = await open(temporary, "wx", mode).catch((error: unknown) => { throw folderWriteError(error); });
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally { await handle.close(); }
    // open() applies the umask; the saved file keeps the mode it had.
    await chmod(temporary, mode);
    const now = await currentFolderBytes(target, maximum);
    if (now === undefined || digest(now) !== expectedSha256) fail("PROJECT_GIT_FILE_CHANGED");
    await rename(temporary, target).catch((error: unknown) => { throw folderWriteError(error); });
  } catch (error) {
    await rm(temporary, { force: true });
    throw error instanceof ProjectGitWorkspaceError ? error : folderWriteError(error);
  }
}

/** ADR-387: a file another program holds or the system keeps read-only is busy; any other write failure is reported as such. */
function folderWriteError(error: unknown): ProjectGitWorkspaceError {
  if (error instanceof ProjectGitWorkspaceError) return error;
  const code = objectError(error)?.code;
  return new ProjectGitWorkspaceError(code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "ETXTBSY"
    ? "PROJECT_GIT_FILE_BUSY" : "PROJECT_GIT_FILE_WRITE_FAILED");
}

/** Whether a path passes the product path rules, for views that leave out what fails them. */
function isProductPath(value: string, kind: "file" | "directory"): boolean {
  try { safeProductPath(value, kind); return true; } catch (error) {
    if (error instanceof ProjectGitWorkspaceError) return false;
    throw error;
  }
}

/** ADR-336: files saved while the live folder is read are read again, a few times, rather than refused. */
export async function readWhileFolderSettles<T>(read: () => Promise<T>, attempts = FOLDER_CAPTURE_ATTEMPTS,
  pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= attempts || !(error instanceof ProjectGitWorkspaceError) || error.reasonCode !== "PROJECT_GIT_WORKSPACE_CHANGED") throw error;
    }
    await pause(FOLDER_CAPTURE_PAUSES_MS[Math.min(attempt, FOLDER_CAPTURE_PAUSES_MS.length) - 1]!);
  }
}

/** Write and sync one metadata file, optionally requiring a previously unused name. */
async function durableWrite(path: string, bytes: Uint8Array, exclusive: boolean): Promise<void> {
  const handle = await open(path, exclusive ? "wx" : "w", 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
}
/** Keep service-owned workspaces out of ordinary Git status without replacing human exclusions. */
async function workspaceExclusions(metadata: string): Promise<string> {
  const original = await optionalText(join(metadata, "info", "exclude"), MAX_METADATA_BYTES);
  return `${original ?? ""}${original === undefined || original.endsWith("\n") ? "" : "\n"}/.orchestra/\n`;
}

/** Append the managed-workspace exclusion through an exclusive lock and unchanged-content check, preserving human exclusions. */
async function excludePrivateWorkspace(metadata: string): Promise<void> {
  const directory = join(metadata, "info"), path = join(directory, "exclude");
  await ensureDirectory(metadata, directory);
  const original = await optionalText(path, MAX_METADATA_BYTES);
  if (original?.split(/\r?\n/u).includes("/.orchestra/")) return;
  const replacement = `${original ?? ""}${original === undefined || original.endsWith("\n") ? "" : "\n"}/.orchestra/\n`;
  const lock = `${path}.orchestra.lock`;
  await durableWrite(lock, Buffer.from(replacement), true);
  try {
    if (await optionalText(path, MAX_METADATA_BYTES) !== original) fail("PROJECT_GIT_WORKSPACE_SETUP_CHANGED");
    await rename(lock, path);
  } finally { if (await exists(lock)) await rm(lock); }
}

/** Require a regular non-link file and check its byte limit before and after reading. */
async function boundedRead(path: string, maximum: number): Promise<Buffer> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail("PROJECT_GIT_FILE_LINK_FORBIDDEN");
  if (metadata.size > maximum) fail("PROJECT_GIT_FILE_LIMIT");
  const bytes = await readFile(path);
  if (bytes.length > maximum) fail("PROJECT_GIT_FILE_LIMIT");
  return bytes;
}

/** Compare an interrupted native Git checkout in fixed-size chunks, without snapshotting inherited blobs into memory. */
async function sameRegularFileContents(left: string, right: string): Promise<boolean> {
  const metadata = await Promise.all([lstat(left), lstat(right)]);
  for (const file of metadata) {
    if (!file.isFile() || file.isSymbolicLink()) fail("PROJECT_GIT_FILE_LINK_FORBIDDEN");
  }
  if (metadata[0]!.size !== metadata[1]!.size) return false;
  const unchanged = (file: Stats, index: number) => {
    const before = metadata[index % metadata.length]!;
    return file.isFile() && !file.isSymbolicLink() && file.dev === before.dev && file.ino === before.ino &&
      file.size === before.size && file.mtimeMs === before.mtimeMs && file.ctimeMs === before.ctimeMs;
  };
  const leftHandle = await open(left, "r");
  try {
    const rightHandle = await open(right, "r");
    try {
      if (!(await Promise.all([leftHandle.stat(), rightHandle.stat()])).every(unchanged)) return false;
      const leftChunk = Buffer.alloc(64 * 1024), rightChunk = Buffer.alloc(leftChunk.length);
      for (let position = 0; position < metadata[0]!.size; position += leftChunk.length) {
        const length = Math.min(leftChunk.length, metadata[0]!.size - position);
        const reads = await Promise.all([leftHandle.read(leftChunk, 0, length, position), rightHandle.read(rightChunk, 0, length, position)]);
        if (reads.some((read) => read.bytesRead !== length) || !leftChunk.subarray(0, length).equals(rightChunk.subarray(0, length))) return false;
      }
      const after = await Promise.all([leftHandle.stat(), rightHandle.stat(), lstat(left), lstat(right)]);
      return after.every(unchanged);
    } finally { await rightHandle.close(); }
  } finally { await leftHandle.close(); }
}

/** Read bounded strict UTF-8 text, treating only ENOENT as absence. */
async function optionalText(path: string, maximum: number): Promise<string | undefined> {
  try { return utf8(await boundedRead(path, maximum)); } catch (error) { if (missing(error)) return undefined; throw error; }
}

/** Parse bounded metadata when present and report malformed JSON as a stable custody failure. */
async function readJsonIfPresent(path: string): Promise<unknown | undefined> {
  const value = await optionalText(path, MAX_METADATA_BYTES);
  if (value === undefined) return undefined;
  try { return JSON.parse(value) as unknown; } catch { fail("PROJECT_GIT_METADATA_INVALID"); }
}

/**
 * An unidentified malformed historical record is not authority over another Task.
 * Callers must strictly validate a matching record before using any custody witness.
 */
async function identifiableCustodyRecord(path: string): Promise<Record<string, unknown> | undefined> {
  let value: unknown;
  try { value = await readJsonIfPresent(path); }
  catch (error) {
    if (error instanceof ProjectGitWorkspaceError && error.reasonCode === "PROJECT_GIT_METADATA_INVALID") return undefined;
    throw error;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** List a validated directory or return an empty list only when the path is missing. */
async function directoryEntriesIfPresent(path: string): Promise<string[]> {
  try { await canonicalDirectory(path); return await readdir(path); } catch (error) { if (missing(error)) return []; throw error; }
}

/** Files materialized at once when a Task checkout is created. */
const WORKSPACE_COPY_CONCURRENCY = 16;

/** Bound the work of a single passive checkout without limiting the admitted tree. */
function* taskCheckoutBatches(files: readonly TreeFile[]): IterableIterator<readonly TreeFile[]> {
  const maxFiles = 1024, maxBytes = 64 * 1024 * 1024;
  let batch: TreeFile[] = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length > 0 && (batch.length >= maxFiles || bytes + file.sizeBytes > maxBytes)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.sizeBytes;
  }
  if (batch.length > 0) yield batch;
}

/** Run one action per item with at most `limit` in flight; the first failure rejects after in-flight work settles. */
async function forEachBounded<T>(items: readonly T[], limit: number, action: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && next < items.length) {
      const item = items[next++]!;
      try { await action(item); } catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
}

/** Build each shared prefix once, joining every level before creating any children. */
async function prepareCheckoutDirectories(root: string, files: readonly TreeFile[],
  counters: { directories: number; levels: number; directoriesCreated: number }): Promise<(directory: string) => Promise<void>> {
  const location = await canonicalDirectory(root);
  const verify = async (directory: string) => {
    const expected = join(location, relative(root, directory));
    const actual = await canonicalDirectory(directory);
    if (!isWithin(location, actual) || relative(expected, actual) !== "") fail("PROJECT_GIT_PATH_ESCAPE");
  };
  const levels: Set<string>[] = [];
  for (const file of files) {
    // safeProductPath has already rejected traversal and private paths.
    const parts = file.path.split("/");
    let directory = root;
    for (let depth = 0; depth < parts.length - 1; depth++) {
      directory = join(directory, parts[depth]!);
      (levels[depth] ??= new Set()).add(directory);
    }
  }
  counters.levels = levels.length;
  for (const level of levels) {
    counters.directories += level.size;
    await forEachBounded([...level], WORKSPACE_COPY_CONCURRENCY, async directory => {
      if (!isWithin(root, directory)) fail("PROJECT_GIT_PATH_ESCAPE");
      try { await mkdir(directory); counters.directoriesCreated++; }
      catch (error) { if (objectError(error)?.code !== "EEXIST") throw error; }
      await verify(directory);
    });
  }
  return verify;
}

/** Create descendants under the requested root while checking each canonical directory remains contained. */
async function ensureDirectory(root: string, destination: string): Promise<void> {
  if (!isWithin(root, destination)) fail("PROJECT_GIT_PATH_ESCAPE");
  await mkdir(root, { recursive: true });
  const canonicalRoot = await canonicalDirectory(root);
  let cursor = root;
  const segments = relative(root, destination).split(sep).filter(Boolean);
  for (const segment of segments) {
    cursor = join(cursor, segment);
    await mkdir(cursor).catch((error: unknown) => { if (!(objectError(error)?.code === "EEXIST")) throw error; });
    const canonical = await canonicalDirectory(cursor);
    if (!isWithin(canonicalRoot, canonical)) fail("PROJECT_GIT_PATH_ESCAPE");
  }
}

/** Require the final path entry to be a non-link directory and resolve its canonical location. */
async function canonicalDirectory(path: string): Promise<string> {
  const metadata = await lstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail("PROJECT_GIT_DIRECTORY_LINK_FORBIDDEN");
  return realpath(path);
}

/** Resolve existing ancestors without creating a prospective storage directory. */
async function canonicalLocation(path: string): Promise<string> {
  let cursor = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try { return join(await canonicalDirectory(cursor), ...suffix); }
    catch (error) {
      if (!missing(error) || dirname(cursor) === cursor) throw error;
      suffix.unshift(basename(cursor));
      cursor = dirname(cursor);
    }
  }
}

/** Require lexical and canonical containment and reject linked descendants along the candidate path. */
async function canonicalWithin(root: string, candidate: string): Promise<string> {
  if (!isWithin(root, candidate)) fail("PROJECT_GIT_PATH_ESCAPE");
  let cursor = root;
  const canonicalRoot = await canonicalDirectory(root);
  for (const segment of relative(root, candidate).split(sep).filter(Boolean)) {
    cursor = join(cursor, segment);
    if ((await lstat(cursor)).isSymbolicLink()) fail("PROJECT_GIT_DIRECTORY_LINK_FORBIDDEN");
  }
  const canonical = await realpath(candidate);
  if (!isWithin(canonicalRoot, canonical)) fail("PROJECT_GIT_PATH_ESCAPE");
  return canonical;
}

/** Check resolved path containment without accepting a parent traversal or another absolute root. */
function isWithin(root: string, candidate: string): boolean { const path = relative(resolve(root), resolve(candidate)); return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path)); }

/** Distinguish ENOENT from other filesystem errors during presence checks. */
async function exists(path: string): Promise<boolean> { try { await lstat(path); return true; } catch (error) { if (missing(error)) return false; throw error; } }

/** Narrow an object-shaped filesystem error for optional errno inspection. */
function objectError(value: unknown): { code?: string } | undefined { return typeof value === "object" && value !== null ? value as { code?: string } : undefined; }

/** Recognize ENOENT for the allowed absent-file paths. */
function missing(value: unknown): boolean { return objectError(value)?.code === "ENOENT"; }

/** Require the bounded identifier alphabet used for custody coordinates. */
function identifier(value: string): void { if (typeof value !== "string" || !ID.test(value)) fail("PROJECT_GIT_IDENTIFIER_INVALID"); }

/** Require an absolute path without control characters and normalize its spelling. */
function absolute(value: string): string { if (typeof value !== "string" || !isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) fail("PROJECT_GIT_WORKSPACE_PATH_INVALID"); return resolve(value); }

/** Require a parseable timestamp before recording custody evidence or Git dates. */
function timestamp(value: string): string { if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) fail("PROJECT_GIT_CLOCK_INVALID"); return value; }

/** Reject invalid UTF-8 rather than silently replacing bytes in Git metadata. */
function utf8(value: Uint8Array): string { try { return new TextDecoder("utf-8", { fatal: true }).decode(value); } catch { fail("PROJECT_GIT_ENCODING_INVALID"); } }

/** Return the full SHA-256 spelling used for private identity and snapshot coordinates. */
function digest(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

/** Hash arbitrary identity text into a path/ref-safe private key. */
function safeKey(value: string): string { return digest(value); }
// Lossless encoding of the same first 96 SHA bits formerly written as 24 hex
// characters. Only new physical project/agent leaves use this shorter spelling;
// persisted workspace roots and full private identity/ref keys stay unchanged.
function physicalKey(value: string): string { return BigInt(`0x${safeKey(value).slice(0, 24)}`).toString(36).padStart(19, "0"); }

/** Build Git’s absent-ref expectation with the selected object format’s width. */
function zeroSha(value: string): string { return "0".repeat(value.length); }

/** Enforce placement headroom needed for Git metadata paths on the supported Windows host. */
function requireGitDirectoryPath(value: string): void { if (resolve(value).length > MAX_GIT_DIRECTORY_PATH) fail("PROJECT_GIT_WORKSPACE_PATH_LIMIT"); }

/** Reserve path-length headroom for the Task’s launcher and workspace metadata. */
function requireTaskWorkspacePath(value: string): void { if (resolve(value).length > MAX_TASK_WORKSPACE_PATH) fail("PROJECT_GIT_WORKSPACE_PATH_LIMIT"); }

/** Require non-null object-shaped custody metadata before field validation. */
function object(value: unknown): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) fail("PROJECT_GIT_METADATA_INVALID"); return value as Record<string, unknown>; }

/** Two independent read-only Git processes may share scratch. Wait for both to release it
 * before cleanup and keep the original validation order when both fail. */
async function pairedGitReads<L, R>(first: () => Promise<L>, second: () => Promise<R>): Promise<[L, R]> {
  const [left, right] = await Promise.allSettled([first(), second()]);
  if (left.status === "rejected") throw left.reason;
  if (right.status === "rejected") throw right.reason;
  return [left.value, right.value];
}

/** Throw a typed Git custody failure using a stable reason code. */
function fail(code: string, repairs?: readonly ProjectGitChangeRepair[]): never { throw new ProjectGitWorkspaceError(code, repairs); }

/** ADR-336: return collected repairs to the owning subagent; nothing is thrown when there are none. */
function requireNoRepairs(repairs: readonly ProjectGitChangeRepair[]): void {
  if (repairs.length > 0) fail(PROJECT_GIT_CHANGES_NEED_REPAIR, repairs.slice(0, 50));
}

/** The repair a path rule calls for: the same private-path and portable-name rules, named instead of thrown. */
function changedPathRepair(path: string): ProjectGitChangeRepair[] {
  try {
    safeProductPath(path);
    return [];
  } catch (error) {
    if (!(error instanceof ProjectGitWorkspaceError)) throw error;
    if (error.reasonCode === "PROJECT_GIT_PRIVATE_PATH_FORBIDDEN") return [{ path, rule: "private" }];
    if (error.reasonCode === "PROJECT_GIT_PATH_INVALID" && path.length > 0 && path.length <= 1024 && !path.includes("\0")) {
      return [{ path, rule: "invalidName" }];
    }
    throw error;
  }
}

/** The 1-based line of the first credential-like match, when it lies within one line. */
function credentialLine(text: string): number | undefined {
  const index = text.split(/\r?\n/u).findIndex((line) => PRIVATE_CONTENT.test(line));
  return index < 0 ? undefined : index + 1;
}

/** Preserve existing custody failures and normalize other source-access exceptions. */
function sourceUnavailable(error: unknown): never {
  if (error instanceof ProjectGitWorkspaceError) throw error;
  fail("PROJECT_GIT_SOURCE_UNAVAILABLE");
}
