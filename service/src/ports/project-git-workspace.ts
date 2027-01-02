/**
 * FR-GIT-001–004 / FR-RUNTIME-004: private filesystem custody only.
 * The application authorizes and journals each operation. These receipts never
 * accept work, choose an integration, activate an agent, or close a Task.
 */
import type { ProjectGitUpstreamReceipt, ProjectGitUpstreamSource, TaskGitContract } from "../domain/index.js";
import { isLocalGitBranchName } from "../domain/index.js";
export type { ProjectGitUpstreamReceipt } from "../domain/index.js";

export interface ProjectGitWorkspaceBinding {
  readonly setupInspection?: ProjectWorkspaceInspection;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly mode: "managed" | "selected";
  readonly sourceKind: "empty" | "files" | "git";
  /** Private service coordinates: never include these in renderer projections. */
  readonly repositoryPath: string;
  readonly workspaceRoot: string;
  readonly integrationRef: string;
  readonly initialCommit: string;
  /** Observed Git ref, not acceptance or publication authority. */
  readonly currentCommit: string;
}

/** Bounded read-only setup facts. Never contains paths or file contents. */
export interface ProjectWorkspaceInspection {
  readonly observedAt: string;
  readonly hasFiles: boolean;
  readonly git: "none" | "clean" | "dirty" | "unborn" | "unavailable" | "unchecked";
  readonly branch?: string;
  readonly headCommit?: string;
}

/** FR-GIT-001/004: observations of explicitly connected local source refs, never network authority. */
export interface ProjectGitUpstreamStatus {
  readonly status: "connected" | "unavailable" | "missing" | "notApplicable";
  readonly refs: readonly { readonly sourceRef: string; readonly commitSha: string }[];
  readonly refsOmitted?: number;
  readonly reasonCode?: string;
}

export interface ProjectGitWorkspaceAttempt {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly workItemId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly workspace: string;
  /** Trusted linked-worktree coordinates issued by local custody. */
  readonly gitDirectory?: string;
  readonly gitCommonDirectory?: string;
  /** Initial allocation branch only; the assigned owner may switch branches in this checkout. */
  readonly branch: string;
  readonly baseCommit: string;
  readonly git: TaskGitContract;
}

/** Immutable committed tree only; staged, unstaged and untracked files are excluded. */
export interface ProjectGitCommitCandidate {
  readonly candidateId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly workItemId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly treeSha: string;
  /** Actual named HEAD observed when this immutable candidate was sealed. */
  readonly branch: string;
  /** ADR-440: private receipt provenance when retained shared custody outlives its contract label. */
  readonly sharedCheckoutBase?: true;
  readonly changedPaths: readonly string[];
  readonly git: TaskGitContract;
  readonly sealedAt: string;
}

export interface ProjectGitTreeEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly objectId: string;
  readonly sizeBytes: number;
}

export interface ProjectGitTree {
  readonly commitSha: string;
  readonly entries: readonly ProjectGitTreeEntry[];
}

export type ProjectWorkspaceSearchKind = "files" | "symbols" | "functions" | "references" | "definitions";

/** ADR-387: where a definitions search was asked from (one-based), so TypeScript and JavaScript resolve that exact name. */
export interface ProjectWorkspaceSearchSite {
  readonly path: string;
  readonly line: number;
  readonly column: number;
}

export type ProjectWorkspaceSearchResult =
  | {
      readonly kind: "file";
      readonly relativePath: string;
      readonly name: string;
    }
  | {
      readonly kind: "symbol";
      readonly relativePath: string;
      readonly name: string;
      readonly line: number;
      readonly column: number;
      readonly snippet: string;
      /** Semantic means the TypeScript checker resolved the matching identifier. */
      readonly resolution: "semantic" | "textual";
    }
  | {
      readonly kind: "function";
      readonly relativePath: string;
      readonly name: string;
      readonly line: number;
      readonly column: number;
      readonly snippet: string;
      /** Parser-backed declarations are distinct from regular-expression fallback. */
      readonly resolution: "syntax" | "textual";
    }
  | {
      readonly kind: "reference";
      readonly relativePath: string;
      readonly name: string;
      readonly line: number;
      readonly column: number;
      readonly snippet: string;
      /** Semantic means the TypeScript checker resolved a declaration-bound symbol. */
      readonly resolution: "semantic" | "textual";
    }
  | {
      readonly kind: "definition";
      readonly relativePath: string;
      readonly name: string;
      readonly line: number;
      readonly column: number;
      readonly snippet: string;
      /**
       * ADR-387: semantic means the TypeScript checker resolved the name at the search site to this declaration; syntax
       * is a parsed declaration with that exact name; textual is a declaration-shaped line in another language.
       */
      readonly resolution: "semantic" | "syntax" | "textual";
    };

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

/** UI-159/160: committed revision observations, not live private-attempt branch discovery. */
export interface ProjectGitBranchRevision {
  readonly name: string;
  readonly commitSha: string;
  readonly kind: "integrated" | "candidate" | "source";
}
/** One integrated head plus the existing 1,000-candidate and 1,000-source-receipt bounds. */
export const PROJECT_GIT_BRANCH_REVISION_LIMIT = 2_001;

/** UI-159/160: immutable candidate comparison, never a live working-tree estimate. */
export interface ProjectGitFileChange {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "typeChanged";
  /** Binary files have no line counts; zero is reserved for an actual text count. */
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

export interface ProjectGitCandidateChanges {
  readonly candidateId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly filesChanged: number;
  /** Text-line totals only. Binary changes are represented separately. */
  readonly additions: number;
  readonly deletions: number;
  readonly binaryFiles: number;
  readonly files: readonly ProjectGitFileChange[];
}

export interface ProjectGitCandidateDiff {
  readonly candidateId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly path?: string;
  /** Complete bounded UTF-8 unified patch; binary notices, never binary payloads. */
  readonly patch: string;
}

/** UI-159/160: paged ancestry of one admitted repository revision. */
export interface ProjectGitHistoryEntry {
  readonly commitSha: string;
  readonly parentCommit?: string;
  readonly subject: string;
  readonly author: string;
  readonly committedAt: string;
}
export interface ProjectGitHistory {
  readonly revision: string;
  readonly path?: string;
  readonly offset: number;
  readonly entries: readonly ProjectGitHistoryEntry[];
  readonly nextOffset?: number;
}
export interface ProjectGitHistoryDiff {
  readonly revision: string;
  readonly commitSha: string;
  readonly parentCommit?: string;
  readonly path?: string;
  readonly patch: string;
  /** ADR-336: files left out of the patch: private paths, and changes that look like they contain a credential. */
  readonly omittedFiles?: number;
}

export type ProjectGitPublishReceipt =
  | {
      readonly status: "applied" | "alreadyApplied";
      readonly projectId: string;
      readonly candidateId: string;
      readonly targetRef: string;
      readonly previousCommit: string;
      readonly commitSha: string;
    }
  | {
      readonly status: "conflict";
      readonly projectId: string;
      readonly candidateId: string;
      readonly targetRef: string;
      readonly expectedTargetCommit: string;
      readonly actualTargetCommit: string;
    };

/** Closed observations only: no paths, content, commands or guessed percentages. */
export type ProjectWorkspacePreparationProgress = {
  readonly stage: "inspecting" | "copying" | "preparing";
} | {
  readonly stage: "checking" | "materializing";
  readonly completedFiles: number;
  readonly totalFiles: number;
};

export interface PrepareProjectGitWorkspace {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly workspaceRoot?: string;
  readonly sourceRoot?: string;
  /** Selection intent; Git-backed imports may remain in their selected folder. */
  readonly workspaceSelectionMode?: "useFolder" | "importFolder";
  readonly sourceKind: "empty" | "files" | "git" | "auto";
}

export interface AllocateProjectGitWorkspace {
  readonly projectId: string;
  readonly workItemId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly git: TaskGitContract;
  /** Exact custody for this Task, including an explicitly reassigned owner. */
  readonly retainedWorkspace?: ProjectGitWorkspaceAttempt;
}

/** Named steps in Task checkout preparation. Observations contain only durations and counts. */
export const PROJECT_GIT_PREPARATION_STAGES = [
  "gitTaskLock", "gitReadBinding", "gitVerifyAttempt", "gitValidateBase", "gitRecoverAttempt",
  "gitSharedLock", "gitJoinSharedCheckout", "gitAdoptChainCheckout", "gitReadWorkspace", "gitWaitForMaintenance",
  "gitRestoreArchivedWorkspace", "gitVerifyRetainedCheckout", "gitCreateIntent", "gitTransferBase", "gitRegisterWorktree",
  "gitListFiles", "gitReadTree", "gitPrepareDirectories", "gitMaterializeFiles", "gitInstallIndex",
  "gitCleanupScratch", "gitSaveWorkspace", "gitResolveSubmissionBase", "gitSaveAttempt",
] as const;
export type ProjectGitPreparationStage = typeof PROJECT_GIT_PREPARATION_STAGES[number];

export type ProjectGitPreparationObserver = (stage: ProjectGitPreparationStage, outcome: "started" | "succeeded" | "failed",
  durationMs?: number, counters?: Readonly<Record<string, number>>) => void | Promise<void>;

/** Exact retained-checkout repair; a refusal preserves its files and requires the owner to merge. */
export type ProjectGitDependencyRepair =
  | { readonly status: "repaired" | "alreadyIntegrated"; readonly previousCommit: string; readonly commitSha: string }
  | { readonly status: "needsWork"; readonly reasonCode: string };

/** Authenticated human intent, frozen before a local merge touches the checkout. */
export interface ProjectGitMergeOperation {
  readonly operationId: string;
  readonly projectId: string;
  readonly candidateId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly commitSha: string;
  readonly targetRef: string;
  readonly expectedTargetCommit: string;
  /** When project checks are configured, only this exact checked tree may reach the workspace. */
  readonly expectedTreeSha?: string;
  readonly requestedAt: string;
}

/** The prospective tree of the submitted commit and one observed project head. */
export interface ProjectGitCheckTree {
  readonly targetRef: string;
  readonly targetCommit: string;
  readonly treeSha: string;
}

/** A lazy view of the exact checked revision, including a proposed merge when present. */
export interface ProjectCheckInventory {
  /** All tracked paths and blob identities in stable tree order, never a partial list. */
  files(): Promise<readonly { readonly path: string; readonly objectId: string; readonly mode: string }[]>;
  /** A scoped check must leave HEAD, index and workspace at the checked revision. */
  unchanged(): Promise<boolean>;
}

/** ADR-344: the result whose commit the project's check folder is set to. */
export interface ProjectGitCheckFolderRequest {
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly candidateId: string;
  readonly commitSha: string;
  readonly merge?: ProjectGitCheckTree;
}

/** ADR-343: the human's undo of one request, frozen before custody touches the project branch. */
export interface ProjectGitRevertOperation {
  readonly operationId: string;
  readonly projectId: string;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  /** The results the request's Tasks submitted; each one merged into the branch is reversed, newest first. */
  readonly candidates: readonly { readonly candidateId: string; readonly commitSha: string }[];
  readonly targetRef: string;
  readonly expectedTargetCommit: string;
  /** The request's title for the commit message: bounded display text, never paths or content. */
  readonly title: string;
  readonly requestedAt: string;
}

export type ProjectGitRevertReceipt =
  | {
      readonly status: "applied" | "alreadyApplied";
      readonly projectId: string;
      readonly targetRef: string;
      readonly previousCommit: string;
      /** The one undo commit on the project branch. */
      readonly commitSha: string;
      /** The merges (or fast-forwarded results) it reversed, newest first. */
      readonly revertedCommits: readonly string[];
    }
  | {
      readonly status: "conflict";
      readonly projectId: string;
      readonly targetRef: string;
      readonly expectedTargetCommit: string;
      readonly actualTargetCommit: string;
    };

/** Last-fetched relationship between the bound local project branch and its configured Git tracking ref. */
export type ProjectGitRemoteTracking =
  | { readonly status: "untracked" }
  | { readonly status: "unavailable"; readonly ref: string }
  | {
      readonly status: "upToDate" | "ahead" | "behind" | "diverged";
      readonly ref: string;
      readonly commitSha: string;
      readonly aheadBy: number;
      readonly behindBy: number;
    };

/** ADR-336: why one path a Task changed cannot be committed as is. */
export type ProjectGitChangeRepairRule =
  | "private" | "link" | "submodule" | "invalidName" | "caseCollision" | "credential" | "outputFolder" | "directory" | "unowned";

/** One change the owning subagent can repair; the path is for its guidance, never for operational logs. */
export interface ProjectGitChangeRepair {
  readonly path: string;
  readonly rule: ProjectGitChangeRepairRule;
  /** The first matching line, for credential-like text. */
  readonly line?: number;
}

/** The submission result that returns changed paths to their owner for repair (ADR-336). */
export const PROJECT_GIT_CHANGES_NEED_REPAIR = "PROJECT_GIT_CHANGES_NEED_REPAIR";

const REPAIR_RULES: ReadonlySet<string> = new Set<ProjectGitChangeRepairRule>(
  ["private", "link", "submodule", "invalidName", "caseCollision", "credential", "outputFolder", "directory", "unowned"]);

/** Read the bounded repairs a Git submission refusal carries, or undefined for any other failure. */
export function projectGitChangeRepairs(error: unknown): readonly ProjectGitChangeRepair[] | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { reasonCode, repairs } = error as { reasonCode?: unknown; repairs?: unknown };
  if (reasonCode !== PROJECT_GIT_CHANGES_NEED_REPAIR || !Array.isArray(repairs) || repairs.length === 0) return undefined;
  return repairs.slice(0, 50).flatMap((value: unknown) => {
    if (typeof value !== "object" || value === null) return [];
    const { path, rule, line } = value as { path?: unknown; rule?: unknown; line?: unknown };
    if (typeof path !== "string" || path.length === 0 || path.length > 1024 || typeof rule !== "string" || !REPAIR_RULES.has(rule)) return [];
    return [{ path, rule: rule as ProjectGitChangeRepairRule, ...(Number.isSafeInteger(line) && (line as number) > 0 ? { line: line as number } : {}) }];
  });
}

/** FR-GIT-001/PM-134: exact immutable merge inputs and relative paths for the same owner's repair. */
export interface ProjectGitMergeConflict {
  readonly targetRef: string;
  readonly targetCommit: string;
  readonly candidateCommit: string;
  readonly conflictingPaths: readonly string[];
  readonly pathsTruncated?: boolean;
}

/** A stored receipt's safety envelope, not a limit on how many source files may merge. */
export const PROJECT_GIT_MERGE_CONFLICT_BYTES = 16 * 1024;

/** Copy only bounded, portable Git observations; malformed optional context never replaces the conflict reason. */
export function parseProjectGitMergeConflict(value: unknown): ProjectGitMergeConflict | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["targetRef", "targetCommit", "candidateCommit", "conflictingPaths", "pathsTruncated"].includes(key))) return undefined;
  const { targetRef, targetCommit, candidateCommit, conflictingPaths, pathsTruncated } = record;
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
  if (typeof targetRef !== "string" || targetRef.length > 256 || !targetRef.startsWith("refs/heads/") ||
    !isLocalGitBranchName(targetRef.slice("refs/heads/".length)) || typeof targetCommit !== "string" || !sha.test(targetCommit) ||
    typeof candidateCommit !== "string" || !sha.test(candidateCommit) || candidateCommit.length !== targetCommit.length ||
    !Array.isArray(conflictingPaths) || pathsTruncated !== undefined && typeof pathsTruncated !== "boolean") return undefined;
  const paths: string[] = [], seen = new Set<string>(), encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify({ targetRef, targetCommit, candidateCommit, conflictingPaths: [],
    ...(pathsTruncated === undefined ? {} : { pathsTruncated }) })).length;
  if (bytes > PROJECT_GIT_MERGE_CONFLICT_BYTES) return undefined;
  for (const path of conflictingPaths) {
    if (typeof path !== "string" || path.length === 0 || path.length > 1024 || path.startsWith("/") ||
      /[\x00-\x1f\x7f\uD800-\uDFFF\\:<>"|?*]/u.test(path) || path.split("/").some((part) => part === "" || part === "." || part === ".." ||
        part.length > 255 || /[. ]$/u.test(part) || /^(?:CON|PRN|AUX|NUL|CLOCK\$|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(part)) || seen.has(path)) return undefined;
    bytes += encoder.encode(JSON.stringify(path)).length + (paths.length === 0 ? 0 : 1);
    if (bytes > PROJECT_GIT_MERGE_CONFLICT_BYTES) return undefined;
    seen.add(path); paths.push(path);
  }
  const result: ProjectGitMergeConflict = { targetRef, targetCommit, candidateCommit, conflictingPaths: paths,
    ...(pathsTruncated === undefined ? {} : { pathsTruncated }) };
  return result;
}

/**
 * ADR-353: what a project archive records about the project's code, which travels through Git and never in the archive:
 * the repository's identity, its integration branch and the commits the arriving checkout must hold. Never a path.
 */
export interface ProjectRepositoryFacts {
  readonly repositoryId: string;
  readonly repositoryGeneration: 1;
  /** `refs/heads/<branch>`: the branch Orchestra integrates results into. */
  readonly integrationRef: string;
  /** The first commit Orchestra recorded for the project. */
  readonly initialCommit: string;
  /** The integration branch's commit when the project was exported. */
  readonly currentCommit: string;
  readonly objectFormat: "sha1" | "sha256";
}

/** ADR-353: accept repository facts only in their exact shape; an archive is untrusted input. */
export function parseProjectRepositoryFacts(value: unknown): ProjectRepositoryFacts {
  const invalid = (): never => { throw Object.assign(new Error("PROJECT_REPOSITORY_FACTS_INVALID"), { reasonCode: "PROJECT_REPOSITORY_FACTS_INVALID" }); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  const keys = ["repositoryId", "repositoryGeneration", "integrationRef", "initialCommit", "currentCommit", "objectFormat"];
  if (Object.keys(record).length !== keys.length || !keys.every((key) => key in record)) return invalid();
  const objectFormat = record["objectFormat"];
  const sha = objectFormat === "sha256" ? /^[a-f0-9]{64}$/u : objectFormat === "sha1" ? /^[a-f0-9]{40}$/u : undefined;
  const integrationRef = typeof record["integrationRef"] === "string" ? record["integrationRef"] : "";
  if (sha === undefined || typeof record["repositoryId"] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,511}$/u.test(record["repositoryId"]) ||
      record["repositoryGeneration"] !== 1 || !integrationRef.startsWith("refs/heads/") ||
      !isLocalGitBranchName(integrationRef.slice("refs/heads/".length)) ||
      typeof record["initialCommit"] !== "string" || !sha.test(record["initialCommit"]) ||
      typeof record["currentCommit"] !== "string" || !sha.test(record["currentCommit"])) return invalid();
  return record as unknown as ProjectRepositoryFacts;
}

/** ADR-353: bind an arriving project to the human's own Git checkout of its code, with the archived identity. */
export interface AdoptProjectRepository {
  readonly projectId: string;
  /** The folder the human cloned or pulled the code into, from a native folder grant. */
  readonly sourceRoot: string;
  readonly facts: ProjectRepositoryFacts;
  /** SHA-256 of the archive; recorded so only this import's custody can be discarded. */
  readonly restoreDigest: string;
}

/** ADR-387: the human's text for one current file, as UTF-8 bytes, and the file it replaces. */
export interface ProjectFolderFileWrite {
  readonly path: string;
  readonly content: Uint8Array;
  /** SHA-256 of the bytes the human opened; `null` creates a file that must not exist yet. */
  readonly expectedSha256: string | null;
}

/** ADR-387: the file as written. */
export interface ProjectFolderFileReceipt {
  readonly path: string;
  readonly sha256: string;
}

/** ADR-387: the largest text Code mode writes, so every saved file opens in its editor again. */
export const PROJECT_FOLDER_FILE_WRITE_BYTES = 1_048_576;

/** Private physical checkout membership; never a renderer path or permission grant. */
export interface ProjectGitTaskCheckout {
  readonly workspaceId: string;
  readonly workItemIds: readonly string[];
  readonly sharedCheckoutIds: readonly string[];
}

export interface ProjectGitWorkspacePort {
  /** Private storage diagnostics only. No Git operations, Task hydration or path disclosure to clients. */
  storageWorkspaceRoot?(projectId: string): Promise<string | undefined>;
  archivedCheckoutUsage?(projectId: string, signal: AbortSignal): Promise<{ bytes: number; entries: number; partial: boolean }>;
  /** Metadata only: group retained receipts by physical custody, including shared members. */
  listTaskCheckouts?(projectId: string): Promise<readonly ProjectGitTaskCheckout[]>;
  /** Preserve complete files before detaching an unused checkout; uncertainty retains it. */
  archiveTaskCheckout?(input: { readonly projectId: string; readonly workspaceId: string },
    validate: () => Promise<void>, signal: AbortSignal): Promise<void>;
  /** Fast-forward only the current Task checkout to an already integrated dependency result; never update the project branch. */
  repairTaskDependencies?(input: AllocateProjectGitWorkspace & { readonly operationId: string },
    validate: () => Promise<void>): Promise<ProjectGitDependencyRepair>;
  /** Read only a completed exact repair receipt, even after Task authority advances; never resume its mutation. */
  readTaskDependencyRepair?(input: { readonly projectId: string; readonly operationId: string }):
    Promise<(ProjectGitDependencyRepair & { readonly workItemId: string }) | undefined>;
  /** ADR-353: the project's repository identity and integration commit, for an archive. */
  describeProjectRepository?(projectId: string): Promise<ProjectRepositoryFacts>;
  /**
   * ADR-353: bind an arriving project to the human's checkout once its integration branch holds the archived initial and
   * current commits; the checkout itself is never changed. Refuses a project this installation already holds.
   */
  adoptProjectRepository?(input: AdoptProjectRepository): Promise<ProjectGitWorkspaceBinding>;
  /** ADR-353: remove the custody an unfinished import with this digest created; never the human's folder or other custody. */
  discardRestoredProject?(projectId: string, restoreDigest: string): Promise<void>;
  /** Merge the exact candidate locally; no Task, agent, network or push. */
  mergeCandidate?(input: ProjectGitMergeOperation, validate: () => Promise<void>): Promise<ProjectGitPublishReceipt>;
  /** Return an admitted candidate containing every submitted commit, or undefined for separate histories. */
  combinedCandidateTip?(projectId: string, submissions: readonly { workItemId: string; candidateId: string }[]): Promise<string | undefined>;
  /** The exact delta into the observed target, including earlier commits already present when a writer joined. */
  prospectiveChanges?(projectId: string, candidateId: string, targetRef: string, targetCommit: string):
    Promise<{ readonly treeSha: string; readonly paths: readonly string[] }>;
  /** Compute the same merge as mergeCandidate, without moving a ref or touching a working tree. */
  previewCandidateMerge?(projectId: string, candidateId: string, targetRef: string, targetCommit: string): Promise<string>;
  /** Derive the reversal paths against a frozen target without updating the branch. */
  previewRevertMerges?(input: ProjectGitRevertOperation): Promise<readonly string[]>;
  /** ADR-343: reverse a request's merged results with one commit on the project branch; no Task, agent, network or push. */
  revertMerges?(input: ProjectGitRevertOperation, validate: () => Promise<void>): Promise<ProjectGitRevertReceipt>;
  /**
   * ADR-344: set the project's private check folder to a result's commit, without its untracked files and keeping ignored
   * ones, and hold it for `use`; one check run at a time per project. Never the project folder or a Task's checkout.
   */
  withCheckFolder?<T>(input: ProjectGitCheckFolderRequest, use: (root: string, inventory?: ProjectCheckInventory) => Promise<T>): Promise<T>;
  /** Live ancestry against the bound target; never inferred from a candidate's branch name. */
  observeCandidateMerge?(projectId: string, candidateId: string): Promise<{
    readonly targetRef: string; readonly targetCommit: string; readonly containsCandidate: boolean;
    readonly targetRepositoryPath?: string;
    readonly remoteTracking?: ProjectGitRemoteTracking;
  }>;
  readHistory?(projectId: string, revision: string, path?: string, offset?: number, source?: ProjectGitUpstreamSource): Promise<ProjectGitHistory>;
  readHistoryDiff?(projectId: string, revision: string, commit: string, path?: string, source?: ProjectGitUpstreamSource): Promise<ProjectGitHistoryDiff>;
  inspectWorkspace?(root: string, includeUntracked?: boolean, inspectFiles?: boolean): Promise<ProjectWorkspaceInspection>;
  readFolderTree?(projectId: string, revision?: string, prefix?: string): Promise<ProjectGitTree>;
  readFolderFile?(projectId: string, revision: string, path: string): Promise<Uint8Array>;
  /** ADR-387: one current file as it is now, under the folder view's rules, without capturing the whole folder. */
  readCurrentFolderFile?(projectId: string, path: string): Promise<Uint8Array>;
  /**
   * ADR-387: write one current file where the folder view shows files, fenced by the SHA-256 of the bytes the human
   * opened (`null`: the file must not exist yet). A retry whose text is already in place succeeds again.
   */
  writeFolderFile?(projectId: string, input: ProjectFolderFileWrite): Promise<ProjectFolderFileReceipt>;
  /** ADR-387: delete one current file under the same rules and fence; a file already gone succeeds again. */
  deleteFolderFile?(projectId: string, input: { readonly path: string; readonly expectedSha256: string }): Promise<{ readonly path: string }>;
  searchFolder?(projectId: string, kind: ProjectWorkspaceSearchKind, query: string, site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse>;
  searchRevision?(projectId: string, commit: string, kind: ProjectWorkspaceSearchKind, query: string, source?: ProjectGitUpstreamSource,
    site?: ProjectWorkspaceSearchSite): Promise<ProjectWorkspaceSearchResponse>;
  /** Restore private custody without modifying an active attempt. */
  restoreAttempt?(attempt: ProjectGitWorkspaceAttempt): Promise<void>;
  /** Read persisted writer coordinates for a Task without inspecting project source. */
  readWorkspaceWriter?(projectId: string, workItemId: string): Promise<ProjectGitWorkspaceAttempt | undefined>;
  /** Exact retained writer custody when the provider's recovery packet is unavailable. Does not allocate. */
  readRetainedAttempt?(input: { readonly projectId: string; readonly agentId: string;
    readonly workItemId: string; readonly git: TaskGitContract }): Promise<ProjectGitWorkspaceAttempt | undefined>;
  /** Retain the predecessor's workspace; replacement writer activation is separately fenced. */
  recoverAttempt?(input: AllocateProjectGitWorkspace & {
    readonly predecessor: ProjectGitWorkspaceAttempt; readonly excludeOutput: boolean;
  }, onPreparation?: ProjectGitPreparationObserver): Promise<ProjectGitWorkspaceAttempt>;
  prepareProject(input: PrepareProjectGitWorkspace, onProgress?: (progress: ProjectWorkspacePreparationProgress) => void): Promise<ProjectGitWorkspaceBinding>;
  readProject(projectId: string): Promise<ProjectGitWorkspaceBinding | undefined>;
  /** Orchestra binding metadata only; folder selection never scans source or changes refs. */
  findProjectForFolder?(projectIds: readonly string[], selectedPath: string): Promise<string | undefined>;
  readProjectFolder?(projectId: string): Promise<{ readonly label: string; readonly mode: "managed" | "selected" } | undefined>;
  /** Trusted local execution coordinates, never renderer data or a separate Git-action grant. */
  nativeRepository?(projectId: string): Promise<{ readonly root: string; readonly targetRef: string }>;
  /** Immutable observation of the bound repository branch, including older Task bases. */
  isRepositoryRevision?(projectId: string, commit: string): Promise<boolean>;
  readUpstream(projectId: string): Promise<ProjectGitUpstreamStatus>;
  /** Native-authorized legacy reconnect only; never infer a path from old project data. */
  connectUpstream(input: { readonly projectId: string; readonly repositoryId: string;
    readonly repositoryGeneration: number; readonly sourceRoot: string }): Promise<void>;
  refreshUpstream(input: { readonly projectId: string; readonly receiptId: string;
    readonly sourceRef: string; readonly expectedSourceCommit: string; readonly sourceVersion: number }): Promise<ProjectGitUpstreamReceipt>;
  readUpstreamReceipt(projectId: string, receiptId: string): Promise<ProjectGitUpstreamReceipt | undefined>;
  allocate(input: AllocateProjectGitWorkspace, onPreparation?: ProjectGitPreparationObserver): Promise<ProjectGitWorkspaceAttempt>;
  /** At the Task's serialized execution boundary, stop the previous writer before preparation. */
  activateAttempt?(attempt: ProjectGitWorkspaceAttempt, quiesce: (attemptId: string) => Promise<void>, validate?: () => Promise<void>): Promise<void>;
  seal(input: AllocateProjectGitWorkspace & {
    readonly repositoryChanges?: import("../domain/index.js").TaskRepositoryChanges;
    readonly reviewedAssets?: readonly import("../domain/index.js").ReviewedAssetBinding[];
    readonly workspace: string;
    /** Exact service-owned projectOutput directory mounted at workspace/output. */
    readonly allowedOutputRoot?: string;
  }): Promise<ProjectGitCommitCandidate>;
  /** Internal Git object store for an exact, sealed prerequisite. Never a native tool grant. */
  findingsRepository?(projectId: string, source: import("./managed-work.js").FindingsSource):
    Promise<{ readonly root: string; readonly targetRef: string }>;
  readCandidate(projectId: string, candidateId: string): Promise<ProjectGitCommitCandidate | undefined>;
  listCandidates(projectId: string, selection?: {
    readonly workItemId?: string; readonly attemptId?: string; readonly fence?: number;
    readonly candidateIds?: readonly string[]; readonly commitSha?: string;
  }): Promise<readonly ProjectGitCommitCandidate[]>;
  publish(input: {
    readonly projectId: string;
    readonly candidateId: string;
    readonly targetRef: string;
    readonly expectedTargetCommit: string;
  }, validate?: () => Promise<void>): Promise<ProjectGitPublishReceipt>;
  /** Published/baseline or sealed revisions; a source-only read additionally pins its admitted receipt.
   * The application must authorize the committed project journal before invoking these custody reads. */
  readTree(projectId: string, commit?: string, prefix?: string, source?: ProjectGitUpstreamSource): Promise<ProjectGitTree>;
  readFile(projectId: string, commit: string, path: string, source?: ProjectGitUpstreamSource): Promise<Uint8Array>;
  /** Exact sealed base/head only; these do not broaden arbitrary revision reads. */
  readCandidateChanges(projectId: string, candidateId: string): Promise<ProjectGitCandidateChanges>;
  readCandidateDiff(projectId: string, candidateId: string, path?: string): Promise<ProjectGitCandidateDiff>;
}
