/** UI Git read fixtures require explicit handlers and preserve AbortSignal identity for cancellation assertions. */

import type { GitChangeReference, GitChangesSummary, GitDiff, GitCommitHistory, GitCommitHistoryDiff, ProjectCheckRun, ProjectGitChangesPort, RequestUndoResult, TaskUndoResult } from "../../app/src/core/project-git-changes.js";

type SummaryRead = { projectId: string; candidateId: string; signal: AbortSignal };
type DiffRead = SummaryRead & { path?: string };

/** UI-159/160: exact scoped observations and explicitly scripted results, never estimated Git evidence. */
export class FakeProjectGitChanges implements ProjectGitChangesPort {
  readonly historyRequests: { projectId: string; signal: AbortSignal; revision?: string; path?: string; offset?: number }[] = [];
  readonly historyDiffRequests: { projectId: string; signal: AbortSignal; revision: string; commitSha: string; path?: string }[] = [];
  historyHandler?: (request: FakeProjectGitChanges["historyRequests"][number]) => Promise<GitCommitHistory>;
  historyDiffHandler?: (request: FakeProjectGitChanges["historyDiffRequests"][number]) => Promise<GitCommitHistoryDiff>;
  /** Record scoped history input, reject pre-aborted requests, and require a scripted history handler. */
  async readHistory(projectId: string, signal: AbortSignal, options: { revision?: string; path?: string; offset?: number } = {}): Promise<GitCommitHistory> {
    const request = { projectId, signal, ...options }; this.historyRequests.push(request); signal.throwIfAborted();
    if (this.historyHandler === undefined) throw new Error("PROJECT_GIT_FAKE_HISTORY_NOT_SCRIPTED");
    return this.historyHandler(request);
  }
  /** Record exact revision/commit/path input, check cancellation, and require a scripted diff handler. */
  async readHistoryDiff(projectId: string, revision: string, commitSha: string, signal: AbortSignal, path?: string): Promise<GitCommitHistoryDiff> {
    const request = { projectId, revision, commitSha, signal, ...(path === undefined ? {} : { path }) };
    this.historyDiffRequests.push(request); signal.throwIfAborted();
    if (this.historyDiffHandler === undefined) throw new Error("PROJECT_GIT_FAKE_HISTORY_DIFF_NOT_SCRIPTED");
    return this.historyDiffHandler(request);
  }
  readonly summaryRequests: SummaryRead[] = [];
  readonly diffRequests: DiffRead[] = [];
  summaryHandler?: (request: SummaryRead) => Promise<GitChangesSummary>;
  diffHandler?: (request: DiffRead) => Promise<GitDiff>;
  /** Record candidate coordinates, check cancellation, and require explicit summary evidence. */
  async readSummary(projectId: string, candidateId: string, signal: AbortSignal): Promise<GitChangesSummary> {
    const request = { projectId, candidateId, signal };
    this.summaryRequests.push(request);
    signal.throwIfAborted();
    if (this.summaryHandler === undefined) throw new Error("PROJECT_GIT_FAKE_CHANGESET_NOT_SCRIPTED");
    return this.summaryHandler(request);
  }
  /** Record candidate/path coordinates, check cancellation, and require an explicit patch reply. */
  async readDiff(projectId: string, candidateId: string, signal: AbortSignal, path?: string): Promise<GitDiff> {
    const request = { projectId, candidateId, signal, ...(path === undefined ? {} : { path }) };
    this.diffRequests.push(request);
    signal.throwIfAborted();
    if (this.diffHandler === undefined) throw new Error("PROJECT_GIT_FAKE_DIFF_NOT_SCRIPTED");
    return this.diffHandler(request);
  }
  readonly checksRequests: SummaryRead[] = [];
  checksHandler?: (request: SummaryRead) => Promise<ProjectCheckRun>;
  /** ADR-344: record the result read, check cancellation, and require an explicitly scripted check run. */
  async readChecks(projectId: string, candidateId: string, signal: AbortSignal): Promise<ProjectCheckRun> {
    const request = { projectId, candidateId, signal };
    this.checksRequests.push(request);
    signal.throwIfAborted();
    if (this.checksHandler === undefined) throw new Error("PROJECT_GIT_FAKE_CHECKS_NOT_SCRIPTED");
    return this.checksHandler(request);
  }
  readonly taskUndoRequests: { projectId: string; workItemId: string; keepCandidateId?: string; idempotencyKey: string }[] = [];
  taskUndoHandler?: (request: FakeProjectGitChanges["taskUndoRequests"][number]) => Promise<TaskUndoResult>;
  /** ADR-497: record a Task's undo or go-back and require an explicitly scripted outcome or refusal. */
  async undoTask(projectId: string, workItemId: string, keepCandidateId: string | undefined, idempotencyKey: string): Promise<TaskUndoResult> {
    const request = { projectId, workItemId, ...(keepCandidateId === undefined ? {} : { keepCandidateId }), idempotencyKey };
    this.taskUndoRequests.push(request);
    if (this.taskUndoHandler === undefined) throw new Error("PROJECT_GIT_FAKE_TASK_UNDO_NOT_SCRIPTED");
    return this.taskUndoHandler(request);
  }
  readonly undoRequests: { projectId: string; requestId: string; idempotencyKey: string }[] = [];
  undoHandler?: (request: FakeProjectGitChanges["undoRequests"][number]) => Promise<RequestUndoResult>;
  /** ADR-343: record the request undo and require an explicitly scripted outcome or refusal. */
  async undoRequest(projectId: string, requestId: string, idempotencyKey: string): Promise<RequestUndoResult> {
    const request = { projectId, requestId, idempotencyKey };
    this.undoRequests.push(request);
    if (this.undoHandler === undefined) throw new Error("PROJECT_GIT_FAKE_UNDO_NOT_SCRIPTED");
    return this.undoHandler(request);
  }
}

/** Build a fixed submitted-candidate reference without a real repository. */
export function gitChangeFixture(): GitChangeReference {
  return { sourceMessageId: "message-manager", candidateId: "candidate:work", workItemId: "task:work",
    agentId: "agent:one", attemptId: "attempt:one", baseCommit: "a".repeat(40), commitSha: "b".repeat(40),
    branch: "refs/heads/orchestra/cleanup", status: "candidateSubmitted",
    sealedAt: "2026-09-10T00:00:00.000Z", statusRecordedAt: "2026-09-10T00:00:00.000Z" };
}

/** Build a four-file summary including renamed and binary files for review presentation tests. */
export function gitChangesSummaryFixture(): GitChangesSummary {
  const { candidateId, baseCommit, commitSha } = gitChangeFixture();
  return { candidateId, baseCommit, commitSha, filesChanged: 4, additions: 8, deletions: 3, binaryFiles: 1,
    files: [
      { path: "src/app.ts", status: "modified", additions: 5, deletions: 3, binary: false },
      { path: "docs/new.md", previousPath: "docs/old.md", status: "renamed", additions: 0, deletions: 0, binary: false },
      { path: "assets/logo.png", status: "added", additions: null, deletions: null, binary: true },
      { path: "README.md", status: "added", additions: 3, deletions: 0, binary: false },
    ] };
}
