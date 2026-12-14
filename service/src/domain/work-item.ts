/** Work Item lifecycle, assignment generations, evidence checks and policy-specific settlement. Domain transitions validate supplied decisions and retain history; callers authenticate authority and persist the version-fenced events. */
import { isTaskDesignSkill, type TaskDesignSkill } from "./task-design-skill.js";
import { validPreviewArtifactPolicy } from "./task-artifact-policy.js";
import { validHelperProfileIds } from "./subagent.js";

import type { ActorRef } from "./platform-event.js";
import { parseTaskWorkReport, requireReportedChecks } from "./task-work-report.js";
import { validReviewedAssets } from "./reviewed-asset.js";
import { validateHumanTaskDirection } from "./human-project-command.js";
import { taskReportNeedsWork, parseTaskSelfCheckReport, requireHumanTaskSelfChecks, type TaskSelfCheckReport } from "./task-self-check.js";
import { commandAcceptsLifecycle, WORK_ITEM_COMMAND_STATE } from "./work-item-command-state.js";
import { parseChatroomContract, validChatroomParticipants } from "./chatroom.js";
import { parseGitHubWriteOperations } from "./project-github.js";
import { parseTaskGitUpstreamRefresh } from "./project-git-upstream.js";
import { validateTaskGitContract, type TaskGitContract } from "./task-git-contract.js";
import { taskTakeoverRequest } from "./task-takeover.js";
import { parseResearchSpecification, type ResearchSpecification } from "./research-run.js";
import {
  validateReviewTaskContract,
  validateReviewTaskReport,
  type ReviewTaskContract,
  type ReviewTaskReport,
} from "./task-review.js";
import {
  validateRemoteTaskExecutionPlacement,
  type RemoteTaskExecutionPlacement,
} from "./remote-task-execution.js";

export const WORK_ITEM_STATES = [
  "BACKLOG",
  "READY",
  "CLAIMED",
  "IN_PROGRESS",
  "VERIFYING",
  "RESOLVED",
  "CLOSED",
  "CANCELLED",
] as const;

export const WORK_ITEM_KINDS = [
  "epic",
  "feature",
  "story",
  "implementation",
  "bug",
  "investigation",
  "design",
  "review",
  "test",
  "security",
  "documentation",
  "release",
  "incident",
  "decision",
  "approval",
  "chore",
] as const;

export type WorkItemLifecycle = (typeof WORK_ITEM_STATES)[number];
export type WorkItemKind = (typeof WORK_ITEM_KINDS)[number];

export type WorkItemWaitKind =
  | "NONE"
  | "DEPENDENCY"
  | "WORK_ITEM"
  | "REVIEW"
  | "APPROVAL"
  | "USER_INPUT"
  | "EXTERNAL_SYSTEM"
  | "TIME"
  | "CAPACITY"
  | "HANDOFF"
  | "RECONCILIATION";

export type WorkItemAttention =
  | "NORMAL"
  | "NEEDS_INPUT"
  | "AT_RISK"
  | "BLOCKED"
  | "STALE"
  | "ESCALATED";

export type CheckPhase = "ready" | "done" | "review" | "acceptance";
export type CheckState = "OPEN" | "IN_PROGRESS" | "PASSED" | "FAILED" | "WAIVED";
export type VerifierKind = "deterministic" | "human" | "independent_agent";

/**
 * Project Lead-authored evidence/output expectation for an executable Work Item.
 *
 * The policy is deliberately independent from `action`: a review can be
 * evidence-only, an implementation can require ordinary workspace changes, and
 * a generated deliverable can require a sealed project-output revision.
 */
export type WorkArtifactPolicy =
  | "evidenceOnly"
  | "workspaceChanges"
  | "projectOutput";

/** Project Lead-authored boundary for one pull-based shared agent discussion. */
export interface AgentDeliberationContract {
  readonly sessionId: string;
  readonly topic: string;
  readonly participantAgentIds: readonly string[];
  readonly maxContributionsPerParticipant: number;
  readonly maxContributionBytes: number;
  /** Explicit ADR-144 grant; omission retains the legacy pull-only boundary. */
  readonly technicalCollaboration?: boolean;
  readonly chatroom?: import("./chatroom.js").ChatroomContract;
}

/**
 * Exact execution boundary authored by the Project Lead for an executable
 * Work Item. Keeping it in the Work Item snapshot makes provider history an
 * optional cache rather than the only source for start, handover, revision,
 * and recovery commands (ADR-071/072/078, REQ-112).
 */
export interface WorkItemExecutionContract {
  readonly humanDirection?: import("./human-project-command.js").HumanTaskDirection;
  /** Exact optional repository and integration intent; omission preserves legacy workspaces. */
  readonly git?: TaskGitContract;
  readonly action: "work" | "publishPreview" | "verifyPreview";
  /** Defaults from the action only for records created before this field existed. */
  readonly artifactPolicy?: WorkArtifactPolicy;
  /** The design guidance chosen for this Task. This field confers no tool authority. */
  readonly designSkill?: TaskDesignSkill;
  /** Additional helper profiles the human explicitly requested for this Task. Does not change the owner. */
  readonly helperProfileIds?: readonly string[];
  readonly reviewedAssets?: readonly import("./reviewed-asset.js").ReviewedAssetBinding[];
  /** Manager/consultant-authored browser-operation budget, subject to the surfaced platform ceiling. */
  readonly previewOperationBudget?: number;
  /** Exact external effects granted by the Lead for this Task; omission is read-only. */
  readonly githubOperations?: readonly import("./project-github.js").GitHubWriteOperation[];
  /** Exact Lead-authored local-source capture command; no shell or integration grant. */
  readonly gitUpstreamRefresh?: import("./project-git-upstream.js").ProjectGitUpstreamRefreshCommand;
  readonly acceptanceCriteria: readonly string[];
  readonly evidenceRequirements: readonly string[];
  readonly stopCondition: string;
  /** Optional exact ADR-056 role; Orchestra never infers one from Jira kind. */
  readonly reviewTask?: ReviewTaskContract;
  /** Exact Project Lead-authored remote placement; absence means local execution. */
  readonly remoteExecution?: RemoteTaskExecutionPlacement;
  /** Optional exact bounded shared-discussion authority (ADR-134). */
  readonly deliberation?: AgentDeliberationContract;
  /** ADR-354: this Task is a research run with this method, objective and limits; its journal is a separate aggregate. */
  readonly research?: ResearchSpecification;
}

export interface WorkItemCandidateSubmission {
  readonly notificationKey?: string;
  /** ADR-365: accepted request bytes and retained runtime custody, never a replay grant. */
  readonly terminalRequest?: import("./agent-backend.js").AgentTerminalRequestReceipt;
  /** Final owner checkpoint, committed atomically with the submission. */
  readonly workReport?: import("./task-work-report.js").TaskWorkReport;
  readonly selfCheckReport?: TaskSelfCheckReport;
  readonly id: string;
  readonly summaryRef: string;
  readonly artifactRefs: readonly string[];
  readonly checkRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly risks: readonly string[];
  /** Typed review result required only by an exact reviewTask contract. */
  readonly reviewReport?: ReviewTaskReport;
  readonly submittedBy: ActorRef;
  readonly submittedAt: string;
}

export interface PlanTaskBinding {
  readonly planVersionId: string;
  readonly planVersionOrdinal: number;
  readonly planVersionHash: string;
  readonly taskKey: string;
  readonly taskId: string;
  readonly taskHash: string;
  /** Exact work kind authored for this plan task; absent only on legacy records. */
  readonly workKind?: Exclude<WorkItemKind, "epic" | "feature">;
  readonly templateVersion: string;
  readonly requirementSetId: string;
  readonly requirementSetVersionId: string;
  readonly requirementSetOrdinal: number;
  readonly requirementSetContentHash: string;
  readonly requirementKeys: readonly string[];
  readonly acceptanceCriterionKeys: readonly string[];
}

export interface AssignmentGeneration {
  readonly generation: number;
  readonly owner: ActorRef;
  readonly responsibilityAssignmentId: string;
  readonly assignedAt: string;
  readonly active: boolean;
}

export interface CheckWaiver {
  readonly approvalId: string;
  readonly actionHash: string;
  readonly actor: ActorRef;
  readonly reasonRef: string;
  readonly expiresAt?: string | undefined;
}

export interface WorkItemCheck {
  readonly id: string;
  readonly key: string;
  readonly version: number;
  readonly phase: CheckPhase;
  readonly required: boolean;
  readonly state: CheckState;
  readonly verifierKind: VerifierKind;
  readonly verifierRef: string;
  readonly evidenceSchemaId: string;
  readonly subjectKind: "commit" | "tree" | "artifact" | "content";
  readonly subjectHash: string;
  readonly actionHash: string;
  readonly environmentFingerprint: string;
  readonly verifierPolicyVersion: string;
  readonly evidenceIds: readonly string[];
  readonly waiver?: CheckWaiver | undefined;
}

export interface CheckEvidence {
  readonly id: string;
  readonly schemaId: string;
  readonly contentHash: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly classification: readonly string[];
  readonly retentionPolicyId: string;
  readonly workItemId: string;
  readonly workItemVersion: number;
  readonly checkKey: string;
  readonly checkVersion: number;
  readonly subjectKind: "commit" | "tree" | "artifact" | "content";
  readonly subjectHash: string;
  readonly actionHash: string;
  readonly toolId: string;
  readonly toolVersion: string;
  readonly environmentFingerprint: string;
  readonly effectiveIsolation: string;
  readonly producer: ActorRef;
  readonly agentAttemptId: string;
  readonly executorId: string;
  readonly fence: number;
  readonly verifier: ActorRef;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly outcome: "passed" | "failed" | "unknown";
  readonly logArtifactRefs: readonly string[];
  readonly causalCommandId: string;
  readonly policyDecisionId: string;
  readonly quarantined: boolean;
}

export interface EvidenceInvalidation {
  readonly evidenceId: string;
  readonly checkKey: string;
  readonly priorCheckVersion: number;
  readonly replacementCheckVersion: number;
  readonly reasonCode: string;
}

export type WorkItemLinkKind =
  | "parent_child"
  | "depends_on"
  | "blocks"
  | "relates_to"
  | "duplicates"
  | "produces_for"
  | "reviews"
  | "validates"
  | "supersedes";

export interface WorkItemLink {
  readonly kind: WorkItemLinkKind;
  readonly sourceId: string;
  readonly targetId: string;
  readonly hard: boolean;
}

export interface WorkGraphEdge {
  readonly sourceId: string;
  readonly targetId: string;
}

export interface LinkWorkItemInput {
  readonly link: WorkItemLink;
  readonly targetTenantId: string;
  readonly targetProjectId: string;
  readonly sourceVisible: boolean;
  readonly targetVisible: boolean;
  readonly relationshipAuthorized: boolean;
  readonly activeHardEdges: readonly WorkGraphEdge[];
}

export type ResolutionCode =
  | "COMPLETED"
  | "FIXED"
  | "VERIFIED"
  | "DUPLICATE"
  | "WONT_DO"
  | "OBSOLETE"
  | "CANNOT_REPRO"
  | "NOT_APPLICABLE"
  | "SUPERSEDED"
  | "FAILED";

export interface ResolutionProposal {
  readonly generation: number;
  readonly code: ResolutionCode;
  readonly summaryRef: string;
  readonly evidenceIds: readonly string[];
  readonly checkVersions: Readonly<Record<string, number>>;
  readonly proposedBy: ActorRef;
}

export interface WorkItemResolution {
  readonly generation: number;
  readonly code: ResolutionCode;
  readonly summaryRef: string;
  readonly evidenceIds: readonly string[];
  readonly checkVersions: Readonly<Record<string, number>>;
  readonly proposedBy: ActorRef;
  readonly verifiedBy: ActorRef;
  readonly policyDecisionId: string;
  readonly resolvedAt: string;
  readonly supersedesGeneration?: number | undefined;
}

export interface WorkItemReopen {
  readonly generation: number;
  readonly reasonRef: string;
  readonly from: "RESOLVED" | "CLOSED";
  readonly target: "READY" | "IN_PROGRESS";
}

export interface WorkItemState {
  readonly id: string;
  readonly key: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  /** Iteration coordinate; frozen wire compatibility retains the milestoneId name. */
  readonly milestoneId?: string | undefined;
  /** Canonical parent Work Item: Iteration for a Feature, Feature for a Task. */
  readonly parentId?: string | undefined;
  readonly titleRef: string;
  readonly descriptionRef: string;
  readonly kind: WorkItemKind;
  readonly priority: "P0" | "P1" | "P2" | "P3" | "P4";
  readonly readyPolicyVersionId: string;
  readonly donePolicyVersionId: string;
  readonly classification: readonly string[];
  readonly aclSnapshotId: string;
  readonly retentionPolicyId: string;
  readonly version: number;
  readonly lifecycle: WorkItemLifecycle;
  readonly waitKind: WorkItemWaitKind;
  readonly attention: WorkItemAttention;
  readonly waitReasonRef?: string | undefined;
  readonly originRef: string;
  readonly planTask?: PlanTaskBinding | undefined;
  /** Absent only for non-executable or legacy Work Items. */
  readonly executionContract?: WorkItemExecutionContract | undefined;
  readonly assignmentGeneration: number;
  readonly assignments: readonly AssignmentGeneration[];
  readonly checks: readonly WorkItemCheck[];
  readonly evidence: readonly CheckEvidence[];
  /** Opaque typed candidate references supplied with consultant submissions. */
  readonly submissions: readonly WorkItemCandidateSubmission[];
  readonly invalidations: readonly EvidenceInvalidation[];
  readonly links: readonly WorkItemLink[];
  readonly resolutionGeneration: number;
  readonly resolutionProposal?: ResolutionProposal | undefined;
  readonly resolutions: readonly WorkItemResolution[];
  readonly reopens: readonly WorkItemReopen[];
  readonly reconciliationRequired: boolean;
}

export interface WorkItemTransition {
  readonly type: "orchestra.work-item.transitioned.v1";
  readonly action: string;
  readonly previousVersion: number;
  readonly state: WorkItemState;
}

export interface CreateWorkItemInput {
  readonly id: string;
  readonly key: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly milestoneId?: string | undefined;
  readonly parentId?: string | undefined;
  readonly titleRef: string;
  readonly descriptionRef: string;
  readonly kind: WorkItemKind;
  readonly priority: "P0" | "P1" | "P2" | "P3" | "P4";
  readonly readyPolicyVersionId: string;
  readonly donePolicyVersionId: string;
  readonly classification: readonly string[];
  readonly aclSnapshotId: string;
  readonly retentionPolicyId: string;
  readonly originRef: string;
  readonly planTask?: PlanTaskBinding | undefined;
  readonly executionContract?: WorkItemExecutionContract | undefined;
}

export interface UpdateWorkItemInput {
  readonly titleRef?: string | undefined;
  readonly descriptionRef?: string | undefined;
  readonly priority?: "P0" | "P1" | "P2" | "P3" | "P4" | undefined;
  readonly executionContract?: WorkItemExecutionContract | undefined;
}

export interface DefineCheckInput {
  readonly id: string;
  readonly key: string;
  readonly phase: CheckPhase;
  readonly required: boolean;
  readonly verifierKind: VerifierKind;
  readonly verifierRef: string;
  readonly evidenceSchemaId: string;
  readonly subjectKind: "commit" | "tree" | "artifact" | "content";
  readonly subjectHash: string;
  readonly actionHash: string;
  readonly environmentFingerprint: string;
  readonly verifierPolicyVersion: string;
}

export interface ResolutionGate {
  readonly dependenciesSatisfied: boolean;
  readonly requiredChildrenSatisfied: boolean;
  readonly unresolvedSideEffects: boolean;
  readonly policyHold: boolean;
}

/** Report stale versions, duplicate identities or commands incompatible with current lifecycle. */
export class WorkItemConflictError extends Error {
  override readonly name = "WorkItemConflictError";

  /** Preserve the optional symbolic reason for typed command receipts. */
  constructor(
    message: string,
    readonly reasonCode?: string,
  ) {
    super(message);
  }
}

/** Refuse transitions whose evidence, authority or declared completion conditions are not satisfied. */
export class WorkItemGateError extends Error {
  override readonly name = "WorkItemGateError";

  /** Preserve the optional symbolic reason for typed command receipts. */
  constructor(
    message: string,
    readonly reasonCode?: string,
  ) {
    super(message);
  }
}

/** Reject malformed Task contracts or internally inconsistent work history. */
export class WorkItemInvariantError extends Error {
  override readonly name = "WorkItemInvariantError";
}

const TERMINAL = new Set<WorkItemLifecycle>(["CLOSED", "CANCELLED"]);

const ALLOWED_LIFECYCLE: Readonly<
  Record<WorkItemLifecycle, ReadonlySet<WorkItemLifecycle>>
> = {
  BACKLOG: new Set(["READY", "CANCELLED"]),
  READY: new Set(["CLAIMED", "CANCELLED"]),
  CLAIMED: new Set(["IN_PROGRESS", "READY", "CANCELLED"]),
  IN_PROGRESS: new Set(["VERIFYING", "READY", "CANCELLED"]),
  VERIFYING: new Set(["IN_PROGRESS", "RESOLVED", "CANCELLED"]),
  RESOLVED: new Set(["CLOSED", "READY", "IN_PROGRESS"]),
  CLOSED: new Set(["READY", "IN_PROGRESS"]),
  CANCELLED: new Set(),
};

/** Create a backlog item with the supplied scope and optional execution binding, empty history and no assigned owner. */
export function createWorkItem(
  input: CreateWorkItemInput,
): WorkItemTransition {
  for (const [field, value] of Object.entries(input)) {
    if (typeof value === "string") {
      requireText(value, field);
    }
  }
  if (input.planTask !== undefined) {
    validatePlanTask(input.planTask);
  }
  if (input.executionContract !== undefined) {
    validateWorkItemExecutionContract(input.executionContract);
  }
  return {
    type: "orchestra.work-item.transitioned.v1",
    action: "create",
    previousVersion: 0,
    state: {
      id: input.id,
      key: input.key,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      ...(input.milestoneId === undefined
        ? {}
        : { milestoneId: input.milestoneId }),
      ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
      titleRef: input.titleRef,
      descriptionRef: input.descriptionRef,
      kind: input.kind,
      priority: input.priority,
      readyPolicyVersionId: input.readyPolicyVersionId,
      donePolicyVersionId: input.donePolicyVersionId,
      classification: [...input.classification],
      aclSnapshotId: input.aclSnapshotId,
      retentionPolicyId: input.retentionPolicyId,
      version: 1,
      lifecycle: "BACKLOG",
      waitKind: "NONE",
      attention: "NORMAL",
      originRef: input.originRef,
      ...(input.planTask === undefined ? {} : { planTask: input.planTask }),
      ...(input.executionContract === undefined
        ? {}
        : { executionContract: structuredClone(input.executionContract) }),
      assignmentGeneration: 0,
      assignments: [],
      checks: [],
      evidence: [],
      submissions: [],
      invalidations: [],
      links: [],
      resolutionGeneration: 0,
      resolutions: [],
      reopens: [],
      reconciliationRequired: false,
    },
  };
}

/** Apply explicitly supplied metadata or a validated execution-contract replacement, preserving ownership, lifecycle and hierarchy (ADR-071/078). */
export function updateWorkItem(
  current: WorkItemState,
  input: UpdateWorkItemInput,
): WorkItemTransition {
  assertMutable(current);
  if (
    input.titleRef === undefined &&
    input.descriptionRef === undefined &&
    input.priority === undefined &&
    input.executionContract === undefined
  ) {
    throw new WorkItemInvariantError("a Work Item update requires a field");
  }
  if (input.titleRef !== undefined) requireText(input.titleRef, "titleRef");
  if (input.descriptionRef !== undefined) {
    requireText(input.descriptionRef, "descriptionRef");
  }
  if (input.executionContract !== undefined) {
    validateWorkItemExecutionContract(input.executionContract);
  }
  return update(current, "update", {
    ...(input.titleRef === undefined ? {} : { titleRef: input.titleRef }),
    ...(input.descriptionRef === undefined
      ? {}
      : { descriptionRef: input.descriptionRef }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.executionContract === undefined
      ? {}
      : { executionContract: structuredClone(input.executionContract) }),
  });
}

/** Append an open check version under its stable key/ID, discarding prior evidence only from the new version. */
export function defineCheck(
  current: WorkItemState,
  input: DefineCheckInput,
): WorkItemTransition {
  assertMutable(current);
  if (!["BACKLOG", "READY", "IN_PROGRESS"].includes(current.lifecycle)) {
    throw new WorkItemConflictError(
      "check definitions cannot change in the current lifecycle",
    );
  }
  const prior = currentCheck(current, input.key);
  if (
    current.checks.some(
      (candidate) => candidate.id === input.id && candidate.key !== input.key,
    )
  ) {
    throw new WorkItemConflictError("check ID already exists");
  }
  if (prior !== undefined && input.id !== prior.id) {
    throw new WorkItemConflictError(
      "check versions must retain the stable check ID",
    );
  }
  const check: WorkItemCheck = {
    ...input,
    version: (prior?.version ?? 0) + 1,
    state: "OPEN",
    evidenceIds: [],
  };
  validateCheck(check);
  return update(current, "define_check", {
    checks: [...current.checks, check],
  });
}

/** Advance backlog work only when its required current ready-phase checks are satisfied. */
export function markReady(
  current: WorkItemState,
  validAt: string,
): WorkItemTransition {
  requireLifecycle(current, "BACKLOG");
  requireChecksSatisfied(current, new Set<CheckPhase>(["ready"]), validAt);
  return lifecycle(current, "ready", "READY");
}

/** Record an explicit claimant using the same ready-work assignment transition as a manager assignment. */
export function claimWorkItem(
  current: WorkItemState,
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
): WorkItemTransition {
  return assignReadyWorkItem(
    current,
    owner,
    responsibilityAssignmentId,
    assignedAt,
    "claim",
  );
}

/**
 * Manager-authored assignment. The event actor remains the manager while the
 * assignment owner is the server-resolved consultant.
 */
export function assignWorkItem(
  current: WorkItemState,
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
): WorkItemTransition {
  return assignReadyWorkItem(
    current,
    owner,
    responsibilityAssignmentId,
    assignedAt,
    "assign",
  );
}

/**
 * Replace the active assignment generation while retaining lifecycle and optionally adopting the supplied execution contract.
 * ADR-319: the human's Allow also ends the Task's takeover wait in the same change, so the new owner starts at once.
 */
export function handoverWorkItem(
  current: WorkItemState,
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
  executionContract?: WorkItemExecutionContract,
  clearsTakeoverWait = false,
): WorkItemTransition {
  if (!commandAcceptsLifecycle("handover", current.lifecycle)) {
    throw new WorkItemConflictError(
      "handover requires an active Work Item assignment",
    );
  }
  if (clearsTakeoverWait && taskTakeoverRequest(current) === undefined) {
    throw new WorkItemConflictError("no takeover is waiting on the human", "WORK_ITEM_TAKEOVER_NOT_PENDING");
  }
  requireAssignment(owner, responsibilityAssignmentId, assignedAt);
  if (executionContract !== undefined) {
    validateWorkItemExecutionContract(executionContract);
  }
  return update(
    current,
    "handover",
    {
      ...assignmentUpdate(
        current,
        owner,
        responsibilityAssignmentId,
        assignedAt,
        current.lifecycle,
      ),
      ...(executionContract === undefined
        ? {}
        : { executionContract: structuredClone(executionContract) }),
      ...(clearsTakeoverWait ? { waitKind: "NONE" as const, attention: "NORMAL" as const, waitReasonRef: undefined } : {}),
    },
  );
}

/** Require ready work, validate the selected assignment and move it to claimed. */
function assignReadyWorkItem(
  current: WorkItemState,
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
  action: "claim" | "assign",
): WorkItemTransition {
  requireLifecycle(current, "READY");
  requireAssignment(owner, responsibilityAssignmentId, assignedAt);
  return update(
    current,
    action,
    assignmentUpdate(
      current,
      owner,
      responsibilityAssignmentId,
      assignedAt,
      "CLAIMED",
    ),
  );
}

/** Deactivate prior owners and append exactly one new active assignment generation. */
function assignmentUpdate(
  current: WorkItemState,
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
  lifecycle: WorkItemLifecycle,
): Pick<
  WorkItemState,
  "lifecycle" | "assignmentGeneration" | "assignments"
> {
  const generation = current.assignmentGeneration + 1;
  return {
    lifecycle,
    assignmentGeneration: generation,
    assignments: [
      ...current.assignments.map((assignment) => ({
        ...assignment,
        active: false,
      })),
      {
        generation,
        owner,
        responsibilityAssignmentId,
        assignedAt,
        active: true,
      },
    ],
  };
}

/** Require explicit owner, responsibility and assignment-time references before changing ownership. */
function requireAssignment(
  owner: ActorRef,
  responsibilityAssignmentId: string,
  assignedAt: string,
): void {
  requireText(owner.kind, "owner.kind");
  requireText(owner.id, "owner.id");
  requireText(responsibilityAssignmentId, "responsibilityAssignmentId");
  requireText(assignedAt, "assignedAt");
}

/** Start claimed work only for its current active assignment generation and an existing Plan Task binding. */
export function startWorkItem(
  current: WorkItemState,
  assignmentGeneration: number,
  executionContract?: WorkItemExecutionContract,
): WorkItemTransition {
  requireLifecycle(current, "CLAIMED");
  const active = current.assignments.at(-1);
  if (
    active === undefined ||
    !active.active ||
    active.generation !== assignmentGeneration
  ) {
    throw new WorkItemGateError("current assignment generation is required");
  }
  if (current.planTask === undefined) {
    throw new WorkItemGateError("approved plan-task binding is required");
  }
  if (executionContract !== undefined) {
    validateWorkItemExecutionContract(executionContract);
  }
  return update(current, "start", {
    lifecycle: "IN_PROGRESS",
    ...(executionContract === undefined
      ? {}
      : { executionContract: structuredClone(executionContract) }),
  });
}

/** Move running work into verification after at least one evidence candidate has been committed. */
export function requestWorkItemReview(
  current: WorkItemState,
): WorkItemTransition {
  requireLifecycle(current, "IN_PROGRESS");
  if (current.evidence.length === 0) {
    throw new WorkItemGateError(
      "review requires committed evidence candidates",
    );
  }
  return lifecycle(current, "request_review", "VERIFYING");
}

/** Record the owner’s candidate and matching typed reports. Incomplete results retain their lifecycle; otherwise the Task enters verification until its recorded policy or Lead settles it. */
export function submitWorkItemCandidate(
  current: WorkItemState,
  submission: WorkItemCandidateSubmission,
): WorkItemTransition {
  requireLifecycle(current, WORK_ITEM_COMMAND_STATE.submitCandidate.from[0]);
  validateCandidateSubmission(submission);
  if (submission.workReport !== undefined &&
    (submission.workReport.taskId !== current.id || submission.workReport.attemptId !== submission.submittedBy.agentAttemptId)) {
    throw new WorkItemGateError("owner report scope is invalid");
  }
  const needsWork = taskReportNeedsWork(current.executionContract, submission);
  if (submission.terminalRequest !== undefined && (needsWork ||
      submission.terminalRequest.binding.taskId !== current.id || submission.terminalRequest.binding.projectId !== current.projectId)) {
    throw new WorkItemGateError("submission terminal request scope is invalid");
  }
  if (!needsWork && current.executionContract?.humanDirection !== undefined) {
    requireHumanTaskSelfChecks(current.executionContract, submission);
    const policy = current.executionContract.artifactPolicy;
    if (policy === "projectOutput" && !submission.artifactRefs.some((ref) => ref.startsWith("artifact:project-output-revision:")) ||
      policy === "workspaceChanges" && submission.artifactRefs.length === 0) throw new WorkItemGateError("human Task requires its declared artifact");
  }
  if (
    current.executionContract?.reviewTask?.kind !==
      submission.reviewReport?.kind ||
    (current.executionContract?.reviewTask === undefined) !==
      (submission.reviewReport === undefined)
  ) {
    throw new WorkItemGateError(
      "review Task submissions require the matching typed review report",
    );
  }
  if (current.submissions.some(({ id }) => id === submission.id)) {
    throw new WorkItemConflictError("candidate submission ID already exists");
  }
  const next = needsWork ? current : lifecycle(current, "submit_candidate", WORK_ITEM_COMMAND_STATE.submitCandidate.to).state;
  return update(current, "submit_candidate", {
    ...next,
    submissions: [...current.submissions, structuredClone(submission)],
  });
}

/** Validate optional typed owner/review reports and bounded unique reference lists before recording a submission. */
function validateCandidateSubmission(submission: WorkItemCandidateSubmission): void {
  if (submission.terminalRequest !== undefined) {
    const proof = submission.terminalRequest;
    if (Object.keys(proof).length !== 3 || !/^[a-f0-9]{64}$/u.test(proof.requestIdentityHash) ||
        !/^[a-f0-9]{64}$/u.test(proof.requestDigest) || Object.keys(proof.binding).length !== 5 ||
        ["tenantId", "projectId", "taskId", "attemptId", "workReceiptId"].some(key => {
          const value = proof.binding[key as keyof typeof proof.binding];
          return typeof value !== "string" || value.length === 0 || value.length > 512;
        }) || !submission.notificationKey || submission.submittedBy.kind !== "agent" ||
        typeof submission.submittedBy.agentAttemptId !== "string" || submission.submittedBy.agentAttemptId.length === 0) {
      throw new WorkItemInvariantError("submission.terminalRequest is invalid");
    }
  }
  if (submission.selfCheckReport !== undefined) parseTaskSelfCheckReport(submission.selfCheckReport);
  if (submission.workReport !== undefined) {
    parseTaskWorkReport(submission.workReport);
  }
  if (submission.notificationKey !== undefined) requireText(submission.notificationKey, "submission.notificationKey");
  requireText(submission.id, "submission.id");
  requireText(submission.summaryRef, "submission.summaryRef");
  requireText(submission.submittedAt, "submission.submittedAt");
  for (const [name, values, limit] of [
    ["artifactRefs", submission.artifactRefs, 64],
    ["checkRefs", submission.checkRefs, 64],
    ["evidenceRefs", submission.evidenceRefs, 64],
    ["risks", submission.risks, 32],
  ] as const) {
    if (values.length > limit || new Set(values).size !== values.length) {
      throw new WorkItemInvariantError(`submission.${name} is invalid`);
    }
    for (const value of values) requireText(value, `submission.${name}`);
  }
  if (submission.reviewReport !== undefined) {
    validateReviewTaskReport(submission.reviewReport);
  }
}

/** Invalidate the named current checks and return eligible reviewing work to execution, clearing a stale resolution proposal. */
export function requestWorkItemChanges(
  current: WorkItemState,
  affectedCheckKeys: readonly string[],
): WorkItemTransition {
  if (!commandAcceptsLifecycle("requestChanges", current.lifecycle)) {
    throw new WorkItemConflictError(
      `expected VERIFYING, actual ${current.lifecycle}`,
      "WORK_ITEM_REQUEST_CHANGES_LIFECYCLE_INVALID",
    );
  }
  // ADR-291: a Task with no defined checks has nothing to invalidate; its review findings travel in its contract.
  if (affectedCheckKeys.length === 0 && current.checks.length > 0) {
    throw new WorkItemGateError(
      "request_changes requires at least one typed affected check",
      "WORK_ITEM_REQUEST_CHANGES_CHECK_REQUIRED",
    );
  }
  let next = current;
  for (const key of [...new Set(affectedCheckKeys)]) {
    next = invalidateCheckState(next, key, "REVIEW_CHANGES_REQUESTED");
  }
  return update(current, "request_changes", {
    lifecycle: WORK_ITEM_COMMAND_STATE.requestChanges.to,
    checks: next.checks,
    invalidations: next.invalidations,
    resolutionProposal: undefined,
  });
}

/** Require reconciled leases/effects before taking an allowed lifecycle transition to cancellation. */
export function cancelWorkItem(
  current: WorkItemState,
  effectsReconciled: boolean,
): WorkItemTransition {
  assertMutable(current);
  if (!effectsReconciled) {
    throw new WorkItemGateError(
      "cancellation requires reconciled leases and side effects",
    );
  }
  return lifecycle(current, "cancel", "CANCELLED");
}

/** Update Task wait and attention independently of lifecycle, requiring an explicit reason for active waits. */
export function setWorkItemOverlay(
  current: WorkItemState,
  waitKind: WorkItemWaitKind,
  attention: WorkItemAttention,
  reasonRef?: string,
): WorkItemTransition {
  assertMutable(current);
  if (waitKind === "NONE" && attention === "BLOCKED") {
    throw new WorkItemInvariantError(
      "BLOCKED attention requires an explicit wait kind",
    );
  }
  if (waitKind !== "NONE" && attention === "NORMAL") {
    throw new WorkItemInvariantError(
      "an active wait cannot have NORMAL attention",
    );
  }
  if (waitKind !== "NONE") requireText(reasonRef ?? "", "waitReasonRef");
  return update(current, "set_overlay", {
    waitKind,
    attention,
    waitReasonRef: waitKind === "NONE" ? undefined : reasonRef,
  });
}

/** Bind unique evidence to the exact current check, set its outcome and remove any prior waiver on that version. */
export function submitCheckEvidence(
  current: WorkItemState,
  expectedCheckVersion: number,
  evidence: CheckEvidence,
): WorkItemTransition {
  assertMutable(current);
  const check = currentCheck(current, evidence.checkKey);
  if (check === undefined || check.version !== expectedCheckVersion) {
    throw new WorkItemConflictError("current check version is required");
  }
  validateEvidence(current, check, evidence);
  if (current.evidence.some((candidate) => candidate.id === evidence.id)) {
    throw new WorkItemConflictError("evidence ID already exists");
  }
  const nextCheck: WorkItemCheck = {
    ...check,
    state: evidence.outcome === "passed" ? "PASSED" : "FAILED",
    evidenceIds: [...check.evidenceIds, evidence.id],
    waiver: undefined,
  };
  return update(current, "submit_evidence", {
    checks: replaceCurrentCheck(current.checks, nextCheck),
    evidence: [...current.evidence, evidence],
  });
}

/** Require an exact current check and action-bound unexpired waiver from someone other than the accountable owner. */
export function waiveCheck(
  current: WorkItemState,
  checkKey: string,
  expectedCheckVersion: number,
  waiver: CheckWaiver,
  expectedActionHash: string,
  validAt: string,
): WorkItemTransition {
  assertMutable(current);
  const owner = current.assignments.at(-1)?.owner;
  if (owner !== undefined && samePrincipal(owner, waiver.actor)) {
    throw new WorkItemGateError(
      "accountable owner cannot waive its own check",
    );
  }
  const check = currentCheck(current, checkKey);
  if (check === undefined || check.version !== expectedCheckVersion) {
    throw new WorkItemConflictError("current check version is required");
  }
  if (
    waiver.actionHash !== expectedActionHash ||
    waiver.expiresAt !== undefined &&
      (!Number.isFinite(Date.parse(waiver.expiresAt)) ||
        Date.parse(waiver.expiresAt) <= Date.parse(validAt))
  ) {
    throw new WorkItemGateError(
      "waiver must be current and bound to the exact action hash",
    );
  }
  requireText(waiver.approvalId, "waiver.approvalId");
  requireText(waiver.reasonRef, "waiver.reasonRef");
  return update(current, "waive_check", {
    checks: replaceCurrentCheck(current.checks, {
      ...check,
      state: "WAIVED",
      waiver,
    }),
  });
}

/** Append an open replacement check version and invalidation records; resolved mutable work returns to execution. */
export function invalidateCheck(
  current: WorkItemState,
  checkKey: string,
  reasonCode: string,
): WorkItemTransition {
  assertMutable(current);
  const next = invalidateCheckState(current, checkKey, reasonCode);
  return update(current, "invalidate_check", {
    checks: next.checks,
    invalidations: next.invalidations,
    ...(current.lifecycle === "RESOLVED" || current.lifecycle === "CLOSED"
      ? { lifecycle: "IN_PROGRESS", resolutionProposal: undefined }
      : {}),
  });
}

/** Pin a verification proposal to current evidence and check versions, including evidence for required passed checks. */
export function proposeResolution(
  current: WorkItemState,
  proposal: Omit<ResolutionProposal, "generation" | "checkVersions">,
): WorkItemTransition {
  requireLifecycle(current, "VERIFYING");
  requireText(proposal.summaryRef, "summaryRef");
  if (
    proposal.evidenceIds.length === 0 ||
    proposal.evidenceIds.some(
      (id) => !current.evidence.some((evidence) => evidence.id === id),
    ) ||
    proposal.evidenceIds.some(
      (id) =>
        !currentChecks(current).some((check) =>
          check.evidenceIds.includes(id),
        ),
    ) ||
    currentChecks(current).some(
      (check) =>
        check.required &&
        check.state === "PASSED" &&
        !check.evidenceIds.some((id) => proposal.evidenceIds.includes(id)),
    )
  ) {
    throw new WorkItemGateError(
      "resolution proposal requires current immutable evidence references",
    );
  }
  return update(current, "propose_resolution", {
    resolutionProposal: {
      ...proposal,
      generation: current.resolutionGeneration + 1,
      checkVersions: Object.fromEntries(

        currentChecks(current).map((check) => [check.key, check.version]),
      ),
    },
  });
}

/** Resolve a current proposal only after required checks and dependency/effect gates pass, using a verifier other than its owner. */
export function verifyResolution(
  current: WorkItemState,
  verifier: ActorRef,
  policyDecisionId: string,
  resolvedAt: string,
  gate: ResolutionGate,
): WorkItemTransition {
  requireLifecycle(current, "VERIFYING");
  const proposal = current.resolutionProposal;
  if (proposal === undefined) {
    throw new WorkItemGateError("a current resolution proposal is required");
  }
  requireChecksSatisfied(
    current,
    new Set<CheckPhase>(["ready", "done", "review", "acceptance"]),
    resolvedAt,
  );
  if (
    !gate.dependenciesSatisfied ||
    !gate.requiredChildrenSatisfied ||
    gate.unresolvedSideEffects ||
    gate.policyHold ||
    current.reconciliationRequired
  ) {
    throw new WorkItemGateError("resolution dependencies are not satisfied");
  }
  const owner = current.assignments.at(-1)?.owner;
  if (owner !== undefined && samePrincipal(owner, verifier)) {
    throw new WorkItemGateError(
      "accountable owner cannot independently verify resolution",
    );
  }
  const latestChecks = currentChecks(current);
  for (const check of latestChecks) {
    if (proposal.checkVersions[check.key] !== check.version) {
      throw new WorkItemConflictError(
        "resolution proposal references a stale check version",
      );
    }
  }
  const resolution: WorkItemResolution = {
    ...proposal,
    verifiedBy: verifier,
    policyDecisionId,
    resolvedAt,
  };
  return update(current, "verify_resolution", {
    lifecycle: "RESOLVED",
    resolutionGeneration: proposal.generation,
    resolutionProposal: undefined,
    resolutions: [...current.resolutions, resolution],
  });
}

/** Close resolved work after the caller confirms downstream acknowledgement. */
export function closeWorkItem(
  current: WorkItemState,
  downstreamAcknowledged: boolean,
): WorkItemTransition {
  requireLifecycle(current, "RESOLVED");
  if (!downstreamAcknowledged) {
    throw new WorkItemGateError(
      "close requires downstream acknowledgement",
    );
  }
  return lifecycle(current, "close", "CLOSED");
}

/**
 * Explicit Project Lead acceptance or cancelled-Task settlement. This is
 * intentionally distinct from independent verification: it records the
 * manager's accountable decision and preserves whatever evidence/check state
 * exists without manufacturing an independent verifier or a passed check.
 * Parent child-closure eligibility is checked by the project-level Jira
 * command boundary before this aggregate-local transition runs. A dependent
 * parent may still be CLAIMED while a separately fenced child Task executes.
 */
export function projectLeadCloseWorkItem(
  current: WorkItemState,
  projectLead: ActorRef,
  reasonRef: string,
  closedAt: string,
  downstreamAcknowledged: boolean,
): WorkItemTransition {
  const isParent = current.kind === "epic" || current.kind === "feature";
  const closeCommand = isParent ? "closeParent" : "closeTask";
  const cancellationSettlement = current.lifecycle === "CANCELLED";
  if (cancellationSettlement && isParent) {
    throw new WorkItemConflictError(
      "Project Lead may settle only a cancelled Task as closed",
    );
  }
  if (
    !commandAcceptsLifecycle(closeCommand, current.lifecycle)
  ) {
    throw new WorkItemConflictError(
      "Project Lead may close only an eligible parent or active, verifying, resolved, or cancelled Task work",
    );
  }
  if (!downstreamAcknowledged) {
    throw new WorkItemGateError(
      "Project Lead close requires downstream acknowledgement",
    );
  }
  requireText(reasonRef, "reasonRef");
  if (!Number.isFinite(Date.parse(closedAt))) {
    throw new WorkItemGateError("Project Lead close requires a valid time");
  }

  if (current.lifecycle === "RESOLVED") {
    return update(current, "project_lead_close", { lifecycle: WORK_ITEM_COMMAND_STATE[closeCommand].to });
  }

  const owner = current.assignments.findLast(({ active }) => active)?.owner;
  const proposal = current.resolutionProposal;
  const resolutionGeneration = current.resolutionGeneration + 1;
  const resolution: WorkItemResolution = {
    generation: resolutionGeneration,
    code: cancellationSettlement ? "WONT_DO" : proposal?.code ?? "COMPLETED",
    summaryRef: reasonRef,
    evidenceIds: cancellationSettlement
      ? []
      : proposal?.evidenceIds ?? current.evidence.map(({ id }) => id),
    checkVersions: cancellationSettlement
      ? {}
      : proposal?.checkVersions ?? Object.fromEntries(

          currentChecks(current).map((check) => [check.key, check.version]),
        ),
    proposedBy: cancellationSettlement
      ? owner ?? projectLead
      : proposal?.proposedBy ?? owner ?? projectLead,
    verifiedBy: projectLead,
    policyDecisionId: cancellationSettlement
      ? "project-lead-cancellation-settlement-v1"
      : "project-lead-explicit-acceptance-v1",
    resolvedAt: closedAt,
  };
  return update(
    current,
    cancellationSettlement
      ? "project_lead_settle_cancelled"
      : "project_lead_close",
    {
      lifecycle: WORK_ITEM_COMMAND_STATE[closeCommand].to,
      waitKind: "NONE",
      attention: "NORMAL",
      resolutionGeneration,
      resolutionProposal: undefined,
      resolutions: [...current.resolutions, resolution],
    },
  );
}

/** ADR-202: settle an owner result under the persisted delegation policy, without inventing verification. */
export function completeManagedTaskSubmission(current: WorkItemState, actor: ActorRef, closedAt: string, policyRef: string): WorkItemTransition {
  const contract = current.executionContract;
  const submission = current.submissions.at(-1);
  const owner = current.assignments.findLast(item => item.active)?.owner;
  if (!contract || contract.humanDirection || contract.reviewTask || current.kind === "epic" || current.kind === "feature" ||
      current.lifecycle !== "VERIFYING" || current.reconciliationRequired || !submission ||
      submission.submittedBy.kind !== "agent" || owner?.id !== submission.submittedBy.id) {
    throw new WorkItemGateError("managed submission settlement authority is invalid");
  }
  requireText(policyRef, "policyRef");
  // A voluntary owner report already carries its typed citations. Native work
  // must not require the owner to repeat them in a second reference list.
  // Keep historical submissions intact and reuse those citations at settlement.
  const report = submission.selfCheckReport;
  requireReportedChecks(submission.workReport);
  const checkRefs = [...new Set([...submission.checkRefs, ...(report?.criteria.map(item => item.checkRef) ?? [])])];
  const evidenceRefs = [...new Set([...submission.evidenceRefs,
    ...(report?.criteria.flatMap(item => item.evidenceRefs) ?? []),
    ...(report?.evidence.flatMap(item => item.refs) ?? [])])];
  if (report !== undefined) requireHumanTaskSelfChecks(contract, { selfCheckReport: report, checkRefs, evidenceRefs });
  // Reuse recorded checks and the owner's report; do not invent another evidence-form gate.
  requireChecksSatisfied(current, new Set(["ready", "done", "review", "acceptance"]), closedAt);
  const transition = projectLeadCloseWorkItem(current, actor, policyRef, closedAt, true);
  return { ...transition, state: { ...transition.state, resolutions: transition.state.resolutions.map((resolution, index) =>
    index !== transition.state.resolutions.length - 1 ? resolution : { ...resolution,
      code: "COMPLETED", verifiedBy: submission.submittedBy,
      policyDecisionId: "orchestra-owner-submission-v1", evidenceIds: evidenceRefs }) } };
}

/** Close a Task from its assigned owner's own successful report, recording self-attribution rather than an independent review. */
export function completeOwnerTaskSubmission(current: WorkItemState, actor: ActorRef, closedAt: string): WorkItemTransition {
  const submission = current.submissions.at(-1);
  const owner = current.assignments.findLast(item => item.active)?.owner;
  if (current.lifecycle !== "VERIFYING" || current.kind === "epic" || current.kind === "feature" || current.kind === "approval" ||
      current.executionContract?.humanDirection !== undefined || current.executionContract?.reviewTask !== undefined ||
      current.reconciliationRequired || actor.kind !== "agent" || !owner || !submission ||
      !samePrincipal(actor, owner) || !samePrincipal(actor, submission.submittedBy) ||
      actor.agentAttemptId !== submission.submittedBy.agentAttemptId ||
      taskReportNeedsWork(current.executionContract, submission)) {
    throw new WorkItemGateError("Task owner completion authority is invalid");
  }
  const transition = projectLeadCloseWorkItem(current, actor, `owner-submission:${submission.id}`, closedAt, true);
  return { ...transition, action: "owner_submission_complete", state: { ...transition.state,
    resolutions: transition.state.resolutions.map((resolution, index) =>
      index !== transition.state.resolutions.length - 1 ? resolution : { ...resolution,
        code: "COMPLETED", proposedBy: actor, verifiedBy: actor,
        policyDecisionId: "task-owner-self-reported-v1",
        evidenceIds: [...submission.evidenceRefs] }) } };
}


/** The human selected this settlement policy when authoring the exact Task. */
export function completeHumanTaskSubmission(current: WorkItemState, actor: ActorRef, closedAt: string): WorkItemTransition {
  const contract = current.executionContract;
  const submission = current.submissions.at(-1);
  const owner = current.assignments.findLast((item) => item.active)?.owner;
  if (actor.kind !== "user" || contract?.humanDirection?.actorId !== actor.id ||
    current.kind === "epic" || current.kind === "feature" || current.lifecycle !== "VERIFYING" ||
    submission === undefined || submission.submittedBy.kind !== "agent" || owner?.id !== submission.submittedBy.id) {
    throw new WorkItemGateError("human submission settlement authority is invalid");
  }
  requireHumanTaskSelfChecks(contract, submission);
  requireChecksSatisfied(current, new Set(["ready", "done", "review", "acceptance"]), closedAt);
  const transition = projectLeadCloseWorkItem(current, actor, `human-submission:${submission.id}`, closedAt, true);
  return { ...transition, action: "human_submission_complete", state: { ...transition.state,
    resolutions: transition.state.resolutions.map((resolution, index) => index !== transition.state.resolutions.length - 1
      ? resolution : { ...resolution, policyDecisionId: "human-on-validated-submission-v1", evidenceIds: [...submission.evidenceRefs] }) } };
}

/** Reopen eligible resolved/closed work, preserving history while creating open check versions with no inherited evidence or waivers. */
export function reopenWorkItem(
  current: WorkItemState,
  target: (typeof WORK_ITEM_COMMAND_STATE.reopen.to)[number],
  reasonRef: string,
): WorkItemTransition {
  if (!commandAcceptsLifecycle("reopen", current.lifecycle)) {
    throw new WorkItemConflictError(
      "only resolved or closed items may reopen",
      "WORK_ITEM_REOPEN_LIFECYCLE_INVALID",
    );
  }
  requireText(reasonRef, "reasonRef");
  const reopenedChecks = currentChecks(current).map((check) => ({
    ...check,
    version: check.version + 1,
    state: "OPEN" as const,
    evidenceIds: [],
    waiver: undefined,
  }));
  return update(current, "reopen", {
    lifecycle: target,
    resolutionGeneration: current.resolutionGeneration + 1,
    resolutionProposal: undefined,
    checks: [...current.checks, ...reopenedChecks],
    reopens: [
      ...current.reopens,
      {
        generation: current.resolutionGeneration + 1,
        reasonRef,
        from: current.lifecycle,
        target,
      },
    ],
  });
}

/** Set the reconciliation hold, clearing only a reconciliation-specific wait when it is removed. */
export function applyPlanReconciliation(
  current: WorkItemState,
  required: boolean,
): WorkItemTransition {
  assertMutable(current);
  return update(current, "plan_reconciliation", {
    reconciliationRequired: required,
    ...(required
      ? { waitKind: "RECONCILIATION", attention: "BLOCKED" }
      : current.waitKind === "RECONCILIATION"
        ? { waitKind: "NONE", attention: "NORMAL" }
        : {}),
  });
}

/** ADR-373: move this unfinished Task's dependency from a Task restarted as a replacement to that replacement. */
export interface RetargetDependencyInput {
  readonly fromId: string;
  readonly toId: string;
  readonly targetTenantId: string;
  readonly targetProjectId: string;
  readonly relationshipAuthorized: boolean;
  readonly activeHardEdges: readonly WorkGraphEdge[];
}

/** ADR-373: replace the dependency links on `fromId` with links on `toId`, keeping each link's hardness and rejecting cycles. */
export function retargetDependency(current: WorkItemState, input: RetargetDependencyInput): WorkItemTransition {
  assertMutable(current);
  if (!input.relationshipAuthorized || input.targetTenantId !== current.tenantId || input.targetProjectId !== current.projectId ||
    input.toId === current.id || input.fromId === input.toId) {
    throw new WorkItemGateError("RELATIONSHIP_NOT_ALLOWED");
  }
  const moved = current.links.filter((link) => link.kind === "depends_on" && link.sourceId === current.id && link.targetId === input.fromId);
  if (moved.length === 0) throw new WorkItemConflictError("relationship does not exist", "WORK_ITEM_LINK_NOT_FOUND");
  const kept = current.links.filter((link) => !moved.includes(link));
  const replacement = kept.find((link) => link.kind === "depends_on" && link.targetId === input.toId);
  const hard = moved.some((link) => link.hard) || replacement?.hard === true;
  if (hard) {
    assertAcyclic([...input.activeHardEdges.filter((edge) => !(edge.sourceId === current.id && edge.targetId === input.fromId)),
      { sourceId: current.id, targetId: input.toId }]);
  }
  return update(current, "retarget_dependency", {
    links: [...kept.filter((link) => link !== replacement), { ...moved[0]!, targetId: input.toId, hard }],
  });
}

/** Admit an explicitly authorized same-project relationship, rejecting duplicates, self-links and cycles in hard parent/dependency edges. */
export function linkWorkItem(
  current: WorkItemState,
  input: LinkWorkItemInput,
): WorkItemTransition {
  assertMutable(current);
  const { link } = input;
  if (
    !input.sourceVisible ||
    !input.targetVisible ||
    !input.relationshipAuthorized ||
    link.sourceId !== current.id ||
    input.targetTenantId !== current.tenantId ||
    input.targetProjectId !== current.projectId
  ) {
    throw new WorkItemGateError("RELATIONSHIP_NOT_ALLOWED");
  }
  if (link.sourceId === link.targetId) {
    throw new WorkItemGateError("RELATIONSHIP_NOT_ALLOWED");
  }
  if (
    current.links.some(
      (candidate) =>
        candidate.kind === link.kind &&
        candidate.sourceId === link.sourceId &&
        candidate.targetId === link.targetId,
    )
  ) {
    throw new WorkItemConflictError("relationship already exists");
  }
  if (
    link.hard &&
    (link.kind === "depends_on" || link.kind === "parent_child")
  ) {
    assertAcyclic([
      ...input.activeHardEdges,
      { sourceId: link.sourceId, targetId: link.targetId },
    ]);
  }
  return update(current, "link", {
    links: [...current.links, link],
  });
}

/** Replay contiguous snapshots while preserving immutable scope identity and normalizing the additive submissions field. */
export function replayWorkItem(
  events: readonly WorkItemTransition[],
): WorkItemState {
  if (events.length === 0) {
    throw new WorkItemInvariantError("cannot replay an empty Work Item");
  }
  let state: WorkItemState | undefined;
  for (const event of events) {
    // `submissions` was added to the v1 snapshot additively. Normalize older
    // committed snapshots instead of making the frozen event schema unreadable.
    const eventState: WorkItemState = {
      ...event.state,
      submissions: event.state.submissions ?? [],
    };
    const version = state?.version ?? 0;
    if (
      event.type !== "orchestra.work-item.transitioned.v1" ||
      event.previousVersion !== version ||
      eventState.version !== version + 1
    ) {
      throw new WorkItemInvariantError("invalid Work Item event sequence");
    }
    if (
      state !== undefined &&
      (eventState.id !== state.id ||
        eventState.key !== state.key ||
        eventState.tenantId !== state.tenantId ||
        eventState.workspaceId !== state.workspaceId ||
        eventState.projectId !== state.projectId ||
        eventState.milestoneId !== state.milestoneId ||
        eventState.parentId !== state.parentId ||
        eventState.originRef !== state.originRef ||
        eventState.aclSnapshotId !== state.aclSnapshotId ||
        eventState.retentionPolicyId !== state.retentionPolicyId)
    ) {
      throw new WorkItemInvariantError(
        "event changes immutable Work Item identity",
      );
    }
    validateWorkItem(eventState);
    state = eventState;
  }
  return state as WorkItemState;
}

/**
 * ADR-380/381: the fields that define the work a Task gives its owner. Only the Agent or the human changes them; every other
 * field is Orchestra's bookkeeping (dependency links, overlays, reports, checks, flags).
 */
export const WORK_ITEM_DEFINITION_FIELDS: ReadonlySet<string> = new Set([
  "executionContract", "descriptionRef", "titleRef", "kind", "planTask", "parentId", "classification", "aclSnapshotId",
]);

/** ADR-382: whether two records of one Task define the same work, whatever bookkeeping changed between them. */
export function sameWorkItemDefinition(left: WorkItemState, right: WorkItemState): boolean {
  const same = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => same(value, b[index]));
    }
    const leftKeys = Object.keys(a).sort();
    const rightKeys = Object.keys(b).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] &&
      same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
  };
  return [...WORK_ITEM_DEFINITION_FIELDS].every(field => same((left as unknown as Record<string, unknown>)[field],
    (right as unknown as Record<string, unknown>)[field]));
}

/** Query the generic lifecycle edge table; command-specific settlement paths enforce their own gates. */
export function isAllowedWorkItemTransition(
  from: WorkItemLifecycle,
  to: WorkItemLifecycle,
): boolean {
  return ALLOWED_LIFECYCLE[from].has(to);
}

/** Select the highest recorded version per stable check key and return them in key order. */
export function currentChecks(
  state: WorkItemState,
): readonly WorkItemCheck[] {
  const byKey = new Map<string, WorkItemCheck>();
  for (const check of state.checks) {
    const prior = byKey.get(check.key);
    if (prior === undefined || check.version > prior.version) {
      byKey.set(check.key, check);
    }
  }
  return [...byKey.values()].sort((left, right) =>
    left.key.localeCompare(right.key),
  );
}

/** Check aggregate identity, wait consistency, assignment/check generations, submission uniqueness and monotonic resolution history. */
export function validateWorkItem(state: WorkItemState): void {
  if (!Number.isSafeInteger(state.version) || state.version < 1) {
    throw new WorkItemInvariantError("version must be positive");
  }
  for (const value of [
    state.id,
    state.key,
    state.tenantId,
    state.workspaceId,
    state.projectId,
    state.titleRef,
    state.descriptionRef,
    state.kind,
    state.readyPolicyVersionId,
    state.donePolicyVersionId,
    state.aclSnapshotId,
    state.retentionPolicyId,
    state.originRef,
  ]) {
    requireText(value, "Work Item binding");
  }
  if (state.waitKind === "NONE" && state.attention === "BLOCKED") {
    throw new WorkItemInvariantError(
      "blocked attention requires an explicit wait",
    );
  }
  if (state.waitKind !== "NONE" && state.attention === "NORMAL") {
    throw new WorkItemInvariantError(
      "an explicit wait requires non-normal attention",
    );
  }
  if (
    state.assignmentGeneration !==
    (state.assignments.at(-1)?.generation ?? 0)
  ) {
    throw new WorkItemInvariantError("assignment generation is not monotonic");
  }
  if (state.classification.length === 0) {
    throw new WorkItemInvariantError("classification must not be empty");
  }
  if (
    !WORK_ITEM_KINDS.includes(state.kind) ||
    !["P0", "P1", "P2", "P3", "P4"].includes(state.priority)
  ) {
    throw new WorkItemInvariantError("Work Item kind or priority is invalid");
  }
  if (state.executionContract !== undefined) {
    validateWorkItemExecutionContract(state.executionContract);
  }
  if (
    state.assignments.some(
      (assignment, index) => assignment.generation !== index + 1,
    ) ||
    state.assignments.filter(({ active }) => active).length > 1
  ) {
    throw new WorkItemInvariantError(
      "assignment generations must be gap-free with at most one current owner",
    );
  }
  const checkVersions = new Map<string, number>();
  for (const check of state.checks) {
    validateCheck(check);
    const prior = checkVersions.get(check.key) ?? 0;
    if (check.version !== prior + 1) {
      throw new WorkItemInvariantError(
        "check versions must be gap-free per stable key",
      );
    }
    checkVersions.set(check.key, Math.max(prior, check.version));
  }
  if (
    new Set(state.evidence.map(({ id }) => id)).size !==
    state.evidence.length
  ) {
    throw new WorkItemInvariantError("evidence IDs must be unique");
  }
  if (
    new Set(state.submissions.map(({ id }) => id)).size !==
    state.submissions.length
  ) {
    throw new WorkItemInvariantError("candidate submission IDs must be unique");
  }
  for (const submission of state.submissions) validateCandidateSubmission(submission);
  const resolutions = state.resolutions.map(({ generation }) => generation);
  if (
    resolutions.some(
      (generation, index) =>
        index > 0 && generation <= (resolutions[index - 1] ?? 0),
    )
  ) {
    throw new WorkItemInvariantError(
      "resolution generations must be strictly increasing",
    );
  }
  const latestResolutionGeneration =
    state.resolutions.at(-1)?.generation ?? 0;
  const latestReopenGeneration = state.reopens.at(-1)?.generation ?? 0;
  if (
    state.resolutionGeneration <
    Math.max(latestResolutionGeneration, latestReopenGeneration)
  ) {
    throw new WorkItemInvariantError(
      "resolution generation cannot move backwards",
    );
  }
}

/** Validate the authored action, evidence/output policy and optional Git, review, remote and discussion grants as one execution contract. */
export function validateWorkItemExecutionContract(
  contract: WorkItemExecutionContract,
): void {
  if (contract.humanDirection !== undefined) {
    try { validateHumanTaskDirection(contract.humanDirection); } catch {
      throw new WorkItemInvariantError("execution contract human direction is invalid");
    }
  }
  if (contract.designSkill !== undefined && !isTaskDesignSkill(contract.designSkill)) {
    throw new WorkItemInvariantError("execution contract design skill is invalid");
  }
  if (contract.reviewedAssets !== undefined && (!validReviewedAssets(contract.reviewedAssets) ||
      (contract.reviewedAssets.some(item => item.projectPath !== undefined) &&
        (contract.artifactPolicy !== "workspaceChanges" || contract.git?.operation !== "work" ||
          contract.git.targetRef !== undefined || contract.git.historyPolicy === "rewrite")) ||
      contract.action !== "work" || contract.remoteExecution !== undefined ||
      (contract.artifactPolicy !== "workspaceChanges" && contract.artifactPolicy !== "projectOutput") ||
      (contract.artifactPolicy !== "projectOutput" && contract.reviewedAssets.some(item => item.purpose === "revision")))) {
    throw new WorkItemInvariantError("execution contract reviewed assets are invalid");
  }
  if (contract.helperProfileIds !== undefined && !validHelperProfileIds(contract.helperProfileIds)) {
    throw new WorkItemInvariantError("execution contract helper profiles are invalid");
  }
  parseGitHubWriteOperations(contract.githubOperations);
  try { parseTaskGitUpstreamRefresh(contract.gitUpstreamRefresh, contract.action, contract.git, contract.remoteExecution); } catch {
    throw new WorkItemInvariantError("execution contract Git upstream grant is invalid");
  }
  if (contract.git !== undefined) {
    try { validateTaskGitContract(contract.git, contract); } catch {
      throw new WorkItemInvariantError("execution contract Git intent is invalid");
    }
  }
  if (!(["work", "publishPreview", "verifyPreview"] as const).includes(
    contract.action,
  )) {
    throw new WorkItemInvariantError("execution contract action is invalid");
  }
  if (
    contract.artifactPolicy !== undefined &&
    !(["evidenceOnly", "workspaceChanges", "projectOutput"] as const).includes(
      contract.artifactPolicy,
    )
  ) {
    throw new WorkItemInvariantError("execution contract artifact policy is invalid");
  }
  if (
    !validPreviewArtifactPolicy(contract.action, contract.artifactPolicy)
  ) {
    throw new WorkItemInvariantError(
      "Preview execution contracts must consume sealed project output",
    );
  }
  if (
    contract.previewOperationBudget !== undefined &&
    (!Number.isSafeInteger(contract.previewOperationBudget) ||
      contract.previewOperationBudget < 1)
  ) {
    throw new WorkItemInvariantError(
      "execution contract Preview operation budget is invalid",
    );
  }
  requireText(contract.stopCondition, "executionContract.stopCondition");
  if (
    contract.acceptanceCriteria.length === 0 ||
    contract.evidenceRequirements.length === 0
  ) {
    throw new WorkItemInvariantError(
      "execution contract criteria and evidence must not be empty",
    );
  }
  for (const criterion of contract.acceptanceCriteria) {
    requireText(criterion, "executionContract.acceptanceCriteria");
  }
  for (const requirement of contract.evidenceRequirements) {
    requireText(requirement, "executionContract.evidenceRequirements");
  }
  if (contract.reviewTask !== undefined) {
    validateReviewTaskContract(contract.reviewTask);
  }
  // ADR-354: a research run is one ordinary working Task, never a room or a review.
  if (contract.research !== undefined) {
    try { parseResearchSpecification(contract.research); } catch {
      throw new WorkItemInvariantError("execution contract research run is invalid");
    }
    if (contract.action !== "work" || contract.deliberation !== undefined || contract.reviewTask !== undefined) {
      throw new WorkItemInvariantError("a research run is a working Task without a room or review");
    }
  }
  if (contract.remoteExecution !== undefined) {
    try {
      validateRemoteTaskExecutionPlacement(contract.remoteExecution);
    } catch (error) {
      throw new WorkItemInvariantError(
        error instanceof Error ? error.message : "remote execution placement is invalid",
      );
    }
  }
  if (contract.deliberation !== undefined) {
    const deliberation = contract.deliberation;
    if (deliberation.chatroom !== undefined) {
      try { parseChatroomContract(deliberation.chatroom); } catch {
        throw new WorkItemInvariantError("execution contract chatroom is invalid");
      }
      if (contract.action !== "work" || contract.artifactPolicy !== "evidenceOnly" ||
        deliberation.technicalCollaboration === true || deliberation.maxContributionsPerParticipant < (deliberation.chatroom.requirePeerReply ? 2 : 1) ||
        !validChatroomParticipants(deliberation.chatroom, deliberation.participantAgentIds)) {
        throw new WorkItemInvariantError("chatroom requires evidence-only discussion and peer-reply capacity");
      }
    }
    requireText(deliberation.sessionId, "executionContract.deliberation.sessionId");
    requireText(deliberation.topic, "executionContract.deliberation.topic");
    if (
      deliberation.sessionId.length > 128 ||
      deliberation.topic.length > 1_024 ||
      deliberation.participantAgentIds.length < (deliberation.chatroom?.mode === "research" ? 1 : 2) ||
      deliberation.participantAgentIds.length > 16 ||
      new Set(deliberation.participantAgentIds).size !==
        deliberation.participantAgentIds.length ||
      deliberation.participantAgentIds.some((agentId) =>
        agentId.trim().length === 0 || agentId.includes("\0") || agentId.length > 512
      ) ||
      !Number.isSafeInteger(deliberation.maxContributionsPerParticipant) ||
      deliberation.maxContributionsPerParticipant < 1 ||
      deliberation.maxContributionsPerParticipant > 8 ||
      !Number.isSafeInteger(deliberation.maxContributionBytes) ||
      deliberation.maxContributionBytes < 256 ||
      deliberation.maxContributionBytes > 4_096
      || (deliberation.technicalCollaboration !== undefined &&
        typeof deliberation.technicalCollaboration !== "boolean")
    ) {
      throw new WorkItemInvariantError("execution contract deliberation is invalid");
    }
  }
}

/** Reject a hard-edge graph when depth-first traversal finds a node already on the current path. */
function assertAcyclic(edges: readonly WorkGraphEdge[]): void {
  const graph = new Map<string, string[]>();
  for (const edge of edges) {
    const targets = graph.get(edge.sourceId) ?? [];
    targets.push(edge.targetId);
    graph.set(edge.sourceId, targets);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();

  // A node on the active recursion path indicates a cycle; completed nodes can be reused safely.
  const visit = (node: string): boolean => {
    if (visiting.has(node)) {
      return false;
    }
    if (visited.has(node)) {
      return true;
    }
    visiting.add(node);
    for (const target of graph.get(node) ?? []) {
      if (!visit(target)) {
        return false;
      }
    }
    visiting.delete(node);
    visited.add(node);
    return true;
  };
  for (const node of graph.keys()) {
    if (!visit(node)) {
      throw new WorkItemGateError("RELATIONSHIP_NOT_ALLOWED");
    }
  }
}

/** Apply a declared generic lifecycle edge to mutable work before constructing the validated transition. */
function lifecycle(
  current: WorkItemState,
  action: string,
  target: WorkItemLifecycle,
): WorkItemTransition {
  assertMutable(current);
  if (!ALLOWED_LIFECYCLE[current.lifecycle].has(target)) {
    throw new WorkItemConflictError(
      `undeclared Work Item transition ${current.lifecycle} -> ${target}`,
    );
  }
  return update(current, action, { lifecycle: target });
}

/** Advance the event version once and validate the resulting snapshot; command functions own lifecycle and authority gates. */
function update(
  current: WorkItemState,
  action: string,
  changes: Partial<WorkItemState>,
): WorkItemTransition {
  const state = { ...current, ...changes, version: current.version + 1 };
  validateWorkItem(state);
  return {
    type: "orchestra.work-item.transitioned.v1",
    action,
    previousVersion: current.version,
    state,
  };
}

/** Preserve the old check/evidence and append an open successor with explicit invalidation links. */
function invalidateCheckState(
  current: WorkItemState,
  checkKey: string,
  reasonCode: string,
): WorkItemState {
  const check = currentCheck(current, checkKey);
  if (check === undefined) {
    throw new WorkItemConflictError(
      "current check does not exist",
      "WORK_ITEM_CHECK_NOT_FOUND",
    );
  }
  const replacement: WorkItemCheck = {
    ...check,
    version: check.version + 1,
    state: "OPEN",
    evidenceIds: [],
    waiver: undefined,
  };
  return {
    ...current,
    checks: [...current.checks, replacement],
    invalidations: [
      ...current.invalidations,
      ...check.evidenceIds.map((evidenceId) => ({
        evidenceId,
        checkKey,
        priorCheckVersion: check.version,
        replacementCheckVersion: replacement.version,
        reasonCode,
      })),
    ],
  };
}

/** Require the latest mandatory checks in the selected phases to be passed or covered by a current waiver. */
function requireChecksSatisfied(
  current: WorkItemState,
  phases: ReadonlySet<CheckPhase>,
  validAt: string,
): void {
  const unsatisfied = currentChecks(current).filter(
    (check) =>
      check.required &&
      phases.has(check.phase) &&
      !isCheckSatisfied(check, validAt),
  );
  if (unsatisfied.length > 0) {
    throw new WorkItemGateError("required current checks are not satisfied");
  }
}

/** Resolve the latest version of one stable check key. */
function currentCheck(
  current: WorkItemState,
  key: string,
): WorkItemCheck | undefined {
  return currentChecks(current).find((check) => check.key === key);
}

/** Replace one key/version record while retaining every other historical check version. */
function replaceCurrentCheck(
  checks: readonly WorkItemCheck[],
  replacement: WorkItemCheck,
): readonly WorkItemCheck[] {
  return checks.map((check) =>
    check.key === replacement.key && check.version === replacement.version
      ? replacement
      : check,
  );
}

/** Require nonquarantined evidence with exact scope, check, subject, action, environment and verifier bindings; required checks reject owner self-verification. */
function validateEvidence(
  current: WorkItemState,
  check: WorkItemCheck,
  evidence: CheckEvidence,
): void {
  const textFields: Readonly<Record<string, unknown>> = {
    id: evidence.id,
    schemaId: evidence.schemaId,
    contentHash: evidence.contentHash,
    retentionPolicyId: evidence.retentionPolicyId,
    actionHash: evidence.actionHash,
    toolId: evidence.toolId,
    toolVersion: evidence.toolVersion,
    effectiveIsolation: evidence.effectiveIsolation,
    agentAttemptId: evidence.agentAttemptId,
    executorId: evidence.executorId,
    causalCommandId: evidence.causalCommandId,
    policyDecisionId: evidence.policyDecisionId,
  };
  const missingBinding = Object.entries(textFields).find(
    ([, value]) => typeof value !== "string" || value.length === 0,
  );
  if (missingBinding !== undefined) {
    throw new WorkItemGateError(
      `evidence has a missing immutable binding: ${missingBinding[0]}`,
    );
  }
  if (
    evidence.quarantined ||
    evidence.tenantId !== current.tenantId ||
    evidence.projectId !== current.projectId ||
    evidence.workItemId !== current.id ||
    evidence.retentionPolicyId !== current.retentionPolicyId ||
    !sameStrings(evidence.classification, current.classification) ||
    evidence.workItemVersion !== current.version ||
    evidence.checkVersion !== check.version ||
    evidence.schemaId !== check.evidenceSchemaId ||
    evidence.subjectKind !== check.subjectKind ||
    evidence.subjectHash !== check.subjectHash ||
    evidence.actionHash !== check.actionHash ||
    evidence.environmentFingerprint !== check.environmentFingerprint ||
    evidence.checkKey !== check.key ||
    !isSha256(evidence.contentHash) ||
    !isSha256(evidence.subjectHash) ||
    !isSha256(evidence.actionHash) ||
    !isSha256(evidence.environmentFingerprint) ||
    !Number.isSafeInteger(evidence.fence) ||
    evidence.fence < 1 ||
    evidence.logArtifactRefs.length === 0 ||
    !Number.isFinite(Date.parse(evidence.startedAt)) ||
    !Number.isFinite(Date.parse(evidence.completedAt)) ||
    Date.parse(evidence.completedAt) < Date.parse(evidence.startedAt) ||
    evidence.verifier.id !== check.verifierRef
  ) {
    throw new WorkItemGateError(
      "evidence does not match the current exact check binding",
    );
  }
  const owner = current.assignments.at(-1)?.owner;
  if (
    check.required &&
    owner !== undefined &&
    samePrincipal(owner, evidence.verifier)
  ) {
    throw new WorkItemGateError(
      "accountable owner cannot self-verify a required check",
    );
  }
}

/** Require positive check versions, immutable hash syntax and evidence or waiver backing for settled check states. */
function validateCheck(check: WorkItemCheck): void {
  for (const value of [
    check.id,
    check.key,
    check.verifierRef,
    check.evidenceSchemaId,
    check.subjectHash,
    check.actionHash,
    check.environmentFingerprint,
    check.verifierPolicyVersion,
  ]) {
    requireText(value, "check binding");
  }
  if (!Number.isSafeInteger(check.version) || check.version < 1) {
    throw new WorkItemInvariantError("check version must be positive");
  }
  if (
    !isSha256(check.subjectHash) ||
    !isSha256(check.actionHash) ||
    !isSha256(check.environmentFingerprint)
  ) {
    throw new WorkItemInvariantError(
      "check subject, action, and environment must be immutable hashes",
    );
  }
  if (
    check.state === "PASSED" &&
    check.evidenceIds.length === 0 ||
    check.state === "WAIVED" &&
    check.waiver === undefined
  ) {
    throw new WorkItemInvariantError(
      "passed/waived checks require evidence or a waiver",
    );
  }
}

/** Recognize the prefixed SHA-256 syntax accepted by check bindings, including uppercase hex. */
function isSha256(value: string): boolean {
  return /^sha256:[a-f0-9]{64}$/i.test(value);
}

/** Compare classification arrays exactly, including order, rather than treating them as interchangeable sets. */
function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/** Accept a passed check or a waiver whose optional expiry remains after the supplied evaluation time. */
function isCheckSatisfied(check: WorkItemCheck, validAt: string): boolean {
  if (check.state === "PASSED") {
    return true;
  }
  if (check.state !== "WAIVED" || check.waiver === undefined) {
    return false;
  }
  return (
    check.waiver.expiresAt === undefined ||
    Number.isFinite(Date.parse(check.waiver.expiresAt)) &&
      Date.parse(check.waiver.expiresAt) > Date.parse(validAt)
  );
}

/** Require mutable valid work in the command’s exact expected lifecycle. */
function requireLifecycle(
  current: WorkItemState,
  expected: WorkItemLifecycle,
): void {
  assertMutable(current);
  if (current.lifecycle !== expected) {
    throw new WorkItemConflictError(
      `expected ${expected}, actual ${current.lifecycle}`,
    );
  }
}

/** Validate the snapshot and refuse ordinary mutations to closed or cancelled work. */
function assertMutable(current: WorkItemState): void {
  validateWorkItem(current);
  if (TERMINAL.has(current.lifecycle)) {
    throw new WorkItemConflictError(
      `terminal Work Item ${current.lifecycle} is immutable`,
    );
  }
}

/** Compare actor kind and identity without conflating users and agents sharing an ID. */
function samePrincipal(left: ActorRef, right: ActorRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}

/** Validate Plan/requirement coordinates, positive ordinals and nonempty mappings, allowing only executable optional work kinds. */
function validatePlanTask(binding: PlanTaskBinding): void {
  for (const value of [
    binding.planVersionId,
    binding.planVersionHash,
    binding.taskKey,
    binding.taskId,
    binding.taskHash,
    binding.templateVersion,
    binding.requirementSetId,
    binding.requirementSetVersionId,
    binding.requirementSetContentHash,
    ...binding.requirementKeys,
    ...binding.acceptanceCriterionKeys,
  ]) {
    requireText(value, "planTask binding");
  }
  if (
    binding.planVersionOrdinal < 1 ||
    binding.requirementSetOrdinal < 1
  ) {
    throw new WorkItemInvariantError(
      "planTask version ordinals must be positive",
    );
  }
  if (
    binding.requirementKeys.length === 0 ||
    binding.acceptanceCriterionKeys.length === 0
  ) {
    throw new WorkItemInvariantError(
      "planTask requires requirement and criterion mappings",
    );
  }
  if (
    binding.workKind !== undefined &&
    !WORK_ITEM_KINDS.filter((kind) => kind !== "epic" && kind !== "feature")
      .includes(binding.workKind)
  ) {
    throw new WorkItemInvariantError("planTask work kind must be executable work");
  }
}

/** Reject empty required binding strings while preserving their exact submitted value. */
function requireText(value: string, field: string): void {
  if (value.length === 0) {
    throw new WorkItemInvariantError(`${field} must not be empty`);
  }
}
