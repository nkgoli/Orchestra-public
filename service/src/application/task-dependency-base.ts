/** ADR-283: a dependent Task starts from the work it depends on, not from the project head recorded when it was filed. */
import { MAX_TASK_GIT_SOURCE_CANDIDATES, type TaskGitContract, type WorkItemState } from "../domain/index.js";
import type { ProjectGitCommitCandidate } from "../ports/index.js";

const CANDIDATE_REF = "artifact:git-candidate:";

/** Pick the committed result cited by the dependency's current submission. */
export function dependencyCandidateId(dependency: WorkItemState): string | undefined {
  return dependency.submissions.at(-1)?.artifactRefs.find(ref => ref.startsWith(CANDIDATE_REF))?.slice(CANDIDATE_REF.length);
}

/** Only an ordinary work checkout without an explicit source needs Git binding at dependency settlement. */
export function needsDependencyGitBinding(git: TaskGitContract): boolean {
  return git.operation === "work" && git.baseCandidate === undefined && git.sourceCandidates === undefined && git.upstreamSource === undefined;
}

/** Preserve the exact missing prerequisite or authoring limit in the Manager's settlement receipt. */
export class TaskDependencyGitError extends Error {
  constructor(readonly reasonCode: "PROJECT_GIT_DEPENDENCY_SOURCE_LIMIT" | "PROJECT_GIT_CANDIDATE_UNAVAILABLE", detail: string) { super(detail); }
}

/**
 * Choose the Git starting point for a dependent Task as its dependencies complete.
 *
 * - A non-publishing Task with exactly one dependency that submitted a committed result
 *   starts from that commit. With several, it starts from the current project head and
 *   must merge them all (ADR-285). With none, it starts from the current head, which
 *   already holds any published work.
 * - A publishing Task starts from the current head with a fresh target fence, and names
 *   every committed dependency result as a source to merge (at most 16).
 * Returns undefined when the authored contract must stay as it is: another repository
 * binding, or an explicit base or source selection.
 */
export function dependencyStartGit(input: {
  readonly git: TaskGitContract;
  readonly repository: { readonly repositoryId: string; readonly repositoryGeneration: number; readonly headCommit: string };
  readonly candidates: readonly ProjectGitCommitCandidate[];
  readonly dependencies: readonly WorkItemState[];
}): TaskGitContract | undefined {
  const { git, repository } = input;
  if (!needsDependencyGitBinding(git) ||
      git.repositoryId !== repository.repositoryId || git.repositoryGeneration !== repository.repositoryGeneration) return undefined;
  const results = input.dependencies.flatMap((dependency) => {
    const submission = dependency.submissions.at(-1);
    const candidateId = dependencyCandidateId(dependency);
    if (candidateId === undefined) return [];
    const candidate = input.candidates.find((entry) => entry.candidateId === candidateId && entry.workItemId === dependency.id &&
      entry.repositoryId === repository.repositoryId && entry.repositoryGeneration === repository.repositoryGeneration &&
      entry.agentId === submission?.submittedBy.id && entry.attemptId === submission?.submittedBy.agentAttemptId);
    if (candidate === undefined) throw new TaskDependencyGitError("PROJECT_GIT_CANDIDATE_UNAVAILABLE",
      `Check the submitted Git candidate ${candidateId} for prerequisite ${dependency.id} and its repository binding before starting this Task.`);
    return [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha, workItemVersion: dependency.version }];
  });
  const sources = [...new Map(results.map(result => [result.commitSha, result])).values()];
  if (sources.length > MAX_TASK_GIT_SOURCE_CANDIDATES) throw new TaskDependencyGitError("PROJECT_GIT_DEPENDENCY_SOURCE_LIMIT",
    `This Task requires ${sources.length} distinct committed Git sources. Its checkout supports ${MAX_TASK_GIT_SOURCE_CANDIDATES}. Identify an integrated result covering the prerequisites before reassigning it.`);
  const common = { repositoryId: git.repositoryId, repositoryGeneration: git.repositoryGeneration, operation: "work" as const,
    ...(git.ownedPaths === undefined ? {} : { ownedPaths: [...git.ownedPaths] }),
    ...(git.sharedCheckout === undefined ? {} : { sharedCheckout: git.sharedCheckout }) };
  if (git.targetRef !== undefined) {
    return { ...common, baseCommit: repository.headCommit, targetRef: git.targetRef, expectedTargetCommit: repository.headCommit,
      ...(sources.length === 0 ? {} : { sourceCandidates: sources }) };
  }
  const history = git.historyPolicy === undefined ? {} : { historyPolicy: git.historyPolicy };
  if (sources.length === 1) {
    const { candidateId, commitSha, workItemVersion } = sources[0]!;
    return { ...common, ...history, baseCommit: commitSha, baseCandidate: { candidateId, workItemVersion } };
  }
  // ADR-285: a Task that depends on several code results merges them on its own branch.
  if (sources.length > 1) return { ...common, baseCommit: repository.headCommit, sourceCandidates: sources };
  return { ...common, ...history, baseCommit: repository.headCommit };
}
