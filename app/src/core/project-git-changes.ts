/** Client review contracts distinguish immutable submitted diffs and revision-fenced commit history. */
export type { GitChangeReference } from '@orchestra/schemas/wire';

/** One changed path with optional rename origin; binary line counts may be unavailable. */
export interface GitChangedFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "typeChanged";
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

/** Diff summary for an exact candidate/base pair, independent of delivered non-Git artifacts. */
export interface GitChangesSummary {
  readonly candidateId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly filesChanged: number;
  readonly additions: number;
  readonly deletions: number;
  readonly binaryFiles: number;
  readonly files: readonly GitChangedFile[];
}

/** Bounded patch tied to the submitted candidate and optional selected path. */
export interface GitDiff {
  readonly candidateId: string;
  readonly baseCommit: string;
  readonly commitSha: string;
  readonly path?: string;
  readonly patch: string;
}

/** ADR-343: where the human's undo of a request stands after asking for it. */
export interface RequestUndoResult {
  readonly requestId: string;
  readonly status: "ready" | "undoing" | "undone" | "blocked";
  /** The commit that reversed the request's merges. */
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** ADR-497: where the human's undo of one Task, or its go-back to `keepCandidateId`, stands after asking for it. */
export interface TaskUndoResult {
  readonly workItemId: string;
  readonly keepCandidateId?: string;
  readonly status: "ready" | "undoing" | "undone" | "blocked";
  readonly commitSha?: string;
  readonly reasonCode?: string;
}

/** Service operations for reviewing submitted changes and browsing immutable history. Merging is the service's own step (ADR-300). */
/** ADR-344: one result's latest check run, as the service authored it. */
export type ProjectCheckRun = import("@orchestra/schemas/wire/checks").ProjectCheckRunView;

export interface TaskUndoPreview {
  readonly workItemId: string;
  readonly keepCandidateId?: string;
  readonly previewKey: string;
  readonly targetCommit: string;
  readonly fileCount: number;
  readonly files: readonly string[];
  readonly taskCount: number;
  readonly tasks: readonly { readonly workItemId: string; readonly title: string }[];
}

export interface ProjectGitChangesPort {
  previewTaskUndo?(projectId: string, workItemId: string, keepCandidateId: string | undefined, signal: AbortSignal): Promise<TaskUndoPreview>;
  /** ADR-343: the local human undoes every merge of a request's results with one new commit. */
  undoRequest?(projectId: string, requestId: string, idempotencyKey: string): Promise<RequestUndoResult>;
  /** ADR-497: the local human undoes one Task's merges, or with `keepCandidateId` only those it sealed after that result. */
  undoTask?(projectId: string, workItemId: string, keepCandidateId: string | undefined, idempotencyKey: string, previewKey?: string): Promise<TaskUndoResult>;
  /** ADR-344: a result's latest check run with each command and the end of its output. */
  readChecks?(projectId: string, candidateId: string, signal: AbortSignal): Promise<ProjectCheckRun>;
  readHistory?(projectId: string, signal: AbortSignal, options?: { readonly revision?: string; readonly path?: string; readonly offset?: number }): Promise<GitCommitHistory>;
  readHistoryDiff?(projectId: string, revision: string, commit: string, signal: AbortSignal, path?: string): Promise<GitCommitHistoryDiff>;
  readSummary(projectId: string, candidateId: string, signal: AbortSignal): Promise<GitChangesSummary>;
  readDiff(projectId: string, candidateId: string, signal: AbortSignal, path?: string): Promise<GitDiff>;
}

/** Display metadata for one commit and its optional parent. */
export interface GitCommitHistoryEntry {
  readonly commitSha: string;
  readonly parentCommit?: string;
  readonly subject: string;
  readonly author: string;
  readonly committedAt: string;
}
/** Paged history fixed to a resolved revision and optional path filter. */
export interface GitCommitHistory {
  readonly revision: string;
  readonly path?: string;
  readonly offset: number;
  readonly entries: readonly GitCommitHistoryEntry[];
  readonly nextOffset?: number;
}
/** Patch for one history commit at the selected history revision. */
export interface GitCommitHistoryDiff {
  readonly revision: string;
  readonly commitSha: string;
  readonly parentCommit?: string;
  readonly path?: string;
  readonly patch: string;
  /** ADR-336: files the service left out of the patch, private or looking like they contain a credential. */
  readonly omittedFiles?: number;
}

/** Requires request/revision agreement, bounded unique commits and consistent next-page offsets. */
export function validateCommitHistory(value: unknown, expected: { readonly revision?: string; readonly path?: string; readonly offset?: number } = {}): GitCommitHistory {
  const item = historyObject(value, ["revision", "path", "offset", "entries", "nextOffset"]);
  historySha(item.revision);
  if ((expected.revision !== undefined && item.revision !== expected.revision) || item.path !== expected.path || item.offset !== (expected.offset ?? 0)) historyInvalid();
  if (item.path !== undefined) gitChangePath(item.path);
  if (!Array.isArray(item.entries) || item.entries.length > 50) historyInvalid();
  const seen = new Set<string>();
  for (const value of item.entries) {
    const entry = historyObject(value, ["commitSha", "parentCommit", "subject", "author", "committedAt"]);
    const sha = historySha(entry.commitSha);
    if (seen.has(sha)) historyInvalid();
    seen.add(sha);
    if (entry.parentCommit !== undefined) historySha(entry.parentCommit);
    for (const key of ["subject", "author"] as const) if (typeof entry[key] !== "string" || entry[key].length > (key === "subject" ? 4096 : 1024) || /[\u0000-\u001f\u007f]/u.test(entry[key])) historyInvalid();
    if (typeof entry.committedAt !== "string" || entry.committedAt.length > 64 || !Number.isFinite(Date.parse(entry.committedAt))) historyInvalid();
  }
  if (item.nextOffset !== undefined && (item.entries.length !== 50 || item.nextOffset !== (expected.offset ?? 0) + 50)) historyInvalid();
  return item as unknown as GitCommitHistory;
}

/** Binds a patch to the selected revision/commit/path and enforces both UTF-8 byte and line ceilings. */
export function validateCommitHistoryDiff(value: unknown, expected: { readonly revision: string; readonly commitSha: string; readonly path?: string }): GitCommitHistoryDiff {
  const item = historyObject(value, ["revision", "commitSha", "parentCommit", "path", "patch", "omittedFiles"]);
  if (item.revision !== expected.revision || item.commitSha !== expected.commitSha || item.path !== expected.path || typeof item.patch !== "string") historyInvalid();
  if (item.omittedFiles !== undefined && (!Number.isSafeInteger(item.omittedFiles) || (item.omittedFiles as number) < 1)) historyInvalid();
  historySha(item.revision); historySha(item.commitSha);
  if (item.parentCommit !== undefined) historySha(item.parentCommit);
  if (item.path !== undefined) gitChangePath(item.path);
  if (new TextEncoder().encode(item.patch).byteLength > 1_048_576 ||
      (item.patch === "" ? 0 : item.patch.split("\n").length - (item.patch.endsWith("\n") ? 1 : 0)) > 20_000) throw new Error("PROJECT_GIT_REVIEW_TOO_LARGE");
  return item as unknown as GitCommitHistoryDiff;
}
/** Rejects non-object history responses and fields outside the selected response shape. */
function historyObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) historyInvalid();
  return value as Record<string, unknown>;
}
/** Requires exact lowercase SHA-1 or SHA-256 object IDs in history responses. */
function historySha(value: unknown): string {
  if (typeof value !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) historyInvalid();
  return value;
}
/** Returns the shared invalid-review-response reason for malformed history data. */
function historyInvalid(): never { throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID"); }

/** Rejects absolute, traversing or reserved metadata paths before a review request reaches the service. */
export function gitChangePath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 2048 || /[\\:\u0000-\u001f\u007f]/u.test(value) ||
      value.split("/").some((part) => !part || part === "." || part === ".." || [".git", ".orchestra"].includes(part.toLowerCase()))) {
    throw new Error("PROJECT_GIT_REVIEW_RESPONSE_INVALID");
  }
  return value;
}
