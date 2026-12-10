/** ADR-300: a finished Task's submitted changes merge into the project branch before the Task closes, through the direct merge (ADR-241). No model, Task or push is involved. ADR-344: the human's checks run first and may hold the merge. */
import { taskGitHasTarget, type ProjectCheckResult, type WorkItemState } from "../domain/index.js";
import type { CandidateMergeService, CandidateMergeStatus } from "./candidate-merge.js";
import type { ProjectCheckService } from "./project-checks.js";
import type { ProjectGitMergeConflict } from "../ports/index.js";

/** What happened to a finished Task's submitted changes. */
export type TaskResultMergeOutcome =
  /** The result carries no committed Git changes, so there is nothing to merge. */
  | { readonly status: "none" }
  /** This runtime has no project Git, so the Task closes as before. */
  | { readonly status: "unavailable" }
  | { readonly status: "merged"; readonly candidateId: string; readonly targetRef: string; readonly targetCommit: string }
  /** ADR-344: the project's checks are running and hold the merge; the result settles when they end. */
  | { readonly status: "waiting"; readonly candidateId: string }
  /** Not merged. The Task stays open so the Agent can have the conflict resolved or retry once the obstacle is gone. */
  | { readonly status: "blocked"; readonly candidateId: string; readonly reasonCode: string; readonly targetRef?: string;
    readonly targetCommit?: string; readonly targetRepositoryPath?: string;
    /** Exact previous conflict facts, separate from the currently observed target. */
    readonly mergeConflict?: ProjectGitMergeConflict;
    /** ADR-344: which checks failed and how their output ends, for the Agent. */
    readonly detail?: string };

/** The submitted candidate's commits, or undefined when this runtime cannot merge. */
export interface TaskResultMergeDependencies {
  readonly candidate: (projectId: string, candidateId: string) => Promise<{
    readonly baseCommit: string;
    readonly commitSha: string;
    readonly changedPaths?: readonly string[];
  } | undefined>;
  readonly merges: Pick<CandidateMergeService, "read" | "submit">;
  /** ADR-344: the human's checks; absent where a runtime has none. */
  readonly checks?: Pick<ProjectCheckService, "gate">;
}

const CANDIDATE_REFERENCE = "artifact:git-candidate:";

/** Merge one Task result at a time per project, since every merge moves the same project branch. */
export class TaskResultMergeService {
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(private readonly dependencies: TaskResultMergeDependencies) {}

  /**
   * Merge the latest submitted candidate of a finished Task. Automatic settlement passes
   * `retryBlocked: false`, so a merge that was blocked is reported again instead of rerun on
   * every pass; the Agent's accept_work passes true to try again.
   */
  merge(state: WorkItemState, options: { readonly retryBlocked: boolean }): Promise<TaskResultMergeOutcome> {
    const candidateId = submittedCandidate(state);
    if (candidateId === undefined) return Promise.resolve({ status: "none" });
    const git = state.executionContract?.git;
    const targetRef = git !== undefined && taskGitHasTarget(git) ? git.targetRef : undefined;
    const run = (this.#queues.get(state.projectId) ?? Promise.resolve()).catch(() => undefined)
      .then(() => this.#merge(state.projectId, candidateId, options.retryBlocked, targetRef));
    this.#queues.set(state.projectId, run);
    void run.finally(() => { if (this.#queues.get(state.projectId) === run) this.#queues.delete(state.projectId); }).catch(() => undefined);
    return run;
  }

  /**
   * ADR-344: start the checks of a just-submitted result, so they are done by the time it settles or is reviewed. Nothing
   * merges here; a result without changes runs no checks.
   */
  async prepare(state: WorkItemState): Promise<void> {
    const candidateId = submittedCandidate(state);
    if (candidateId === undefined || this.dependencies.checks === undefined) return;
    const candidate = await this.dependencies.candidate(state.projectId, candidateId);
    if (candidate === undefined || candidate.commitSha === candidate.baseCommit || candidate.changedPaths?.length === 0) return;
    await this.dependencies.checks.gate(state.projectId, candidateId, { rerun: false });
  }

  /** Target-bound results require observed integration even when their commits change only history; checks still follow tree changes. */
  async #merge(projectId: string, candidateId: string, retryBlocked: boolean, targetRef?: string): Promise<TaskResultMergeOutcome> {
    try {
      const candidate = await this.dependencies.candidate(projectId, candidateId);
      if (candidate === undefined) return targetRef === undefined ? { status: "unavailable" }
        : { status: "blocked", candidateId, targetRef, reasonCode: "PROJECT_GIT_MERGE_UNAVAILABLE" };
      const noTreeChanges = candidate.commitSha === candidate.baseCommit || candidate.changedPaths?.length === 0;
      if (noTreeChanges && targetRef === undefined) return { status: "none" };
      const current = await this.dependencies.merges.read(projectId, candidateId);
      if (targetRef !== undefined && current.targetRef !== targetRef) {
        return { status: "blocked", candidateId, targetRef, reasonCode: "PROJECT_GIT_MERGE_CONTRACT_CHANGED" };
      }
      if (current.status === "blocked" && !retryBlocked) return outcome(current);
      // ADR-344: changes already in the branch need no checks; the Agent accepting again runs failed checks once more.
      if (!noTreeChanges && current.status !== "merged" && current.status !== "unchanged") {
        const gate = await this.dependencies.checks?.gate(projectId, candidateId, { rerun: retryBlocked });
        if (gate?.status === "waiting") return { status: "waiting", candidateId };
        if (gate?.status === "failed") return { status: "blocked", candidateId, reasonCode: "PROJECT_CHECKS_FAILED", detail: checkFailures(gate.results) };
      }
      let status = await this.dependencies.merges.submit(projectId, candidateId);
      // The project branch moved between observation and merge, and the merge stopped before
      // touching anything (ADR-241). Merge once more against the new head.
      if (status.status === "blocked" && status.reasonCode === "PROJECT_GIT_MERGE_TARGET_CHANGED" &&
          (targetRef === undefined || status.targetRef === targetRef)) {
        status = await this.dependencies.merges.submit(projectId, candidateId);
      }
      if (targetRef !== undefined && status.targetRef !== targetRef) {
        return { status: "blocked", candidateId, targetRef, reasonCode: "PROJECT_GIT_MERGE_CONTRACT_CHANGED" };
      }
      return outcome(status);
    } catch (error) {
      return { status: "blocked", candidateId, reasonCode: reasonCode(error) };
    }
  }
}

/** The candidate the Task's latest submission names, if any. */
function submittedCandidate(state: WorkItemState): string | undefined {
  const reference = state.submissions.at(-1)?.artifactRefs.find(ref => ref.startsWith(CANDIDATE_REFERENCE));
  return reference?.slice(CANDIDATE_REFERENCE.length);
}

/** ADR-344: name each check that did not pass, with the end of its output, within a bound the Agent's notice can carry. */
export function checkFailures(results: readonly ProjectCheckResult[]): string {
  const failed = results.filter(result => result.status !== "passed" && result.status !== "skipped");
  const each = Math.floor(3_000 / Math.max(1, failed.length));
  return failed.map(result => {
    const how = result.status === "timedOut" ? "timed out" : result.status === "error" ? `could not run (${result.reasonCode ?? "error"})`
      : `failed${result.exitCode === undefined ? "" : ` with exit code ${result.exitCode}`}`;
    const output = (result.output ?? "").trim();
    return `Check "${result.name}" (${result.command}) ${how}.${output === "" ? "" : ` Output ends:\n${output.slice(-each)}`}`;
  }).join("\n\n").slice(0, 4_000);
}

/** Only an observed ancestry result counts as merged; every other state is a typed block. */
function outcome(status: CandidateMergeStatus): TaskResultMergeOutcome {
  if (status.status === "merged" || status.status === "unchanged") {
    return { status: "merged", candidateId: status.candidateId, targetRef: status.targetRef, targetCommit: status.targetCommit };
  }
  return { status: "blocked", candidateId: status.candidateId, targetRef: status.targetRef,
    targetCommit: status.targetCommit,
    ...(status.targetRepositoryPath === undefined ? {} : { targetRepositoryPath: status.targetRepositoryPath }),
    ...(status.mergeConflict === undefined ? {} : { mergeConflict: status.mergeConflict }),
    reasonCode: status.reasonCode ?? "PROJECT_GIT_MERGE_INCOMPLETE" };
}

/** Keep typed codes only; never carry command output, paths or secrets. */
function reasonCode(error: unknown): string {
  const raw = error && typeof error === "object" && "orchestraReasonCode" in error ? String(error.orchestraReasonCode)
    : error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(raw) ? raw : "PROJECT_GIT_MERGE_UNAVAILABLE";
}
