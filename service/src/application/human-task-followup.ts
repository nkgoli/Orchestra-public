/** PM-134/FR-GIT-001: compile only the recipient's declared action for one persisted human reply. */
import {
  parseHumanTaskFollowupDecision, type HumanTaskDirection, type HumanTaskFollowupDecision,
  type HumanTaskFollowupEnvelope, type TaskGitContract, type WorkItemState,
} from "../domain/index.js";
import type { ManagerJiraAction } from "../ports/index.js";

export type { HumanTaskFollowupEnvelope } from "../domain/index.js";

/** The available operations are capabilities, not a service-selected interpretation of the message. */
export function humanTaskFollowupActions(state: WorkItemState, envelope: HumanTaskFollowupEnvelope): readonly HumanTaskFollowupDecision["action"][] {
  const contract = state.executionContract;
  if (contract === undefined || contract.action !== "work" || contract.deliberation !== undefined || contract.reviewTask !== undefined ||
    contract.remoteExecution !== undefined || contract.git === undefined && contract.artifactPolicy === "workspaceChanges" ||
    contract.git !== undefined && envelope.candidate === undefined) return ["answer"];
  const actions: HumanTaskFollowupDecision["action"][] = ["answer", "continue"];
  if (contract.action === "work" && contract.artifactPolicy !== "evidenceOnly" && envelope.candidate !== undefined && envelope.repository !== undefined) actions.push("integrate");
  return actions;
}

/** Validates the settled Task and recipient binding, then compiles the recipient-selected answer, continuation or integration while preserving human authorship. */
export function compileHumanTaskFollowup(state: WorkItemState, envelope: HumanTaskFollowupEnvelope, value: HumanTaskFollowupDecision): {
  readonly actions: readonly ManagerJiraAction[];
  readonly humanDirection: HumanTaskDirection;
  readonly git?: TaskGitContract;
} {
  const decision = parseHumanTaskFollowupDecision(value);
  const owner = state.assignments.findLast(({ active }) => active)?.owner;
  if (state.id !== envelope.workItemId || state.projectId !== envelope.projectId || state.version !== envelope.expectedVersion ||
    state.kind === "epic" || state.kind === "feature" || owner?.kind !== "agent" || owner.id !== envelope.agentId ||
    !["VERIFYING", "RESOLVED", "CLOSED"].includes(state.lifecycle)) fail("HUMAN_TASK_FOLLOWUP_BINDING_CHANGED");
  const humanDirection: HumanTaskDirection = { actorId: envelope.actorId, sourceMessageId: envelope.sourceMessageId,
    commandKind: "followup", completion: "onValidatedSubmission", followup: {
      instructions: envelope.instructions, taskVersion: envelope.expectedVersion,
      ...(envelope.sourceReportId === undefined ? {} : { sourceMessageId: envelope.sourceReportId }), artifactRefs: [...envelope.artifactRefs],
    } };
  if (decision.action === "answer") return { actions: [], humanDirection };
  if (!humanTaskFollowupActions(state, envelope).includes(decision.action)) fail("HUMAN_TASK_FOLLOWUP_ACTION_UNAVAILABLE");
  const contract = state.executionContract!;
  let git = contract.git;
  if (git !== undefined) {
    const candidate = envelope.candidate;
    const repository = envelope.repository;
    if (candidate === undefined || repository === undefined || git.repositoryId !== repository.repositoryId ||
      git.repositoryGeneration !== repository.repositoryGeneration) fail("HUMAN_TASK_FOLLOWUP_RESULT_UNAVAILABLE");
    git = decision.action === "integrate" ? {
      repositoryId: repository.repositoryId, repositoryGeneration: repository.repositoryGeneration,
      operation: "work", baseCommit: repository.headCommit, targetRef: repository.integrationRef, expectedTargetCommit: repository.headCommit,
      sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha, workItemVersion: state.version }],
    } : {
      repositoryId: repository.repositoryId, repositoryGeneration: repository.repositoryGeneration,
      operation: "work", baseCommit: candidate.commitSha, baseCandidate: { candidateId: candidate.candidateId, workItemVersion: state.version },
      ...(contract.git?.historyPolicy === undefined ? {} : { historyPolicy: contract.git.historyPolicy }),
      ...(contract.git?.ownedPaths === undefined ? {} : { ownedPaths: [...contract.git.ownedPaths] }),
      ...(contract.git?.sharedCheckout === undefined ? {} : { sharedCheckout: contract.git.sharedCheckout }),
    };
  }
  const reason = `Human Task reply ${envelope.sourceMessageId}`;
  const common = { workItemId: state.id, reason };
  /** Reopen or request changes first; the following same-owner handover must target the resulting Task version. */
  const lifecycle: ManagerJiraAction = state.lifecycle === "VERIFYING"
    ? { ...common, clientRef: "reply-request-changes", action: "requestChanges", expectedVersion: state.version,
      affectedCheckKeys: [...new Set(state.checks.map(({ key }) => key))] }
    : { ...common, clientRef: "reply-reopen", action: "reopen", expectedVersion: state.version, target: "IN_PROGRESS" };
  const githubOperations = [...new Set([...(contract.githubOperations ?? []), ...(decision.githubPublish ? ["repositoryPublish" as const] : [])])];
  const handover: ManagerJiraAction = { ...common, clientRef: "reply-handover", action: "handover", expectedVersion: state.version + 1,
    agentId: envelope.agentId, kind: state.kind, taskAction: contract.action,
    ...(contract.artifactPolicy === undefined ? {} : { artifactPolicy: contract.artifactPolicy }),
    ...(contract.previewOperationBudget === undefined ? {} : { previewOperationBudget: contract.previewOperationBudget }),
    ...(git === undefined ? {} : { git }), ...(githubOperations.length === 0 ? {} : { githubOperations }),
    acceptanceCriteria: [...contract.acceptanceCriteria], evidenceRequirements: [...contract.evidenceRequirements], stopCondition: contract.stopCondition };
  return { actions: [lifecycle, handover], humanDirection, ...(git === undefined ? {} : { git }) };
}

/** Rejects changed follow-up bindings or unavailable actions with the exact typed reason. */
function fail(code: string): never { throw new Error(code); }
