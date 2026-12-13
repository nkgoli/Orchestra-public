/** Versioned authored plans and explicit human acceptance; proposals retain their exact Requirement Set binding and execution contracts. */
import { isTaskDesignSkill, type TaskDesignSkill } from "./task-design-skill.js";
import { validPreviewArtifactPolicy } from "./task-artifact-policy.js";
import { validReviewedAssets } from "./reviewed-asset.js";
import { validHelperProfileIds } from "./subagent.js";

import type { ActorRef } from "./platform-event.js";
import { parseGitHubWriteOperations } from "./project-github.js";
import { parseTaskGitUpstreamRefresh } from "./project-git-upstream.js";
import { validateTaskGitContract, type TaskGitContract } from "./task-git-contract.js";
import type {
  AgentDeliberationContract,
  WorkArtifactPolicy,
  WorkItemKind,
} from "./work-item.js";
import {
  validateReviewTaskContract,
  type ReviewTaskContract,
} from "./task-review.js";
import {
  validateRemoteTaskExecutionPlacement,
  type RemoteTaskExecutionPlacement,
} from "./remote-task-execution.js";
import type {
  ApprovedRequirementSetBinding,
} from "./requirement-set-binding.js";

export const PLAN_VERSION_EVENT_SCHEMA =
  "orchestra.plan-version.transitioned.v1";

/** Authored executable Task entry, with traceable requirement keys and optional exact execution/review placement. */
export interface PlanVersionTask {
  readonly taskId: string;
  readonly taskKey: string;
  readonly taskHash: string;
  readonly milestoneId: string;
  readonly featureId: string;
  readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
  readonly titleRef: string;
  readonly descriptionRef: string;
  readonly title?: string;
  readonly description?: string;
  readonly requirementKeys: readonly string[];
  readonly acceptanceCriterionKeys: readonly string[];
  /** Additive Manager-authored execution contract for 1.5 reviewable plans. */
  readonly action?: "work" | "publishPreview" | "verifyPreview";
  readonly artifactPolicy?: WorkArtifactPolicy;
  readonly designSkill?: TaskDesignSkill;
  readonly helperProfileIds?: readonly string[];
  readonly reviewedAssets?: readonly import("./reviewed-asset.js").ReviewedAssetBinding[];
  readonly git?: TaskGitContract;
  readonly previewOperationBudget?: number;
  readonly githubOperations?: readonly import("./project-github.js").GitHubWriteOperation[];
  /** Exact Lead-authored local-source capture command; no shell or integration grant. */
  readonly gitUpstreamRefresh?: import("./project-git-upstream.js").ProjectGitUpstreamRefreshCommand;
  readonly assignedAgentId?: string;
  readonly dependsOnTaskIds?: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly evidenceRequirements?: readonly string[];
  readonly stopCondition?: string;
  readonly reviewTask?: ReviewTaskContract;
  readonly expectedArtifacts?: readonly string[];
  readonly riskRefs?: readonly string[];
  readonly remoteExecution?: RemoteTaskExecutionPlacement;
  readonly deliberation?: AgentDeliberationContract;
}

/** Plan hierarchy and narrative context; templateKind describes provenance rather than selecting an execution workflow. */
export interface PlanVersionContent {
  readonly objectiveRef: string;
  readonly templateKind: "softwareDelivery" | "research" | "managerAuthored";
  readonly templateVersion: string;
  readonly milestones: readonly {
    readonly milestoneId: string;
    readonly titleRef: string;
    readonly featureIds: readonly string[];
    readonly title?: string;
    readonly description?: string;
    readonly descriptionRef?: string;
  }[];
  readonly features: readonly {
    readonly featureId: string;
    readonly milestoneId: string;
    readonly titleRef: string;
    readonly title?: string;
    readonly description?: string;
    /** Additive manager-authored Jira metadata (ADR-071/072). */
    readonly descriptionRef?: string | undefined;
    readonly assignedAgentId?: string | undefined;
    readonly dependsOnFeatureIds?: readonly string[] | undefined;
    /** External accepted Feature linked by corrective lineage (ADR-079). */
    readonly supersedesFeatureId?: string | undefined;
    readonly action?: "work" | "publishPreview" | "verifyPreview";
    readonly artifactPolicy?: WorkArtifactPolicy;
    readonly designSkill?: TaskDesignSkill;
    readonly helperProfileIds?: readonly string[];
    readonly reviewedAssets?: readonly import("./reviewed-asset.js").ReviewedAssetBinding[];
    readonly git?: TaskGitContract;
    readonly previewOperationBudget?: number;
    readonly githubOperations?: readonly import("./project-github.js").GitHubWriteOperation[];
    /** Exact Lead-authored local-source capture command; no shell or integration grant. */
    readonly gitUpstreamRefresh?: import("./project-git-upstream.js").ProjectGitUpstreamRefreshCommand;
    readonly acceptanceCriteria?: readonly string[];
    readonly evidenceRequirements?: readonly string[];
    readonly stopCondition?: string;
    readonly reviewTask?: ReviewTaskContract;
    readonly expectedArtifacts?: readonly string[];
    readonly riskRefs?: readonly string[];
    readonly remoteExecution?: RemoteTaskExecutionPlacement;
    readonly deliberation?: AgentDeliberationContract;
    readonly taskIds: readonly string[];
  }[];
  readonly tasks: readonly PlanVersionTask[];
  readonly assumptions: readonly string[];
  readonly openQuestions: readonly string[];
  readonly risks?: readonly string[];
}

/** One proposed plan version and its source/author coordinates; later proposals append instead of replacing it. */
export interface PlanVersionRecord {
  readonly id: string;
  readonly ordinal: number;
  readonly contentHash: string;
  readonly requirementSetBinding: ApprovedRequirementSetBinding;
  readonly content: PlanVersionContent;
  readonly authoredBy: ActorRef;
  readonly contextReceiptId: string;
  readonly policyVersion: string;
  readonly proposedAt: string;
  readonly parentVersionId?: string;
}

/** Explicitly accepted version and content hash, bound to a human action and approval version. */
export interface AcceptedPlanVersion {
  readonly versionId: string;
  readonly ordinal: number;
  readonly contentHash: string;
  readonly requirementSetBinding: ApprovedRequirementSetBinding;
  readonly actionHash: string;
  readonly approvalVersion: string;
  readonly acceptedBy: ActorRef;
  readonly acceptedAt: string;
  /** Durable transport coordinate used to recognize an exact human retry. */
  readonly reasonRef?: string;
}

/** Aggregate history plus the currently accepted head; a new proposal leaves that head unchanged. */
export interface PlanVersionState {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly version: number;
  readonly versions: readonly PlanVersionRecord[];
  readonly acceptedHead?: AcceptedPlanVersion;
}

/** Full next aggregate state and prior version to append as a Plan event. */
export interface PlanVersionTransition {
  readonly type: typeof PLAN_VERSION_EVENT_SCHEMA;
  readonly action: "proposed" | "accepted" | "redelivery_probe";
  readonly previousVersion: number;
  readonly state: PlanVersionState;
}

/** Authored proposal with a stable version ID and optional parent from the same Plan history. */
export interface ProposePlanVersionInput {
  readonly planId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly versionId: string;
  readonly ordinal: number;
  readonly contentHash: string;
  readonly requirementSetBinding: ApprovedRequirementSetBinding;
  readonly content: PlanVersionContent;
  readonly authoredBy: ActorRef;
  readonly contextReceiptId: string;
  readonly policyVersion: string;
  readonly proposedAt: string;
  readonly parentVersionId?: string;
}

/** Acceptance of one exact content hash; callers resolve authenticated human identity before invoking the domain operation. */
export interface AcceptPlanVersionInput {
  readonly versionId: string;
  readonly expectedContentHash: string;
  readonly actionHash: string;
  readonly approvalVersion: string;
  readonly acceptedBy: ActorRef;
  readonly acceptedAt: string;
  readonly reasonRef?: string;
}

/** Signals malformed hierarchy, contract input or stored Plan history. */
export class PlanVersionInvariantError extends Error {
  override readonly name = "PlanVersionInvariantError";
}

/** Distinguishes a refused acceptance from invalid proposal data. */
export class PlanVersionGateError extends Error {
  override readonly name = "PlanVersionGateError";
}

/** Validates the authored hierarchy, rejects identity changes and duplicate IDs, then appends while preserving any accepted head. */
export function proposePlanVersion(
  current: PlanVersionState | undefined,
  input: ProposePlanVersionInput,
): PlanVersionTransition {
  validateProposal(input);
  if (
    current !== undefined &&
    (current.tenantId !== input.tenantId ||
      current.projectId !== input.projectId ||
      current.id !== input.planId)
  ) {
    throw new PlanVersionInvariantError("Plan Version aggregate identity changed");
  }
  if (current?.versions.some(({ id }) => id === input.versionId)) {
    throw new PlanVersionInvariantError("Plan Version ID already exists");
  }
  if (
    input.parentVersionId !== undefined &&
    current?.versions.some(({ id }) => id === input.parentVersionId) !== true
  ) {
    throw new PlanVersionInvariantError("Plan parent Version is missing");
  }
  const previousVersion = current?.version ?? 0;
  const record: PlanVersionRecord = {
    id: input.versionId,
    ordinal: input.ordinal,
    contentHash: input.contentHash,
    requirementSetBinding: input.requirementSetBinding,
    content: input.content,
    authoredBy: input.authoredBy,
    contextReceiptId: input.contextReceiptId,
    policyVersion: input.policyVersion,
    proposedAt: input.proposedAt,
    ...(input.parentVersionId === undefined
      ? {}
      : { parentVersionId: input.parentVersionId }),
  };
  return {
    type: PLAN_VERSION_EVENT_SCHEMA,
    action: "proposed",
    previousVersion,
    state: {
      id: input.planId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      version: previousVersion + 1,
      versions: [...(current?.versions ?? []), record],
      ...(current?.acceptedHead === undefined
        ? {}
        : { acceptedHead: current.acceptedHead }),
    },
  };
}

/** Requires a human actor and matching proposed content hash, then records the accepted head without rewriting proposal history. */
export function acceptPlanVersion(
  current: PlanVersionState,
  input: AcceptPlanVersionInput,
): PlanVersionTransition {
  if (input.acceptedBy.kind !== "human") {
    throw new PlanVersionGateError("Plan acceptance requires human authority");
  }
  const target = current.versions.find(({ id }) => id === input.versionId);
  if (target === undefined) {
    throw new PlanVersionGateError("Plan Version not found");
  }
  if (target.contentHash !== input.expectedContentHash) {
    throw new PlanVersionGateError("Plan Version content hash changed");
  }
  if (current.acceptedHead?.versionId === input.versionId) {
    throw new PlanVersionGateError("Plan Version is already accepted");
  }
  requireText(input.actionHash, "actionHash");
  requireText(input.approvalVersion, "approvalVersion");
  requireText(input.acceptedAt, "acceptedAt");
  return {
    type: PLAN_VERSION_EVENT_SCHEMA,
    action: "accepted",
    previousVersion: current.version,
    state: {
      ...current,
      version: current.version + 1,
      acceptedHead: {
        versionId: target.id,
        ordinal: target.ordinal,
        contentHash: target.contentHash,
        requirementSetBinding: target.requirementSetBinding,
        actionHash: input.actionHash,
        approvalVersion: input.approvalVersion,
        acceptedBy: input.acceptedBy,
        acceptedAt: input.acceptedAt,
        ...(input.reasonRef === undefined ? {} : { reasonRef: input.reasonRef }),
      },
    },
  };
}

/** Requires schema, previous version and aggregate sequence to agree before accepting each stored state. */
export function replayPlanVersion(
  events: readonly {
    readonly schema: string;
    readonly aggregate: { readonly sequence: number };
    readonly payload: object;
  }[],
): PlanVersionState {
  let state: PlanVersionState | undefined;
  for (const event of events) {
    const transition = readPlanVersionTransition(event);
    if (
      event.schema !== PLAN_VERSION_EVENT_SCHEMA ||
      transition.previousVersion !== (state?.version ?? 0) ||
      transition.state.version !== event.aggregate.sequence
    ) {
      throw new PlanVersionInvariantError("invalid Plan Version event sequence");
    }
    state = transition.state;
  }
  if (state === undefined) {
    throw new PlanVersionInvariantError("Plan Version history is empty");
  }
  return state;
}

/** Uses the complete transition as the event payload, including its optimistic-concurrency version. */
export function planVersionPayload(
  transition: PlanVersionTransition,
): PlanVersionTransition {
  return transition;
}

/** Checks the outer transition shape; replay checks stream ordering separately. */
function readPlanVersionTransition(event: {
  readonly payload: object;
}): PlanVersionTransition {
  const value = event.payload as Partial<PlanVersionTransition>;
  if (
    value.type !== PLAN_VERSION_EVENT_SCHEMA ||
    typeof value.action !== "string" ||
    typeof value.previousVersion !== "number" ||
    typeof value.state !== "object" ||
    value.state === null
  ) {
    throw new PlanVersionInvariantError("invalid Plan Version event payload");
  }
  return value as PlanVersionTransition;
}

/** Checks scoped Requirement Set binding, unique hierarchy IDs, referenced parents/dependencies and supported execution contracts. */
function validateProposal(input: ProposePlanVersionInput): void {
  for (const value of [
    input.planId,
    input.tenantId,
    input.projectId,
    input.versionId,
    input.contentHash,
    input.contextReceiptId,
    input.policyVersion,
    input.proposedAt,
    input.content.objectiveRef,
    input.content.templateVersion,
  ]) {
    requireText(value, "Plan Version field");
  }
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 1) {
    throw new PlanVersionInvariantError("Plan Version ordinal must be positive");
  }
  const binding = input.requirementSetBinding;
  if (
    binding.tenantId !== input.tenantId ||
    binding.projectId !== input.projectId ||
    binding.requirementSetOrdinal < 1
  ) {
    throw new PlanVersionInvariantError(
      "Plan Version Requirement Set binding is invalid",
    );
  }
  if (input.content.tasks.length === 0) {
    throw new PlanVersionInvariantError("Plan Version must contain a task");
  }
  const milestoneIds = unique(
    input.content.milestones.map(({ milestoneId }) => milestoneId),
    "milestone",
  );
  const featureIds = unique(
    input.content.features.map(({ featureId }) => featureId),
    "feature",
  );
  const taskIds = unique(
    input.content.tasks.map(({ taskId }) => taskId),
    "task",
  );
  for (const feature of input.content.features) {
    parseGitHubWriteOperations(feature.githubOperations);
    parseTaskGitUpstreamRefresh(feature.gitUpstreamRefresh, feature.action, feature.git, feature.remoteExecution);
    if (
      !milestoneIds.has(feature.milestoneId) ||
      feature.taskIds.some((id) => !taskIds.has(id)) ||
      (feature.dependsOnFeatureIds ?? []).some(
        (id) => id === feature.featureId || !featureIds.has(id),
      ) ||
      feature.supersedesFeatureId === feature.featureId ||
      (feature.designSkill !== undefined && !isTaskDesignSkill(feature.designSkill)) ||
      (feature.reviewedAssets !== undefined && !validReviewedAssets(feature.reviewedAssets)) ||
      (feature.helperProfileIds !== undefined && !validHelperProfileIds(feature.helperProfileIds)) ||
      !validArtifactPolicy(feature.artifactPolicy) ||
      !validPreviewArtifactPolicy(feature.action, feature.artifactPolicy) ||
      !validPreviewOperationBudget(feature.previewOperationBudget) ||
      !validRemoteTaskExecution(feature.remoteExecution) ||
      !validGit(feature.git, feature) ||
      !validReviewTask(feature.reviewTask)
    ) {
      throw new PlanVersionInvariantError("Plan hierarchy is not closed");
    }
  }
  for (const task of input.content.tasks) {
    parseGitHubWriteOperations(task.githubOperations);
    parseTaskGitUpstreamRefresh(task.gitUpstreamRefresh, task.action, task.git, task.remoteExecution);
    if (
      !milestoneIds.has(task.milestoneId) ||
      !featureIds.has(task.featureId) ||
      task.requirementKeys.length === 0 ||
      task.acceptanceCriterionKeys.length === 0
    ) {
      throw new PlanVersionInvariantError("Plan task binding is incomplete");
    }
    if (
      task.dependsOnTaskIds?.some(
        (id) => id === task.taskId || !taskIds.has(id),
      ) ||
      (task.action !== undefined &&
        !["work", "publishPreview", "verifyPreview"].includes(task.action)) ||
      (task.designSkill !== undefined && !isTaskDesignSkill(task.designSkill)) ||
      (task.reviewedAssets !== undefined && !validReviewedAssets(task.reviewedAssets)) ||
      (task.helperProfileIds !== undefined && !validHelperProfileIds(task.helperProfileIds)) ||
      !validArtifactPolicy(task.artifactPolicy) ||
      !validPreviewArtifactPolicy(task.action, task.artifactPolicy) ||
      !validPreviewOperationBudget(task.previewOperationBudget) ||
      !validRemoteTaskExecution(task.remoteExecution) ||
      !validGit(task.git, task) ||
      !validReviewTask(task.reviewTask) ||
      (task.evidenceRequirements !== undefined && task.evidenceRequirements.length === 0) ||
      (task.stopCondition !== undefined && task.stopCondition.trim().length === 0)
    ) {
      throw new PlanVersionInvariantError("Plan task execution contract is invalid");
    }
  }
}

/** Treats an omitted Git contract as valid and converts domain validation failures into a failed Plan contract check. */
function validGit(contract: TaskGitContract | undefined, placement: { readonly action?: string; readonly artifactPolicy?: string; readonly remoteExecution?: unknown }): boolean {
  if (contract === undefined) return true;
  try {
    validateTaskGitContract(contract, placement);
    return true;
  } catch {
    return false;
  }
}

/** Validates an optional review contract without creating or assigning review work. */
function validReviewTask(contract: ReviewTaskContract | undefined): boolean {
  if (contract === undefined) return true;
  try {
    validateReviewTaskContract(contract);
    return true;
  } catch {
    return false;
  }
}

/** Validates optional authored remote placement; it neither discovers nor selects a worker. */
function validRemoteTaskExecution(
  placement: RemoteTaskExecutionPlacement | undefined,
): boolean {
  if (placement === undefined) return true;
  try {
    validateRemoteTaskExecutionPlacement(placement);
    return true;
  } catch {
    return false;
  }
}

/** Allows only the supported result policies when one is explicitly supplied. */
function validArtifactPolicy(policy: WorkArtifactPolicy | undefined): boolean {
  return policy === undefined ||
    ["evidenceOnly", "workspaceChanges", "projectOutput"].includes(policy);
}

/** Allows omission or a positive safe integer Preview-operation count. */
function validPreviewOperationBudget(budget: number | undefined): boolean {
  return budget === undefined || (Number.isSafeInteger(budget) && budget > 0);
}

/** Requires a nonempty hierarchy list of distinct, nonblank IDs and returns its membership set. */
function unique(values: readonly string[], label: string): Set<string> {
  if (values.length === 0 || values.some((value) => value.trim().length === 0)) {
    throw new PlanVersionInvariantError(`Plan ${label} list is empty`);
  }
  const result = new Set(values);
  if (result.size !== values.length) {
    throw new PlanVersionInvariantError(`Plan ${label} IDs must be unique`);
  }
  return result;
}

/** Rejects blank typed Plan fields without rewriting their values. */
function requireText(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new PlanVersionInvariantError(`${label} is required`);
  }
}
