/** Applies native Manager commands through existing project and Jira authorities. Reads expose bounded current evidence; mutations preserve exact owners, versions and recorded completion policy. */
import { featureAssignments } from "./feature-checkout.js";
import type { ProjectJiraSource, RegisteredProject, WorkItemState, JsonObject, ProjectJiraItem, ProjectJiraWorkList, ProjectJiraWorkListItem,
  ProjectPlanState, ProjectDiagramKind, AdjustableLimitsPort } from "../domain/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS } from "../domain/index.js";
import { PROJECT_DIAGRAM_KINDS, PROJECT_DIAGRAM_LIMITS, ProjectDiagramError, parseProjectDiagramDocument, parseProjectDiagramName, projectDiagramShapes,
  MAX_MANAGER_QUESTION_CHARS, MAX_MANAGER_QUESTION_CHOICE_CHARS } from "../domain/index.js";
import type { ProjectDiagramService } from "./project-diagram-service.js";
import { hasProjectDiagramDocument, projectDiagramOutline, projectDiagramSummary, projectDiagramView } from "./project-diagram-view.js";
import { parseManagerDesign } from "./manager-design-markup.js";
import { ProjectDesignError, ProjectDesignThemeFilterError, parseProjectDesignName, parseProjectDesignThemeFilter,
  projectDesignTemplate, projectDesignTemplateDocument, projectDesignWarnings } from "../domain/index.js";
import type { ProjectDesignService } from "./project-design-service.js";
import { hasProjectDesignDocument, projectDesignEditReply, projectDesignOpenSlots, projectDesignOutline, projectDesignReadView, projectDesignRefusal, projectDesignSummary,
  projectDesignView } from "./project-design-view.js";
import { projectDesignTokensRead } from "./project-design-tokens.js";
import { managerDesignThemes } from "./project-design-themes-view.js";
import { managerDesignTemplates } from "./project-design-templates-view.js";
import { assetAssignment, dependencyAssets, pinReviewedAssets, reviewedAssetDetails, type ReviewedAssetSnapshot } from "./manager-reviewed-assets.js";
import { projectInputCitations, submittedArtifactId } from "./project-artifact-catalog.js";
import { isSignInContinuation, isTaskTokenBudgetContinueAssignment, MAX_OWNED_PATHS, AGENT_REVIEW_FINDING_PREFIX, agentRescue, isOwnedPath, ownedPathsOverlap, ownsRepositoryPath,
  PLANNING_STAGE_ID, ProjectPlanError, assertProjectPlanStageAcceptsWork, projectPlanActiveStageIds, projectPlanPhaseLabel, projectPlanReviews, projectPlanStageReview, projectPlanStageStatus, projectPlanTasksDone,
  isAgentAssignableProfile, isSubagentId, isTeamAgent, taskTakeoverRequest, agentModelFailed, agentRestarts,
  taskRecoveryLimits, taskRecoveryRepeatsModel, taskRecoveryStep, untriedModelProfileIds, activeTasksByProfile, spawnSubagentId, dependencySatisfied,
  subagentProfileId, validateTaskGitContract, type TaskGitContract, type TaskRecoveryStep } from "../domain/index.js";
import { executionHoldKind, requiresProviderSignIn, type TaskExecutionDecision, type ManagerContextBridgeTurn,
  type ManagerConsultantResponse, type ManagerJiraAction, type ManagerProjectContext } from "../ports/index.js";
import type { ManagerGitUpstreamAuthority } from "./manager-context-bridge-service.js";
import type { ManagerJiraCommandService, ManagerJiraActivation } from "./manager-jira-command-service.js";
import type { WorkItemCommandAuthority, WorkItemService } from "./work-item-service.js";
import type { ManagerCommandReceipt } from "./manager-attention-service.js";
import type { ManagerHierarchyCommandState } from "./manager-hierarchy-command-journal-service.js";
import type { TaskResultMergeOutcome } from "./task-result-merge.js";
import { managerMergeRepairGuidance } from "./manager-merge-repair-guidance.js";
import { TaskRestartError, TaskRestartService, type TaskRestartResult } from "./task-restart-service.js";
import type { QueuedSubagentDecision, SubagentDecisionApplication } from "./subagent-inbox.js";

/** ADR-372: an authored replacement of a Task that already has its one successor. */
const REPLACEMENT_EXISTS_GUIDANCE = "A replacement is already recorded or being materialized. Read the old Task with get_work for its replacement. Reuse the original requestId for an identical interrupted command; do not create another successor.";
/** ADR-385: a fix is one Task, for one subagent, in the reviewed request's phase. */
const FIX_INVALID_GUIDANCE = "A fix is one Task for one subagent: send fixes with exactly one assignment that lists every finding, without replaces, and leave stageId out or name the phase of the request it fixes. Nothing was changed.";
/** ADR-420: a Task cites the human's files by artifact path, which reaches any file given to the project. */
const INPUT_NOT_FOUND_GUIDANCE = "this cite names no file the human gave this project. Copy each file's cite from the conversation's attachments or artifact_list(type=input), or leave it out. Nothing was filed.";
const ATTACHMENT_MISSING_GUIDANCE = "attachmentIds take only the files of the messages this turn carries. Cite any file the human gave the project as Artifacts/input:<id> in the Task's instructions instead; its subagent receives it. Nothing was filed.";
/** ADR-373: what the Agent does when restart_work refuses; every refusal changed nothing. */
const TASK_RESTART_GUIDANCE: Readonly<Record<string, string>> = {
  TASK_RESTART_NOT_FOUND: "The Task is not in this project. Read get_work for its ID. Nothing was changed.",
  TASK_RESTART_NOT_A_TASK: "Only an executable Task can be restarted. Nothing was changed.",
  TASK_RESTART_ALREADY_COMPLETED: "This Task completed; file new work with delegate_work instead. Nothing was changed.",
  TASK_RESTART_UNDER_REVIEW: "Its result waits for review: accept_work or request_changes. To replace that result, stop_work the Task and file the replacement with delegate_work(replaces). Nothing was changed.",
  TASK_RESTART_UNSUPPORTED: "A chatroom round, research run or review Task keeps its own lifecycle: stop_work it, then file it again with delegate_work. Nothing was changed.",
  TASK_RESTART_ALREADY_REPLACED: "This Task already has a replacement. Read the old Task with get_work for its replacement and restart that one if it is stuck. Nothing was changed.",
  MANAGER_TOOL_REPLACEMENT_EXISTS: "This Task already has a replacement. Read the old Task with get_work for its replacement and restart that one if it is stuck. Nothing was changed.",
  TASK_RESTART_TURN_STOPPING: "Its turn was asked to stop but has not ended yet, so no copy was filed. Call restart_work again in a moment with a new requestId.",
};
import { assertAgentAssignments, subagentsDoTheWorkInstruction, taskRecoveryInstruction, repeatedModelWarning, managerDelegationDecision, managerToolFailure, managerToolJson,
  dependencyOutputGuidance, managerToolText, managerToolObject, managerHistoryPolicy, idleProfilesPassedOver, type ManagerMcpCommand } from "./manager-mcp-commands.js";
import { managerContextOverview, managerWorkPage, managerContextDocument, managerContextIndex, managerContextRecordId,
  MANAGER_CONTEXT_SECTIONS, type ManagerContextSection, type ManagerReadCountWarning } from "./manager-context-view.js";
import { managerPlanRead, managerPlaybookRead, visibleCriteria, projectPlanOpenWork, projectPlanRoundOpen, projectPlanRounds, projectPlanWaitingOnYou } from "./manager-plan-view.js";
import { projectPlanFailureCode, type ProjectPlanCommandService } from "./project-plan-commands.js";
import { projectPlanBrowserChecks } from "./work-plan-projection.js";
import type { ProjectPlanAuthority } from "./project-plan-service.js";

/** Supplies current project context, command authority, durable Jira effects and addressed execution operations. */
export interface ManagerMcpControllerDependencies {
  readonly reviewedAssets?: (projectId: string) => Promise<ReviewedAssetSnapshot>;
  readonly digest: (preimage: string) => string;
  readonly project: (projectId: string) => Promise<RegisteredProject>;
  readonly overviewContext: (projectId: string, sessionKind?: "human" | "project") => Promise<ManagerProjectContext>;
  readonly taskList: (projectId: string) => Promise<ManagerProjectContext["jira"]>;
  readonly workList?: (projectId: string) => Promise<ProjectJiraWorkList>;
  readonly contextSection: (project: RegisteredProject, section: ManagerContextSection) => Promise<unknown>;
  /** Only current Tasks and repository coordinates are needed to file a delegation. */
  readonly delegationContext: (projectId: string, needsRequests: boolean) => Promise<{
    readonly jira: Pick<ProjectJiraWorkList, "items">;
    readonly checkoutSources?: readonly ProjectJiraSource[];
    readonly projectRepository?: Pick<NonNullable<ManagerProjectContext["projectRepository"]>,
      "repositoryId" | "repositoryGeneration" | "integrationRef" | "headCommit">;
  }>;
  readonly authority: (project: RegisteredProject, sourceId: string) => WorkItemCommandAuthority;
  readonly workItems: Pick<WorkItemService, "read">;
  readonly jira: ManagerJiraCommandService;
  readonly activate: (project: RegisteredProject, sourceId: string, activation: ManagerJiraActivation) => void;
  readonly actions: (project: RegisteredProject, sourceId: string, actions: readonly ManagerJiraAction[]) => Promise<readonly ManagerCommandReceipt[]>;
  readonly respond: (project: RegisteredProject, sourceId: string, message: string, response: ManagerConsultantResponse) => Promise<string>;
  readonly receipts: (projectId: string, sessionKind?: "human" | "project") => Promise<unknown>;
  readonly execution?: (state: WorkItemState) => Promise<JsonObject | undefined>;
  readonly checkout?: (state: WorkItemState) => Promise<JsonObject | undefined>;
  /** Distinguish a spent allowance from lost sign-in. Neither authorizes another attempt. */
  readonly usageLimit?: (project: RegisteredProject, state: WorkItemState) => TaskExecutionDecision | undefined;
  readonly repeatedRequestTooLarge?: (state: WorkItemState) => boolean;
  readonly unchargedGenerations?: (state: WorkItemState) => ReadonlySet<number> | undefined;
  /** Absolute reset only while Orchestra holds a continuation for this exact assignment. */
  readonly providerResetAt?: (project: RegisteredProject, state: WorkItemState) => string | undefined;
  readonly prepareRetry: (project: RegisteredProject, state: WorkItemState, targetAgentId?: string) => Promise<void>;
  /** Repair exact retained custody without changing Task assignment, retry allowances, review or execution. */
  readonly repairWork?: (project: RegisteredProject, state: WorkItemState, action: "dependencies" | "runtime",
    operationId: string, validate: () => Promise<void>) => Promise<JsonObject>;
  /** Historical positive proof for an interrupted reply; this is a read, never permission to repeat a repair. */
  readonly repairReceipt?: (project: RegisteredProject, operationId: string, action: "dependencies" | "runtime") => Promise<JsonObject | undefined>;
  /** ADR-300: merge an accepted result's changes into the project branch before its Task closes. */
  readonly mergeResult?: (project: RegisteredProject, state: WorkItemState) => Promise<TaskResultMergeOutcome>;
  /** ADR-344: keep the Agent's acceptance of a result whose checks still run, to complete when they pass. */
  readonly acceptAfterChecks?: (project: RegisteredProject, sourceId: string, input: { readonly workItemId: string; readonly expectedVersion: number;
    readonly candidateId: string; readonly reason: string }) => void;
  /**
   * ADR-382: put a decision the Agent made while its subagent's turn still runs into that subagent's inbox; it applies when the
   * turn ends. Without an inbox the decision is refused with TASK_RETRY_ATTEMPT_STILL_RUNNING.
   */
  readonly queueBehindTurn?: (project: RegisteredProject, decision: QueuedAgentDecision) => void;
  /** ADR-373: interrupt the running turns of a Task the Agent stopped, so its subagent frees its slot; resolves to how many it stopped. */
  readonly interruptTask?: (project: RegisteredProject, workItemId: string, key: string) => Promise<number>;
  /** ADR-373: the break glass. Files a fresh copy of a stuck Task for a new subagent, moves its waiting Tasks to it and closes the old one. */
  /** ADR-373: the Tasks that waited on a retired Task wait on its successor; resolves to the unfinished Tasks that now wait on it. */
  readonly moveWaits?: (project: RegisteredProject, fromId: string, toId: string, key: string) => Promise<readonly string[]>;
  readonly restartTask?: (project: RegisteredProject, state: WorkItemState, input: { readonly sourceId: string; readonly profileId: string;
    readonly reason: string; readonly stageId?: string; readonly planTaskId?: string; readonly fixOf?: string; readonly manualReview: boolean }) => Promise<TaskRestartResult>;
  /** ADR-311: the shared plan; absent where plans are not composed. */
  readonly plans?: Pick<ProjectPlanCommandService, "read" | "edit" | "propose" | "submitStage">;
  /** Only the persisted human selection determines the current journey mode. */
  readonly readPhaseMode: (projectId: string) => Promise<"oneShot" | "guided" | undefined>;
  /** Service-owned review policy. Tool arguments never choose whether a checkpoint is automatic. */
  readonly afterStageSubmission?: (project: RegisteredProject, submitted: ProjectPlanState, stageId: string, sourceMessageId: string) =>
    Promise<ProjectPlanState | "continuing" | "pending" | undefined>;
  /** Records one content-free trace of the Agent's plan command or refused phase work; stable codes and counts only. */
  readonly planTrace?: (event: ManagerPlanTrace) => void;
  /** ADR-315: the project's diagrams, which the Agent draws and reads; absent where they are not composed. */
  readonly diagrams?: Pick<ProjectDiagramService, "list" | "read" | "save" | "remove">;
  /** ADR-360: the project's designs, which the Agent designs (ADR-389: subagents too, through the bridge); absent where they are not composed. */
  readonly designs?: Pick<ProjectDesignService, "list" | "read" | "save" | "saveScreen" | "editScreen" | "remove" | "writeTheme">;
  /** ADR-420: the attachment IDs of the files the human gave the project, which a Task may cite; absent where they are not composed. */
  readonly projectInputIds?: (projectId: string) => Promise<ReadonlySet<string>>;
  /** ADR-323: posts the Agent's question to the human in the conversation, once per request, and returns its message id. */
  readonly ask?: (project: RegisteredProject, sourceId: string, question: ManagerQuestion) => Promise<string>;
  /** ADR-327: the human-set limits; the retry and takeover bounds are read on each command. */
  readonly limits?: AdjustableLimitsPort;
  /** ADR-374: one content-free warning when a recovery step goes ahead though it repeats a model that failed the Task; it never changes the outcome. */
  readonly recoveryWarning?: (event: TaskRecoveryWarning) => void;
  /** Count-only read capacity warning; identities come from authenticated current authority. */
  readonly readWarning?: (event: ManagerReadCountWarning & {
    readonly severity: "warning"; readonly outcome: "succeeded"; readonly stage: "orchestra.list_work:limit";
    readonly projectId: string; readonly correlationId: string; readonly attemptId: string;
  }) => void;
}

/**
 * ADR-374: a recovery step that went ahead though a model that already failed the Task runs it. Stable codes
 * and identifiers only.
 */
export interface TaskRecoveryWarning {
  readonly code: "TASK_RECOVERY_REPEATS_MODEL";
  readonly step: "handover" | "agentRescue";
  readonly projectId: string;
  readonly workItemId: string;
  readonly correlationId: string;
}

/** ADR-344: an acceptance the Agent made while a result's checks ran, kept until they end. */
export interface KeptCheckAcceptance {
  readonly sourceId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly candidateId: string;
  readonly reason: string;
}

/**
 * ADR-373: the acceptances the Agent made while checks ran, read back from the durable command journal so a restart keeps
 * them. The latest per Task wins. A final close or post-check rejection consumes that acceptance even when
 * the Task stays at the same version. The caller still verifies the current Task version and lifecycle.
 */
export function keptCheckAcceptances(records: readonly ManagerHierarchyCommandState[],
  settledSources: ReadonlySet<string> = new Set()): readonly KeptCheckAcceptance[] {
  const kept = new Map<string, KeptCheckAcceptance>();
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  for (const record of [...records].sort((left, right) => (left.completedAt ?? "").localeCompare(right.completedAt ?? ""))) {
    const args = object(record.command["arguments"]);
    const result = object(record.result);
    if (record.status !== "completed" || record.command["commandKind"] !== "managerMcp" || record.command["command"] !== "accept_work" ||
      args === undefined || result === undefined) continue;
    const { workItemId, expectedVersion, reason } = args;
    if (result["status"] !== "waiting") {
      // A later explicit acceptance can itself finish before the earlier check callback runs.
      if (typeof workItemId === "string" && kept.get(workItemId)?.expectedVersion === expectedVersion &&
          (result["status"] === "recorded" || result["reasonCode"] === "MANAGER_TOOL_MERGE_BLOCKED")) kept.delete(workItemId);
      continue;
    }
    const candidateId = object(result["merge"])?.["candidateId"];
    if (typeof workItemId !== "string" || !Number.isSafeInteger(expectedVersion) || typeof reason !== "string" ||
      reason.trim() === "" || typeof candidateId !== "string") continue;
    kept.set(workItemId, { sourceId: record.commandId, workItemId, expectedVersion: expectedVersion as number, candidateId, reason: reason.trim() });
  }
  // Filter after selecting the latest so a consumed retry never revives an older waiting command.
  return [...kept.values()].filter(({ sourceId, workItemId }) =>
    !settledSources.has(sourceId) && !settledSources.has(`project-checks:${sourceId}:${workItemId}`));
}

/** ADR-382: an Agent decision waiting in its subagent's inbox for the subagent's turn to end. */
export interface QueuedAgentDecision extends QueuedSubagentDecision {
  readonly command: "retry_work" | "request_changes";
  /** The Agent's arguments as journaled; the decision applies at the Task's version when it applies. */
  readonly arguments: Record<string, unknown>;
  /** The assignment generation it was made for; a later handover supersedes it. */
  readonly generation: number;
  /** The Task's latest submission when it was made; a later submission supersedes it. */
  readonly submissionId?: string;
  /** The Agent turn's source message. */
  readonly sourceMessageId: string;
}

/** What the Agent hears, after the receipt says its queued decision was not applied, when the Task moved on while it waited. */
const QUEUED_DECISION_SUPERSEDED = "Meanwhile the Task moved on: it was submitted, handed over or ended. Read get_work and decide again "
  + "from its current state.";

/**
 * ADR-382: the decisions the Agent queued behind a subagent's turn, read back from the durable command journal so a restart
 * applies them. They are given in the order they were made; the caller keeps those whose Task still waits for them.
 */
export function queuedAgentDecisions(projectId: string, records: readonly ManagerHierarchyCommandState[]): readonly QueuedAgentDecision[] {
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const decisions: QueuedAgentDecision[] = [];
  for (const record of [...records].sort((left, right) => (left.completedAt ?? "").localeCompare(right.completedAt ?? ""))) {
    const command = record.command["command"];
    const args = object(record.command["arguments"]);
    const result = object(record.result);
    const sourceMessageId = record.command["sourceMessageId"];
    if (record.status !== "completed" || record.command["commandKind"] !== "managerMcp" || result?.["status"] !== "queued" ||
      (command !== "retry_work" && command !== "request_changes") || args === undefined || typeof sourceMessageId !== "string") continue;
    const { workItemId, agentId, generation, submissionId } = result;
    if (typeof workItemId !== "string" || typeof agentId !== "string" || !Number.isSafeInteger(generation) ||
      (submissionId !== undefined && typeof submissionId !== "string")) continue;
    decisions.push({ projectId, agentId, workItemId, sourceId: record.commandId, command, arguments: args,
      generation: generation as number, ...(submissionId === undefined ? {} : { submissionId }), sourceMessageId });
  }
  return decisions;
}

/** ADR-323: a question the Agent asks the human, with its choices when the answer is one of a few. */
export interface ManagerQuestion {
  readonly questionId: string;
  readonly question: string;
  readonly choices?: readonly string[];
}

/** The Agent's plan command outcome as operational evidence, keyed by its turn's correlation and attempt. */
export interface ManagerPlanTrace {
  readonly code: "PROJECT_PLAN_AGENT_COMMAND_COMMITTED" | "PROJECT_PLAN_AGENT_COMMAND_REFUSED" | "PROJECT_PLAN_AGENT_COMMAND_FAILED"
    | "PROJECT_PLAN_STAGE_WORK_REFUSED";
  readonly severity: "info" | "warning" | "error";
  readonly outcome: "succeeded" | "refused" | "failed";
  readonly projectId: string;
  /** `projectPlan:<tool>`, with the committed transition for a success. */
  readonly stage: string;
  readonly correlationId: string;
  readonly attemptId: string;
  readonly reasonCode?: string;
  readonly counters?: Readonly<Record<string, number>>;
}

/** ADR-311 plan rejections keep their stable codes; conflicts and missing records get their HTTP meaning. */
const PLAN_NOT_FOUND = new Set(["PLAN_NOT_FOUND", "PLAN_STAGE_NOT_FOUND", "PLAN_TASK_NOT_FOUND", "PLAN_PROPOSAL_NOT_FOUND", "PLAN_PLAYBOOK_NOT_FOUND"]);
const PLAN_CONFLICTS = new Set(["PLAN_VERSION_CONFLICT", "PLAN_IDEMPOTENCY_CONFLICT", "PLAN_STAGE_DONE", "PLAN_STAGE_ACTIVE",
  "PLAN_STAGE_IN_REVIEW", "PLAN_STAGE_NOT_ACTIVE", "PLAN_PROPOSAL_PENDING", "PLAN_NOT_ACCEPTED", "PLAN_CHANGE_NEEDS_PROPOSAL",
  "PLAN_REVIEW_NOT_PENDING", "PLAN_INCOMPLETE", "PLAN_STAGE_ROUNDS_EXHAUSTED", "PLAN_STAGE_WORK_OPEN", "PLAN_TASK_DONE", "PLAN_TASK_NOT_YOURS",
  "PLAN_TASK_POSITION_INVALID", "PLAN_NOT_EMPTY"]);
/** submit_stage reports phase lifecycle rejections under the tool names ADR-311 gives them. */
const STAGE_TOOL_CODES: Readonly<Record<string, string>> = {
  PLAN_STAGE_NOT_ACTIVE: "MANAGER_TOOL_STAGE_NOT_ACTIVE", PLAN_STAGE_IN_REVIEW: "MANAGER_TOOL_STAGE_IN_REVIEW",
  PLAN_STAGE_WORK_OPEN: "MANAGER_TOOL_STAGE_WORK_OPEN",
};
/** ADR-311 step 2, ADR-359: delegate_work(stageId) is rejected outside the active phases, during the phase's review and beyond its round limit. */
const STAGE_WORK_CODES: Readonly<Record<string, string>> = {
  PLAN_NOT_FOUND: "MANAGER_TOOL_STAGE_NOT_FOUND", PLAN_STAGE_NOT_FOUND: "MANAGER_TOOL_STAGE_NOT_FOUND",
  PLAN_STAGE_DONE: "MANAGER_TOOL_STAGE_DONE", PLAN_STAGE_NOT_ACTIVE: "MANAGER_TOOL_STAGE_NOT_ACTIVE",
  PLAN_STAGE_IN_REVIEW: "MANAGER_TOOL_STAGE_IN_REVIEW", PLAN_STAGE_ROUNDS_EXHAUSTED: "MANAGER_TOOL_STAGE_ROUNDS_EXHAUSTED",
};

/** ADR-315 diagram rejections keep their stable codes; a missing diagram and a stale revision get their HTTP meaning. */
const DIAGRAM_CONFLICTS = new Set(["DIAGRAM_REVISION_CONFLICT", "DIAGRAM_IDEMPOTENCY_CONFLICT", "DIAGRAM_LIMIT_REACHED"]);

/** Expand only the first revision of a shallow mind map. Keep labels under
 * Manager control and validate the resulting graph exactly like a manual write.
 * Later edits must retain explicit ids so existing Task references stay valid. */
function managerDiagram(value: unknown, revision: number) {
  if (!value || typeof value !== "object" || !("branches" in value)) return parseProjectDiagramDocument(value);
  const { branches, ...input } = value;
  if (revision !== 0 || !("kind" in input) || input.kind !== "mindmap" || !("title" in input) ||
      "nodes" in input || "edges" in input || !Array.isArray(branches) || !branches.length) {
    throw new ProjectDiagramError("DIAGRAM_INVALID");
  }
  const nodes: { id: string; label: unknown }[] = [{ id: "topic", label: input.title }];
  const edges: { from: string; to: string }[] = [];
  for (const row of branches) {
    if (!Array.isArray(row) || !row.length) throw new ProjectDiagramError("DIAGRAM_NODES_INVALID");
    if (nodes.length + row.length > PROJECT_DIAGRAM_LIMITS.nodes) throw new ProjectDiagramError("DIAGRAM_NODE_LIMIT");
    const parent = "n" + nodes.length;
    for (const [index, label] of row.entries()) {
      const id = "n" + nodes.length;
      nodes.push({ id, label });
      edges.push({ from: index === 0 ? "topic" : parent, to: id });
    }
  }
  return parseProjectDiagramDocument({ ...input, nodes, edges });
}

/** ADR-315: where the human sees each kind of diagram. ADR-405: a mind map is the flow's first step; the others are Plan mode's tabs. */
const DIAGRAM_PLACES: Record<ProjectDiagramKind, string> = { flowchart: "in Plan mode, on the Flowchart tab", mindmap: "in the Mind map step",
  architecture: "in Plan mode, on the Architecture tab", sequence: "in Plan mode, on the Sequence tab" };

/**
 * How to fix a diagram refused for its connections, told to the Agent with the code. Worded for the diagram's
 * kind.
 */
function diagramRefusalInstruction(code: string, kind: unknown): string | undefined {
  const mindmap = kind === "mindmap";
  switch (code) {
    case "DIAGRAM_MINDMAP_NOT_A_TREE":
      return "A mind map is a tree: its first node is the topic, and every other node needs exactly one edge into it, "
        + "{\"from\": its parent's id, \"to\": its own id}, so each node leads back to the topic. No edge ends at the topic.";
    case "DIAGRAM_MINDMAP_TOO_DEEP":
      return "A mind map goes at most six levels below its topic. Hang the deeper ideas higher up, or draw them as a mind map of their own.";
    case "DIAGRAM_EDGES_INVALID":
    case "DIAGRAM_EDGE_INVALID":
      return "edges is a list of {\"from\", \"to\"} objects naming node ids; send [] when nothing connects.";
    case "DIAGRAM_EDGE_NODE_UNKNOWN":
      return "Each edge's from and to must be the id of a node in this diagram's nodes.";
    case "DIAGRAM_EDGE_SELF":
      return "An edge joins two different nodes; only a sequence's participant may message itself.";
    case "DIAGRAM_EDGE_DUPLICATE":
      return "Two nodes are joined at most once in each direction; only a sequence repeats a pair.";
    case "DIAGRAM_EDGE_LABEL_INVALID":
    case "DIAGRAM_EDGE_STYLE_INVALID":
    case "DIAGRAM_EDGE_TONE_INVALID":
      if (mindmap) return "A mind map's edges carry only from and to: no label, style or tone.";
      if (code === "DIAGRAM_EDGE_STYLE_INVALID") return "An edge's style is solid or dashed.";
      if (code === "DIAGRAM_EDGE_TONE_INVALID") return "An edge's tone is neutral, info, positive, warning or danger.";
      return kind === "sequence" ? "A message's label is 1 to 48 characters." : "An edge's label is 1 to 24 characters, such as Yes or No.";
    case "DIAGRAM_SHAPE_INVALID": {
      if (mindmap) return "A mind map's nodes have no shape; leave it out and connect them with edges.";
      if (!(PROJECT_DIAGRAM_KINDS as readonly unknown[]).includes(kind)) return undefined;
      const [fallback, ...others] = projectDiagramShapes(kind as ProjectDiagramKind);
      const whose = kind === "flowchart" ? "A flowchart's" : kind === "architecture" ? "An architecture diagram's" : "A sequence diagram's";
      return `${whose} shapes are ${fallback} (the default, so leave it out), ${others.join(", ")}. `
        + "Each draws its own outline, so pick the one that says what the node is.";
    }
    default:
      return undefined;
  }
}

const RETRY_PREFLIGHT_REJECTIONS = new Set([
  "TASK_RETRY_AUTHORITY_UNAVAILABLE", "TASK_RETRY_ATTEMPT_STILL_RUNNING",
  "PROJECT_BUDGET_REACHED", "PROJECT_BUDGET_UNAVAILABLE",
  "TASK_RECOVERY_AUTHORITY_CHANGED", "TASK_RECOVERY_WORKSPACE_UNAVAILABLE",
  "TASK_RECOVERY_LEASE_INVALID", "TASK_RECOVERY_OUTPUT_INVALID",
  "TASK_RECOVERY_GIT_UNAVAILABLE", "TASK_RECOVERY_PACKET_UNAVAILABLE",
  "PROJECT_OUTPUT_SEAL_INVALID", "PROJECT_OUTPUT_SEAL_CONFLICT",
  "PROJECT_OUTPUT_BINDING_CHANGED",
  "ACP_PROCESS_OWNERSHIP_UNAVAILABLE", "ACP_PROCESS_OWNER_STILL_RUNNING",
  // Quiescing the previous writer can refuse on its process custody. The Task is unchanged, so the
  // Agent gets the actual cause instead of an unknown outcome. ADR-388 reports MCP receipts instead of
  // refusing on them; their codes stay known here.
  "ACP_PROCESS_OWNERSHIP_INVALID", "ACP_PROCESS_STATE_UNAVAILABLE", "ACP_PROCESS_IDENTITY_UNAVAILABLE",
  "ACP_PROCESS_STOP_FAILED", "ACP_PROCESS_STOP_UNCONFIRMED", "ACP_PROCESS_SUPERVISION_UNAVAILABLE",
  "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "ACP_RUNTIME_MCP_RECEIPT_INVALID", "ACP_RUNTIME_MCP_RECEIPT_LIMIT",
  "ACP_RUNTIME_DESCRIPTOR_INVALID", "ACP_RUNTIME_RECOVERY_SCAN_LIMIT",
  "TASK_RETRY_RUNTIME_UNAVAILABLE", "MANAGED_LIFECYCLE_PROJECT_INACTIVE",
  "PROJECT_RUNTIME_PROVIDER_PROFILE_UNAVAILABLE", "PROJECT_RUNTIME_AGENT_UNAVAILABLE",
  "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE",
]);

/** A known preflight refusal leaves Task authority unchanged and can be returned as a definite conflict. */
export function isTaskRetryPreflightRejection(code: string): boolean {
  return executionHoldKind(code) !== undefined || dependencyOutputGuidance(code) !== undefined || RETRY_PREFLIGHT_REJECTIONS.has(code);
}

const SIGN_IN_GUIDANCE = "Keep the Task and its saved work. Ask the user to sign in to the affected provider under Settings → Agents, "
  + "then select Resume after sign-in on this same Task in Work. Never ask for passwords, codes, keys or tokens. "
  + "Do not retry, reset, reassign, take over or replace this Task. Continue independent work.";

/** Give actionable advice only while the original Task is provably unchanged. */
function retryPreflightFailure(code: string): Error {
  if (code === "TASK_TOKEN_BUDGET_REACHED" || code === "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED") {
    return managerToolFailure(code, 409, "Usage limit reached. If still pending, ask the user to decide in Work under Token usage for Task tokens or Recovery options for provider quota. Keep the saved work.");
  }
  const instruction = requiresProviderSignIn(code)
    ? SIGN_IN_GUIDANCE
    : code === "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE"
      ? "The provider is unavailable. The Task and saved work are unchanged. Retry the same Task with a new request ID when the provider is ready."
      : undefined;
  return managerToolFailure(code, 409, instruction ?? dependencyOutputGuidance(code));
}

const REPAIR_PREFLIGHT_REJECTIONS = new Set([
    "TASK_REPAIR_ATTEMPT_STILL_RUNNING", "TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS", "TASK_REPAIR_WORKSPACE_STILL_RUNNING",
    "TASK_REPAIR_AUTHORITY_UNAVAILABLE", "TASK_REPAIR_RUNTIME_BINDING_CHANGED", "TASK_REPAIR_IDEMPOTENCY_CONFLICT",
    "TASK_REPAIR_RECEIPT_INVALID", "TASK_REPAIR_OPERATION_INVALID",
    "PROJECT_GIT_ATTEMPT_MISSING", "PROJECT_GIT_ATTEMPT_CONFLICT", "PROJECT_GIT_ATTEMPT_WORKSPACE_MISMATCH",
    "PROJECT_GIT_WORKSPACE_WRITER_CHANGED", "PROJECT_GIT_WORKTREE_BINDING_CHANGED", "PROJECT_GIT_CANDIDATE_UNAVAILABLE",
    "PROJECT_GIT_SOURCE_CANDIDATE_MISMATCH", "PROJECT_GIT_DEPENDENCY_REPAIR_TARGET_INVALID", "PROJECT_GIT_DEPENDENCY_REPAIR_CONFLICT",
    "PROJECT_GIT_REPOSITORY_BINDING_CONFLICT", "PROJECT_GIT_CANDIDATE_NOT_SUBMITTED", "PROJECT_GIT_UPSTREAM_REF_CHANGED",
]);

/** Definite repair admission/custody refusals; an unconfirmed checkout application remains an unresolved operation. */
export function isTaskRepairPreflightRejection(code: string): boolean {
  return isTaskRetryPreflightRejection(code) || REPAIR_PREFLIGHT_REJECTIONS.has(code);
}

/** The original state remains authoritative for ownership. Only recovery counts and model history
 * omit generations stopped by sign-in or request size. The next generation takes the place of the interrupted one. */
export function taskRecoveryHistory(state: WorkItemState, interruptions?: ReadonlySet<number>) {
  const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
  const assignments = state.assignments.filter((assignment, index) => {
    if (interruptions?.has(assignment.generation)) return false;
    const next = state.assignments[index + 1];
    return !next || next.owner.kind !== assignment.owner.kind || next.owner.id !== assignment.owner.id ||
      !isSignInContinuation(next.responsibilityAssignmentId);
  });
  const task = { assignments, submissions: state.submissions };
  const submittedAt = state.submissions.at(-1)?.submittedAt;
  const sameOwner = (a: WorkItemState["assignments"][number]) => a.owner.kind === owner?.kind && a.owner.id === owner.id;
  // A budget grant still starts a new allowance if its first start needed sign-in.
  const grant = state.assignments.findLast(a => sameOwner(a) && isTaskTokenBudgetContinueAssignment(a.responsibilityAssignmentId));
  const own = assignments.filter(a => sameOwner(a) && (!grant || a.generation >= grant.generation));
  const retries = own.slice(1).filter(a => submittedAt === undefined || a.assignedAt > submittedAt).length;
  return { task, retries, takeovers: managerTaskTakeoversWithoutSubmission(task) };
}

/** The current owner's first start is free. A sign-in continuation preserves every genuine earlier retry. */
export function managerTaskRetriesWithoutSubmission(state: WorkItemState): number {
  return taskRecoveryHistory(state).retries;
}

/** Count the times the Task passed to another owner since its last submission, from existing assignment facts. */
export function managerTaskTakeoversWithoutSubmission(state: Pick<WorkItemState, "assignments" | "submissions">): number {
  const submittedAt = state.submissions.at(-1)?.submittedAt;
  let takeovers = 0;
  for (let index = 1; index < state.assignments.length; index++) {
    const { owner, assignedAt } = state.assignments[index]!;
    const previous = state.assignments[index - 1]!.owner;
    if ((owner.kind !== previous.kind || owner.id !== previous.id) && (submittedAt === undefined || assignedAt > submittedAt)) takeovers += 1;
  }
  return takeovers;
}

/** Routes validated Manager tool commands without allowing conversational claims to establish Task or repository state. */
export class ManagerMcpController {
  /** Retains the application operations used for reads, delegation, replies and recovery. */
  constructor(private readonly dependencies: ManagerMcpControllerDependencies) {}

  /** The limits in force, read on each command so a Settings change applies to the next one. */
  get #limits(): AdjustableLimitsPort {
    return this.dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
  }

  /** ADR-373: Tasks that have not started and wait on this one; an unavailable context names none. */
  async #waitingDependents(projectId: string, workItemId: string): Promise<readonly string[]> {
    const jira = await this.dependencies.taskList(projectId).catch(() => undefined);
    return (jira?.items ?? []).filter(item => item.level === "task" && item.state === "CLAIMED" &&
      item.dependencyWorkItemIds.includes(workItemId)).map(({ id }) => id).slice(0, 16);
  }

  /** ADR-373: the hard dependencies holding a Task that never started: those that ended without completing, and those still unfinished. */
  async #dependencyBlockers(project: RegisteredProject, state: WorkItemState, authority: WorkItemCommandAuthority):
    Promise<{ readonly ended: readonly string[]; readonly waiting: readonly string[] }> {
    const ended: string[] = [], waiting: string[] = [];
    for (const link of state.links) {
      if (link.kind !== "depends_on" || !link.hard) continue;
      const dependency = await this.dependencies.workItems.read(link.targetId, authority);
      if (dependency === undefined || dependencySatisfied(project.team, dependency, state)) continue;
      if (dependency.lifecycle === "CANCELLED" || dependency.lifecycle === "CLOSED") ended.push(dependency.id);
      else waiting.push(dependency.id);
    }
    return { ended, waiting };
  }

  /** ADR-374: the Agent's restarts of a Task's line, read back along its supersedes links (at most 16 Tasks). */
  async #agentRestarts(state: WorkItemState, authority: WorkItemCommandAuthority): Promise<number> {
    const line = new Map<string, WorkItemState>();
    for (let current: WorkItemState = state; line.size < 16;) {
      const targetId = current.links.find(link => link.kind === "supersedes" && link.sourceId === current.id)?.targetId;
      if (targetId === undefined || targetId === state.id || line.has(targetId)) break;
      const previous = await this.dependencies.workItems.read(targetId, authority).catch(() => undefined);
      if (previous === undefined) break;
      line.set(targetId, previous);
      current = previous;
    }
    return agentRestarts(state, workItemId => line.get(workItemId));
  }

  /**
   * ADR-374: the next recovery step for a Task; every recovery refusal and get_work name it, so the Agent always has one to take.
   * `byLoad` orders profiles of one model by their active Tasks.
   */
  async #recoveryStep(project: RegisteredProject, state: WorkItemState, authority: WorkItemCommandAuthority, byLoad = true,
    restarts?: number): Promise<TaskRecoveryStep> {
    const jira = byLoad ? await (this.dependencies.workList?.(project.id) ?? this.dependencies.taskList(project.id)).catch(() => undefined) : undefined;
    return taskRecoveryStep({ team: project.team, ...taskRecoveryHistory(state, this.dependencies.unchargedGenerations?.(state)),
      restarts: restarts ?? await this.#agentRestarts(state, authority),
      limits: taskRecoveryLimits(this.#limits), activeTasks: jira === undefined ? undefined : activeTasksByProfile(jira.items) });
  }

  /** A reset time is useful context, never authorization to spend more tokens on an exhausted Task. */
  #executionDecision(project: RegisteredProject, state: WorkItemState) {
    const limit = this.dependencies.usageLimit?.(project, state);
    if (!limit && this.dependencies.repeatedRequestTooLarge?.(state)) return { status: "awaitingHuman", workItemId: state.id,
      reasonCode: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE", attention: "The request exceeded the size limit again after a fresh start. "
        + "Keep the saved work and ask the user to reduce large inputs before retrying. Do not retry, reassign, restart or replace this Task. Continue independent work." } as const;
    if (!limit) return undefined;
    if (limit.signInRequired) return { status: "awaitingHuman", workItemId: state.id, signInRequired: true,
      reasonCode: "PROJECT_RUNTIME_NOT_AUTHENTICATED", attention: SIGN_IN_GUIDANCE } as const;
    const reason = limit.usageLimit === "task" ? "The Task reached its token budget." : "The subagent reached its provider's usage limit.";
    const control = limit.usageLimit === "task" ? "Token usage" : "Recovery options";
    const reset = limit.providerResetAt ? ` The provider reported a reset at ${limit.providerResetAt}.` : "";
    return { status: "awaitingHuman", workItemId: state.id, usageLimit: limit.usageLimit,
      ...(limit.providerResetAt ? { providerResetAt: limit.providerResetAt } : {}),
      reasonCode: limit.usageLimit === "task" ? "TASK_TOKEN_BUDGET_REACHED" : "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED",
      attention: reason + reset + ` If the decision is still pending, tell the user the saved work is retained and ask them to choose in Work under ${control}. `
        + "Do not retry, reassign, repair, restart or replace this Task. Continue independent work." } as const;
  }

  /** A sign-in or usage decision takes priority over scheduled waits on the same provider account. */
  #recoveryHold(project: RegisteredProject, state: WorkItemState) {
    const decision = this.#executionDecision(project, state);
    if (decision) return decision;
    const providerResetAt = this.dependencies.providerResetAt?.(project, state);
    if (providerResetAt === undefined) return undefined;
    return { status: "waiting", reasonCode: "TASK_PROVIDER_LIMIT_WAIT", providerResetAt, workItemId: state.id,
      attention: `The provider's usage limit resets at ${providerResetAt}. Orchestra will automatically resume this Task with its saved work and current owner. `
        + "Do not retry, reassign, repair or restart it. Other providers can continue independent work." } as const;
  }

  /** ADR-374: a recovery step that went ahead with a warning is logged without content; logging never changes the outcome. */
  #recoveryWarning(project: RegisteredProject, workItemId: string, step: TaskRecoveryWarning["step"], correlationId: string): void {
    try { this.dependencies.recoveryWarning?.({ code: "TASK_RECOVERY_REPEATS_MODEL", step, projectId: project.id, workItemId, correlationId }); }
    catch { /* Operational evidence is best effort. */ }
  }

  /** ADR-374: recovery aimed at a tombstone goes to its copy. Refuses naming the successor; a Task without one is left to the caller. */
  async #refuseTombstone(project: RegisteredProject, state: WorkItemState, tenantId: string): Promise<void> {
    if (state.lifecycle !== "CLOSED" && state.lifecycle !== "CANCELLED") return;
    const successor = (await this.dependencies.jira.replacementFor({ tenantId, projectId: project.id, workItemId: state.id }))?.workItemIds[0];
    if (successor !== undefined) {
      throw managerToolFailure("MANAGER_TOOL_TASK_REPLACED", 409, `This Task is a tombstone: ${successor} replaces it with the same saved work and `
        + `fresh limits. Recover ${successor} instead; get_work names its next step. Nothing was changed.`);
    }
  }

  /** Reads optional private execution evidence without letting an observation failure invalidate an already committed command. */
  async #execution(state: WorkItemState): Promise<JsonObject | undefined> {
    try { return await this.dependencies.execution?.(state); }
    catch { return { status: "unavailable", reasonCode: "TASK_EXECUTION_OBSERVATION_UNAVAILABLE" }; }
  }

  /** The composed plan commands; plan tools fail closed without them. */
  #plans(): NonNullable<ManagerMcpControllerDependencies["plans"]> {
    if (this.dependencies.plans === undefined) throw managerToolFailure("MANAGER_TOOL_PLAN_UNAVAILABLE", 503);
    return this.dependencies.plans;
  }

  /** Records one content-free plan trace for the Agent's turn; a trace never changes a command's outcome. */
  #planTrace(authority: ManagerGitUpstreamAuthority, projectId: string, code: ManagerPlanTrace["code"], stage: string,
    extra: Pick<ManagerPlanTrace, "reasonCode" | "counters">): void {
    const [severity, outcome] = code === "PROJECT_PLAN_AGENT_COMMAND_COMMITTED" ? ["info", "succeeded"] as const
      : code === "PROJECT_PLAN_AGENT_COMMAND_FAILED" ? ["error", "failed"] as const : ["warning", "refused"] as const;
    try {
      this.dependencies.planTrace?.({ code, severity, outcome, projectId, stage, correlationId: authority.correlationId, attemptId: authority.attemptId, ...extra });
    } catch { /* Operational evidence is best effort. */ }
  }

  /** ADR-311: plan_edit, plan_propose and submit_stage under the Agent's own identity; approving stays the human's. */
  async #planCommand(authority: ManagerGitUpstreamAuthority, project: RegisteredProject, command: "plan_edit" | "plan_propose" | "submit_stage",
    args: Record<string, unknown>, sourceId: string) {
    const plans = this.#plans();
    const planAuthority: ProjectPlanAuthority = { tenantId: authority.tenantId, projectId: project.id,
      actor: { kind: "agent", id: authority.actorId, agentAttemptId: authority.attemptId },
      correlationId: authority.correlationId, classification: authority.classification };
    await authority.validate();
    // Counts only: how many operations the Agent sent and against which version.
    const counters = { ops: Array.isArray(args.ops) ? args.ops.length : 0,
      expectedVersion: Number.isSafeInteger(args.expectedVersion) ? args.expectedVersion as number : -1 };
    try {
      const result = await this.#planTool(plans, planAuthority, project, command, args, sourceId, authority.sourceMessageId);
      this.#planTrace(authority, project.id, "PROJECT_PLAN_AGENT_COMMAND_COMMITTED", `projectPlan:${command}:${result.action}`,
        { counters: { ...counters, planVersion: result.plan.version } });
      return result;
    } catch (error) {
      // A typed rejection is the Agent's to correct; anything else is a failure the journal leaves for recovery.
      const statusCode = (error as { readonly statusCode?: unknown }).statusCode;
      const refused = typeof statusCode === "number" && statusCode < 500 && typeof (error as { readonly orchestraReasonCode?: unknown }).orchestraReasonCode === "string";
      this.#planTrace(authority, project.id, refused ? "PROJECT_PLAN_AGENT_COMMAND_REFUSED" : "PROJECT_PLAN_AGENT_COMMAND_FAILED", `projectPlan:${command}`,
        { reasonCode: projectPlanFailureCode(error), counters });
      throw error;
    }
  }

  /**
   * A plan read shows gate=human even for default checkpoints. Require a deliberate
   * reason before a Manager can turn one into a manual stop in One shot. Never
   * silently drop a possible approval requirement or infer permission from prose.
   * The tool journal keeps the declaration. The plan accepts only its existing fields.
   */
  async #planOperations(readMode: () => Promise<"oneShot" | "guided" | undefined>, input: unknown): Promise<unknown> {
    if (!Array.isArray(input)) return input;
    let missingBasis = false;
    const ops = input.map(value => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const op = managerToolObject(value);
      const humanGate = (op.op === "addStage" || op.op === "setGate") && op.gate === "human";
      if (!Object.hasOwn(op, "approvalBasis")) {
        if (humanGate) missingBasis = true;
        return op;
      }
      const { approvalBasis, ...change } = op;
      if (!humanGate || (approvalBasis !== "userRequestedStop" && approvalBasis !== "requiredAuthorization")) {
        throw managerToolFailure("PLAN_APPROVAL_BASIS_INVALID", 400,
          "Use approvalBasis only with a human gate on addStage or setGate. Use userRequestedStop for an explicit stop or requiredAuthorization for a mandatory decision.");
      }
      return change;
    });
    if (missingBasis && await readMode() === "oneShot") {
      throw managerToolFailure("PLAN_APPROVAL_BASIS_REQUIRED", 400,
        "No changes saved. For a private preview or feedback, omit gate on addStage and remove optional setGate operations. "
        + "Continue in One shot without asking the user. Keep a human gate only with approvalBasis userRequestedStop for an explicit instruction to wait "
        + "or requiredAuthorization for a mandatory decision. Never switch to agent to skip approval. Send the corrected batch with a new requestId.");
    }
    return ops;
  }

  /** The Agent's plan tool itself; typed plan rejections become tool failures with their HTTP meaning. */
  async #planTool(plans: NonNullable<ManagerMcpControllerDependencies["plans"]>, planAuthority: ProjectPlanAuthority, project: RegisteredProject,
    command: "plan_edit" | "plan_propose" | "submit_stage", args: Record<string, unknown>, sourceId: string, sourceMessageId: string) {
    try {
      // Share the gate check's read when present. Only a new plan needs the opening
      // receipt. Never let a failed mode check on a proposed human gate fall through.
      let modeRead: ReturnType<ManagerMcpControllerDependencies["readPhaseMode"]> | undefined;
      const readMode = () => modeRead ??= this.dependencies.readPhaseMode(project.id);
      const ops = command === "submit_stage" ? undefined : await this.#planOperations(readMode, args.ops);
      const opening = command === "plan_edit" && args.expectedVersion === 0;
      const handoff = command === "submit_stage" && args.handoffStageId !== undefined;
      const [{ items }, mode] = await Promise.all([
        this.dependencies.taskList(project.id),
        opening || handoff ? readMode().catch(() => undefined) : undefined,
      ]);
      if (handoff && (mode !== "oneShot" || args.stageId !== PLANNING_STAGE_ID ||
          typeof args.handoffStageId !== "string" || args.handoffStageId === PLANNING_STAGE_ID)) {
        throw managerToolFailure("MANAGER_TOOL_STAGE_NOT_ACTIVE", 409);
      }
      if (command === "plan_edit") {
        if (args.openDesign !== undefined && (args.openDesign !== true || !opening || mode !== "oneShot" ||
            !Array.isArray(args.ops) || args.ops.length !== 1 || args.ops[0]?.op !== "setGoal")) {
          throw managerToolFailure("MANAGER_TOOL_STAGE_NOT_ACTIVE", 409);
        }
        const result = await plans.edit(planAuthority, { expectedVersion: args.expectedVersion, ops, idempotencyKey: sourceId });
        const planning = mode && result.state.stages.find(stage => stage.id === PLANNING_STAGE_ID &&
          projectPlanStageStatus(result.state, stage.id) === "active");
        return { status: "recorded", action: result.action, plan: planSummary(result.state, items, mode),
          ...(args.openDesign === true && planning && !planning.explicitReview ? { designOpening: true } : {}),
          ...(planning ? { planning: { stageId: planning.id, gate: planning.gate, explicitReview: !!planning.explicitReview,
            doneWhen: visibleCriteria(planning, mode) } } : {}),
          ...(result.state.acceptedAt === undefined ? { attention: "Phase 0 is active. Follow the current journey mode and submit_stage(phase-0) when the plan is ready." } : {}) };
      }
      if (command === "plan_propose") {
        const result = await plans.propose(planAuthority, { expectedVersion: args.expectedVersion, summary: args.summary, ops, idempotencyKey: sourceId });
        return { status: "recorded", action: result.action, plan: planSummary(result.state, items),
          attention: "The human accepts or declines this change; their decision wakes you. Tell them what you propose and why." };
      }
      // ADR-311 step 2: a phase with open Tasks cannot be submitted; counted from committed Tasks.
      const openWork = typeof args.stageId === "string" ? projectPlanOpenWork(items, args.stageId) : 0;
      const result = await plans.submitStage(planAuthority, { expectedVersion: args.expectedVersion, stageId: args.stageId, summary: args.summary,
        criteria: args.criteria, artifacts: args.artifacts ?? [], openWork, items, idempotencyKey: sourceId });
      const submitted = String(args.stageId);
      if (result.action === "stageSubmitted") {
        const current = await this.dependencies.afterStageSubmission?.(project, result.state, submitted, sourceMessageId);
        if (current === "continuing" || current === "pending") {
          // Only a confirmed automatic review can suppress a human decision. A read failure leaves the policy unknown.
          return { status: "recorded", action: result.action, plan: planSummary(result.state, items, current === "continuing" ? "oneShot" : undefined),
            attention: "The submission is saved. Orchestra is processing the review. Do not ask for routine approval or resubmit." };
        }
        if (current !== undefined) {
          const completed = current.stages.find(stage => stage.id === submitted)?.completion;
          const plan = planSummary(current, items);
          // Bind the first assignment only to this automatic transition, never a later human decision.
          const advanced = handoff && completed?.byDefault === true && current.version === result.state.version + 1 &&
            plan.accepted && plan.activeStageIds.includes(String(args.handoffStageId)) && plan.waitingOnYou.length === 0;
          // A single owner may reuse the whole phase only when it has no separate planned tasks.
          const target = advanced && current.stages.find(stage => stage.id === args.handoffStageId);
          return { status: "recorded", action: completed ? "stageApproved" : result.action, plan,
            ...(advanced ? { oneShotHandoff: true } : {}),
            ...(target && !target.tasks.length && target.doneWhen.length ? { handoffCriteria: target.doneWhen } : {}),
            attention: completed ? `${projectPlanPhaseLabel(current, submitted)} is complete. Follow the updated plan and the latest feedback. No further approval is needed for this phase.`
              : "The review has changed. Follow the latest plan and feedback without resubmitting this result." };
        }
      }
      return { status: "recorded", action: result.action, plan: planSummary(result.state, items),
        attention: result.action === "stageCompleted"
          ? `${projectPlanPhaseLabel(result.state, submitted)} is complete under its agent gate${((active) => active.length === 0 ? "; every phase is done."
            : `; ${active.map(id => projectPlanPhaseLabel(result.state, id)).join(", ")} ${active.length === 1 ? "is" : "are"} active.`)(projectPlanActiveStageIds(result.state))}`
          : `${projectPlanPhaseLabel(result.state, submitted)} waits for the human's approval. Tell them what to review; their decision wakes you. Do not file more work for it meanwhile${keepWorking(result.state, submitted)}.${browserChecksLine(items, submitted)}` };
    } catch (error) {
      if (!(error instanceof ProjectPlanError)) throw error;
      if (error.code === "PLAN_STAGE_EVIDENCE_REQUIRED") throw managerToolFailure(error.code, 409, error.message);
      const code = command === "submit_stage" ? STAGE_TOOL_CODES[error.code] ?? error.code : error.code;
      const status = PLAN_NOT_FOUND.has(error.code) ? 404 : error.code === "PLAN_HUMAN_DECISION_REQUIRED" ? 403 : PLAN_CONFLICTS.has(error.code) ? 409 : 400;
      throw managerToolFailure(code, status, error.correction);
    }
  }

  /** ADR-315: the Agent lists, reads, draws and removes diagrams under its own identity; typed rejections keep their codes. */
  async #diagramCommand(authority: ManagerGitUpstreamAuthority, project: RegisteredProject,
    command: "diagram_list" | "diagram_read" | "diagram_write" | "diagram_remove", args: Record<string, unknown>, sourceId: string) {
    const diagrams = this.dependencies.diagrams;
    if (diagrams === undefined) throw managerToolFailure("MANAGER_TOOL_DIAGRAMS_UNAVAILABLE", 503);
    try {
      if (command === "diagram_list") {
        const listed = (await diagrams.list(authority.tenantId, project.id)).filter(hasProjectDiagramDocument);
        // ADR-393: project coordination draws diagrams; the human session reads them and forwards the human's requests.
        if (authority.sessionKind === "human") {
          return { diagrams: listed.map(projectDiagramSummary), guidance: listed.length === 0
            ? "No diagrams yet. Project coordination draws them; when the human asks for one, forward it with forward_to_project."
            : "Read one with diagram_read(name) and cite it as Diagrams/<name>. Project coordination draws and changes them." };
        }
        return { diagrams: listed.map(projectDiagramSummary), guidance: listed.length === 0
          ? "No diagrams yet. Draw one with diagram_write when a picture helps the human: to design a concept together, or to explain code."
          : "Read one with diagram_read(name) before changing it, and cite it as Diagrams/<name>." };
      }
      const name = parseProjectDiagramName(args.name);
      if (command === "diagram_read") {
        const revision = args.revision;
        if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw new ProjectDiagramError("DIAGRAM_REVISION_INVALID");
        const state = await diagrams.read(authority.tenantId, project.id, name, revision as number | undefined);
        if (!hasProjectDiagramDocument(state)) throw new ProjectDiagramError("DIAGRAM_NOT_FOUND");
        const diagram = projectDiagramView(state);
        return { diagram, outline: projectDiagramOutline(diagram), cite: `Diagrams/${name}` };
      }
      const expectedRevision = args.expectedRevision;
      if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) throw new ProjectDiagramError("DIAGRAM_REVISION_INVALID");
      const diagramAuthority = { tenantId: authority.tenantId, projectId: project.id,
        actor: { kind: "agent" as const, id: authority.actorId, agentAttemptId: authority.attemptId },
        correlationId: authority.correlationId, classification: authority.classification };
      await authority.validate();
      if (command === "diagram_remove") {
        const result = await diagrams.remove({ name, expectedRevision: expectedRevision as number, idempotencyKey: sourceId }, diagramAuthority);
        return { status: "recorded", removed: `Diagrams/${name}`, revision: result.state.version };
      }
      const document = managerDiagram(args.diagram, expectedRevision as number);
      const result = await diagrams.save({ name, expectedRevision: expectedRevision as number, document, idempotencyKey: sourceId }, diagramAuthority);
      return { status: "recorded", diagram: projectDiagramSummary({ ...result.state, document }), cite: `Diagrams/${name}`,
        attention: `Tell the human that Diagrams/${name} is ${DIAGRAM_PLACES[document.kind]}. ` +
          `To change it, read it and write it again with expectedRevision ${result.state.version}.` };
    } catch (error) {
      if (!(error instanceof ProjectDiagramError)) throw error;
      throw managerToolFailure(error.code, error.code === "DIAGRAM_NOT_FOUND" ? 404 : DIAGRAM_CONFLICTS.has(error.code) ? 409 : 400,
        diagramRefusalInstruction(error.code, (args.diagram as { readonly kind?: unknown } | null | undefined)?.kind));
    }
  }

  /**
   * ADR-360: the Agent lists, reads, designs and removes designs under its own identity; a refused document says where and what it takes.
   * ADR-389: it also writes one screen against the revision it read, and a save names links to screens not designed yet. ADR-487: it
   * edits a screen and the stylesheet with exact text replacements, and (ADR-488) fills picture slots.
   */
  async #designCommand(authority: ManagerGitUpstreamAuthority, project: RegisteredProject,
    command: "design_list" | "design_read" | "design_write" | "design_screen_write" | "design_screen_edit" | "design_remove" | "design_themes"
      | "design_theme_write" | "design_templates" | "design_from_template",
    args: Record<string, unknown>, sourceId: string) {
    const designs = this.dependencies.designs;
    if (designs === undefined) throw managerToolFailure("MANAGER_TOOL_DESIGNS_UNAVAILABLE", 503);
    try {
      // ADR-484: the catalog, filtered as asked; Orchestra lists themes and never picks one.
      if (command === "design_themes") {
        const { mode, mood, fits, color } = args;
        return managerDesignThemes(parseProjectDesignThemeFilter({ mode, mood, fits, color }));
      }
      // ADR-485: the templates, for the kind of project asked for; Orchestra lists templates and never picks one.
      if (command === "design_templates") return managerDesignTemplates(parseProjectDesignThemeFilter({ fits: args.fits }).fits, authority.sessionKind);
      if (command === "design_list") {
        const listed = (await designs.list(authority.tenantId, project.id)).filter(hasProjectDesignDocument);
        // ADR-393: project coordination and its subagents design; the human session reads designs and forwards the human's requests.
        if (authority.sessionKind === "human") {
          return { designs: listed.map(projectDesignSummary), guidance: listed.length === 0
            ? "No designs yet. Project coordination designs screens; when the human asks for some, forward it with forward_to_project."
            : "Read one with design_read(name) and cite it as Designs/<name>. Project coordination and the human change them." };
        }
        return { designs: listed.map(projectDesignSummary), guidance: listed.length === 0
          ? "No designs yet. Design screens with design_write when the human wants to see what people will use, before it is built."
          : "Read one with design_read(name) before changing it: the human may have edited it in Design mode. Cite it as Designs/<name>." };
      }
      const name = parseProjectDesignName(args.name);
      if (command === "design_read") {
        const revision = args.revision;
        if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
        const state = await designs.read(authority.tenantId, project.id, name, revision as number | undefined);
        if (!hasProjectDesignDocument(state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
        const view = projectDesignView(state);
        // ADR-476: the design's look as one standard token file, with the configuration that builds the project's styles from it.
        if (args.tokens === true) return projectDesignTokensRead(view);
        // ADR-404: an HTML design reads one screen's markup with the stylesheet when a screen is named.
        const read = projectDesignReadView(view, typeof args.screen === "string" ? args.screen : undefined);
        // ADR-494: the design's current warnings, so a review at a request's join reads words that will not read and links to screens
        // not designed yet without a screenshot of every screen.
        const warnings = projectDesignWarnings(state.document);
        return { design: read.design, outline: projectDesignOutline(view), cite: `Designs/${name}`, ...(warnings.length === 0 ? {} : { warnings }),
          ...(read.note === undefined ? {} : { note: read.note }) };
      }
      // ADR-485: a design started from a template is a new one. editScreen checks its own revision and exact text.
      const revisionArgument = command === "design_screen_write" ? args.baseRevision
        : command === "design_from_template" || command === "design_screen_edit" ? 0 : args.expectedRevision;
      if (!Number.isSafeInteger(revisionArgument) || (revisionArgument as number) < (command === "design_screen_write" ? 1 : 0)) {
        throw new ProjectDesignError("DESIGN_REVISION_INVALID");
      }
      const designAuthority = { tenantId: authority.tenantId, projectId: project.id,
        actor: { kind: "agent" as const, id: authority.actorId, agentAttemptId: authority.attemptId },
        correlationId: authority.correlationId, classification: authority.classification };
      await authority.validate();
      if (command === "design_remove") {
        const result = await designs.remove({ name, expectedRevision: revisionArgument as number, idempotencyKey: sourceId }, designAuthority);
        return { status: "recorded", removed: `Designs/${name}`, revision: result.state.version };
      }
      // ADR-485: a new design copied from a template on its theme or the one named; the Agent then makes every screen the product's own.
      if (command === "design_from_template") {
        const document = projectDesignTemplateDocument(args.template, { ...(args.theme === undefined ? {} : { theme: args.theme }),
          ...(args.title === undefined ? {} : { title: args.title }), ...(args.summary === undefined ? {} : { summary: args.summary }) });
        const template = projectDesignTemplate(args.template as string)!;
        const result = await designs.save({ name, expectedRevision: 0, document, idempotencyKey: sourceId }, designAuthority).catch((error: unknown) => {
          if (error instanceof ProjectDesignError && error.code === "DESIGN_REVISION_CONFLICT") {
            throw managerToolFailure("DESIGN_REVISION_CONFLICT", 409, `Designs/${name} already exists. Start the template under another name, or read `
              + "that design with design_read and change it with design_write.");
          }
          throw error;
        });
        if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
        // ADR-488: the picture slots to fill, by screen, and how; whether and when to fill them stays the Agent's decision.
        const pictures = projectDesignOpenSlots(result.state.document);
        const slotCount = pictures.reduce((sum, { slots }) => sum + slots.length, 0);
        const warnings = projectDesignWarnings(result.state.document);
        return { status: "recorded", design: projectDesignSummary(result.state), cite: `Designs/${name}`, template: template.id,
          ...(warnings.length === 0 ? {} : { warnings }),
          ...(result.state.document.theme === undefined ? {} : { theme: result.state.document.theme }),
          screens: result.state.document.screens.map(({ id, title }) => ({ id, title })), ...(slotCount === 0 ? {} : { pictures }),
          attention: `Designs/${name} holds the ${template.name} template's screens with its placeholder words. Make it the product's own before you show `
            + "it: each screen's words, data, pictures and links, changed with design_screen_edit or written with design_screen_write, or by design "
            + "Tasks that cite its screens, adding and dropping screens as the product needs. Then tell the human it is in Design mode."
            + (slotCount === 0 ? "" : ` Its ${slotCount} picture slot${slotCount === 1 ? "" : "s"} (pictures) hold placeholders or drawings: for real pictures, file one design `
              + `Task with artifactPolicy projectOutput citing Designs/${name}, whose subagent makes each with generate_image at the slot's ratio, `
              + "fills the slot with design_screen_edit pictures as deliverable:<its Task id>/<path>, and delivers the files.")
            // ADR-486: an adapted template's licence asks that its notice travel with every copy.
            + (template.source === undefined ? "" : ` It is adapted from ${template.source.name} under the ${template.source.licence} licence: keep the `
              + "--template-notice rule at the top of its css.") };
      }
      // ADR-484: a theme applied to the design, its suggested themes recorded, or both, without sending the screens.
      if (command === "design_theme_write") {
        const result = await designs.writeTheme({ name, expectedRevision: revisionArgument as number,
          ...(args.theme === undefined ? {} : { theme: args.theme as string }),
          ...(args.suggestions === undefined ? {} : { suggestions: args.suggestions as { readonly theme: string; readonly reason: string }[] }),
          idempotencyKey: sourceId }, designAuthority);
        if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
        const { theme, themeSuggestions } = result.state.document;
        // ADR-490: a new look can leave a design's own colours unreadable on it.
        const warnings = projectDesignWarnings(result.state.document);
        return { status: "recorded", design: projectDesignSummary(result.state), cite: `Designs/${name}`,
          ...(theme === undefined ? {} : { theme }), suggestions: (themeSuggestions ?? []).map(({ theme: id }) => id),
          ...(warnings.length === 0 ? {} : { warnings }),
          attention: `The human sees the suggested themes in Design mode's Themes, where they can apply any theme or adjust the look. ` +
            `To change it again, use expectedRevision ${result.state.version}.` };
      }
      // ADR-487: exact replacements in a screen and the stylesheet, and (ADR-488) pictures for its slots, on the latest revision.
      if (command === "design_screen_edit") {
        const result = await designs.editScreen({ name, ...(args.screen === undefined ? {} : { screen: args.screen }),
          ...(args.expectedRevision === undefined ? {} : { expectedRevision: args.expectedRevision }),
          ...(args.screens === undefined ? {} : { screens: args.screens }), ...(args.tokens === undefined ? {} : { tokens: args.tokens }),
          ...(args.edits === undefined ? {} : { edits: args.edits }), ...(args.cssEdits === undefined ? {} : { cssEdits: args.cssEdits }),
          ...(args.pictures === undefined ? {} : { pictures: args.pictures }), idempotencyKey: sourceId }, designAuthority);
        if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
        return projectDesignEditReply(name, result.state, result.edit);
      }
      const result = command === "design_screen_write"
        ? await designs.saveScreen({ name, baseRevision: revisionArgument as number, ...(args.screen === undefined ? {} : { screen: args.screen }),
          ...(args.css === undefined ? {} : { css: args.css }), idempotencyKey: sourceId }, designAuthority)
        : await designs.save({ name, expectedRevision: revisionArgument as number, document: parseManagerDesign(args.design, args.sharedHtml, args.htmlParts), idempotencyKey: sourceId }, designAuthority);
      if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
      // ADR-389/ADR-490: links to screens not designed yet and words that will not read, reported and kept.
      const warnings = projectDesignWarnings(result.state.document);
      return { status: "recorded", design: projectDesignSummary(result.state), cite: `Designs/${name}`, ...(warnings.length === 0 ? {} : { warnings }),
        attention: `Tell the human that Designs/${name} is in Design mode, where they can edit its screens. ` +
          `For token fixes or edits across screens, use design_screen_edit with expectedRevision ${result.state.version}, or write one screen with design_screen_write.` };
    } catch (error) {
      if (error instanceof ProjectDesignThemeFilterError) throw managerToolFailure(error.message, 400, error.detail);
      if (!(error instanceof ProjectDesignError)) throw error;
      const refusal = projectDesignRefusal(error.code, error.detail);
      throw managerToolFailure(error.code, refusal.statusCode, refusal.instruction);
    }
  }

  /**
   * ADR-420: each file a Task's words cite as Artifacts/input:<id> is one the human gave this project, so its subagent receives
   * it when the Task starts. Only a fresh delegation is checked; a replayed one keeps its recorded decision.
   */
  async #assertCitedInputs(projectId: string, features: readonly { readonly clientRef: string; readonly description: string;
    readonly acceptanceCriteria: readonly string[]; readonly evidenceRequirements: readonly string[] }[]): Promise<void> {
    const cited = features.flatMap(({ clientRef, description, acceptanceCriteria, evidenceRequirements }) =>
      projectInputCitations([description, ...acceptanceCriteria, ...evidenceRequirements]).map((id) => ({ clientRef, id })));
    if (cited.length === 0 || this.dependencies.projectInputIds === undefined) return;
    const given = await this.dependencies.projectInputIds(projectId);
    const unknown = cited.find(({ id }) => !given.has(id));
    if (unknown === undefined) return;
    throw Object.assign(managerToolFailure("MANAGER_TOOL_INPUT_NOT_FOUND", 404,
      `Artifacts/input:${unknown.id.slice("attachment:".length)}: ${INPUT_NOT_FOUND_GUIDANCE}`), { taskRef: unknown.clientRef });
  }

  /**
   * ADR-311/359: work filed under a phase goes to an active phase outside its review and within
   * its round limit, and each planned task is one of its team or Agent tasks. Only a fresh
   * delegation is checked; a replayed one returns its committed result. Returns whether the
   * work continues the phase's current round because its Tasks still run (ADR-326).
   */
  async #assertPlanTarget(authority: ManagerGitUpstreamAuthority, projectId: string, items: readonly ProjectJiraWorkListItem[],
    decision: { readonly stageId?: string; readonly fixOf?: string; readonly features: readonly { readonly planTaskId?: string }[] },
    openingPlanVersion?: unknown, designPlanVersion?: unknown): Promise<boolean> {
    const plan = await this.#plans().read(authority.tenantId, projectId);
    /** Refuses the delegation and records which phase rule refused it. */
    const refuse = (code: string, statusCode: number, rounds?: number): never => {
      this.#planTrace(authority, projectId, "PROJECT_PLAN_STAGE_WORK_REFUSED", "projectPlan:delegate_work", { reasonCode: code,
        counters: { tasks: decision.features.length, planVersion: plan?.version ?? 0, ...(rounds === undefined ? {} : { rounds }) } });
      throw managerToolFailure(code, statusCode);
    };
    if (plan === undefined) return refuse("MANAGER_TOOL_STAGE_NOT_FOUND", 404);
    // A goal receipt cannot authorize a new start after a competing edit or mode change.
    if (designPlanVersion !== undefined && (designPlanVersion !== 1 || plan.version !== designPlanVersion ||
        plan.acceptedAt !== undefined || decision.stageId !== PLANNING_STAGE_ID ||
        plan.stages.find(stage => stage.id === PLANNING_STAGE_ID)?.explicitReview ||
        projectPlanWaitingOnYou(plan, items).length || await this.dependencies.readPhaseMode(projectId) !== "oneShot")) {
      return refuse("MANAGER_TOOL_STAGE_NOT_ACTIVE", 409);
    }
    // The two commands may straddle a plan edit, a mode change or a new human hold.
    if (openingPlanVersion !== undefined && (plan.version !== openingPlanVersion ||
        !plan.stages.find(stage => stage.id === PLANNING_STAGE_ID)?.completion?.byDefault ||
        projectPlanWaitingOnYou(plan, items).length || await this.dependencies.readPhaseMode(projectId) !== "oneShot")) {
      return refuse("MANAGER_TOOL_STAGE_NOT_ACTIVE", 409);
    }
    const rounds = projectPlanRounds(plan, items, decision.stageId!);
    // ADR-326: while the round's Tasks still run, more work joins that round instead of starting another.
    // ADR-385: a fix continues the round of the request it fixes, so it never counts toward the round limit.
    const continuesRound = decision.fixOf !== undefined || projectPlanRoundOpen(plan, items, decision.stageId!);
    try {
      assertProjectPlanStageAcceptsWork(plan, decision.stageId!, rounds, continuesRound);
    } catch (error) {
      if (!(error instanceof ProjectPlanError)) throw error;
      const code = STAGE_WORK_CODES[error.code] ?? error.code;
      // Rounds are counted only for a phase the plan has.
      const missing = code === "MANAGER_TOOL_STAGE_NOT_FOUND";
      return refuse(code, missing ? 404 : 409, missing ? undefined : rounds);
    }
    const stage = plan.stages.find(({ id }) => id === decision.stageId)!;
    // The opening shortcut promises independent work. Omitting request-level dependencies
    // must not start a Task before its prerequisites in the accepted plan.
    const ready = openingPlanVersion !== undefined && stage.tasks.some(task => task.after.length)
      ? projectPlanTasksDone(stage, items) : undefined;
    for (const { planTaskId } of decision.features) {
      if (planTaskId === undefined) {
        if (ready) return refuse("MANAGER_TOOL_PLAN_TASK_INVALID", 409, rounds);
        continue;
      }
      const task = stage.tasks.find(({ id }) => id === planTaskId);
      if (task === undefined || task.owner === "you") return refuse("MANAGER_TOOL_PLAN_TASK_INVALID", 400, rounds);
      if (ready && task.after.some(id => !ready.has(id) || decision.features.some(feature => feature.planTaskId === id))) {
        return refuse("MANAGER_TOOL_PLAN_TASK_INVALID", 409, rounds);
      }
    }
    return continuesRound;
  }

  /** Revalidates current Manager authority, then executes the requested read or version-fenced command and returns its typed result. */
  async execute(authority: ManagerGitUpstreamAuthority, turn: ManagerContextBridgeTurn, command: ManagerMcpCommand,
    args: Record<string, unknown>, sourceId: string, options: { readonly afterTurn?: boolean } = {}): Promise<JsonObject> {
    const project = await this.dependencies.project(authority.projectId);
    if (project.team.manager?.id !== authority.actorId) throw managerToolFailure("MANAGER_TOOL_AUTHORITY_STALE", 403);
    await authority.validate();
    const workAuthority = this.dependencies.authority(project, sourceId);
    if (command === "review_assets") {
      if (!this.dependencies.reviewedAssets) throw managerToolFailure("MANAGER_TOOL_ASSETS_UNAVAILABLE", 503);
      const snapshot = await this.dependencies.reviewedAssets(project.id);
      return managerToolJson(managerContextDocument(reviewedAssetDetails(snapshot, args),
        `${project.id}:review-assets:${snapshot.version}`, this.dependencies.digest, args.cursor, this.#limits));
    }
    if (command === "get_project_context") {
      const context = await this.dependencies.overviewContext(project.id, authority.sessionKind);
      return managerToolJson(managerContextOverview(context, { projectId: project.id, name: project.name,
        revision: project.revision, manager: project.team.manager, consultants: project.team.consultants }, "", this.#limits));
    }
    if (command === "list_work") {
      const jira = await (this.dependencies.workList?.(project.id) ?? this.dependencies.taskList(project.id));
      return managerToolJson(managerWorkPage({ jira }, project.id, args, this.dependencies.digest, this.#limits,
        event => this.dependencies.readWarning?.({ ...event, severity: "warning", outcome: "succeeded", stage: "orchestra.list_work:limit",
          projectId: project.id, correlationId: authority.correlationId, attemptId: authority.attemptId })));
    }
    if (command === "read_project_context") {
      const requested = managerToolText(args.section, "section", 32);
      const section = MANAGER_CONTEXT_SECTIONS.find(name => name === requested);
      if (section === undefined) throw managerToolFailure("MANAGER_CONTEXT_SECTION_INVALID");
      let value = section === "team" ? project.team : section === "receipts" ? await this.dependencies.receipts(project.id, authority.sessionKind)
        : await this.dependencies.contextSection(project, section);
      if (args.recordId !== undefined) {
        const id = managerToolText(args.recordId, "record_id", 512);
        if (!Array.isArray(value)) throw managerToolFailure("MANAGER_CONTEXT_RECORD_FILTER_INVALID");
        value = value.find(record => managerContextRecordId(record, this.dependencies.digest) === id);
        if (value === undefined) throw managerToolFailure("MANAGER_CONTEXT_RECORD_NOT_FOUND", 404);
      }
      else if (Array.isArray(value)) return managerToolJson(managerContextIndex(value, `${project.id}:${section}`, this.dependencies.digest, args.cursor, this.#limits));
      return managerToolJson(managerContextDocument(value, `${project.id}:${section}:${args.recordId ?? ""}`, this.dependencies.digest, args.cursor, this.#limits));
    }
    // ADR-393: the human session reads the plan and playbooks from its own context, with its own guidance.
    if (command === "plan_read") {
      const plan = await this.#plans().read(authority.tenantId, project.id);
      const [jira, mode] = await Promise.all([
        this.dependencies.taskList(project.id),
        plan && (!plan.acceptedAt || projectPlanReviews(plan).length) ? this.dependencies.readPhaseMode(project.id) : undefined,
      ]);
      return managerToolJson(managerPlanRead(plan, jira, this.#limits, authority.sessionKind, mode));
    }
    if (command === "get_playbook") {
      const playbook = managerPlaybookRead(args.playbookId === undefined ? undefined : managerToolText(args.playbookId, "playbook_id", 64),
        authority.sessionKind, args.playbookId === undefined ? undefined : await this.dependencies.readPhaseMode(project.id));
      if (playbook === undefined) throw managerToolFailure("MANAGER_TOOL_PLAYBOOK_NOT_FOUND", 404);
      return managerToolJson(playbook);
    }
    if (command === "plan_edit" || command === "plan_propose" || command === "submit_stage") {
      return managerToolJson(await this.#planCommand(authority, project, command, args, sourceId));
    }
    if (command === "diagram_list" || command === "diagram_read" || command === "diagram_write" || command === "diagram_remove") {
      return managerToolJson(await this.#diagramCommand(authority, project, command, args, sourceId));
    }
    if (command === "design_list" || command === "design_read" || command === "design_write" || command === "design_screen_write"
      || command === "design_screen_edit" || command === "design_remove"
      || command === "design_themes" || command === "design_theme_write" || command === "design_templates" || command === "design_from_template") {
      return managerToolJson(await this.#designCommand(authority, project, command, args, sourceId));
    }
    if (command === "delegate_work") {
      let decision = managerDelegationDecision(args, project.team, sourceId);
      const manualReviewTaskRefs = (args.assignments as unknown[]).map(managerToolObject).flatMap(task => {
        if (task.completion !== undefined && task.completion !== "ownerSubmission" && task.completion !== "managerReview") throw managerToolFailure("MANAGER_TOOL_COMPLETION_POLICY_INVALID");
        // ADR-385: results settle on submission and the Agent reviews the request once, when it ends; a Task may still ask for review.
        return task.completion === "managerReview" || task.kind === "approval" ? [String(task.ref)] : [];
      });
      // ADR-385: one fix Task, for one subagent, answers a request's one review.
      const fixes = args.fixes === undefined ? undefined : managerToolText(args.fixes, "fixes", 256);
      if (fixes !== undefined && (args.replaces !== undefined || decision.features.length !== 1)) {
        throw managerToolFailure("MANAGER_TOOL_FIX_INVALID", 400, FIX_INVALID_GUIDANCE);
      }
      /** Reuse the committed work group for this source identity before creating another delegation. */
      const recorded = await this.dependencies.jira.sourceDelegation({ tenantId: authority.tenantId, projectId: project.id, sourceMessageId: sourceId });
      const committedWorkItemIds = recorded?.committedWorkItemIds;
      if (committedWorkItemIds !== undefined) {
        // ADR-373: a replacement replayed after an interruption still moves the retired Task's waiting Tasks to its successor.
        const retired = typeof args.replaces === "object" && args.replaces !== null ? (args.replaces as { workItemId?: unknown }).workItemId : undefined;
        const moved = typeof retired === "string" && committedWorkItemIds.length === 1
          ? await this.dependencies.moveWaits?.(project, retired, committedWorkItemIds[0]!, `replacement-retarget:${sourceId}`) : undefined;
        return managerToolJson({ status: "committed", sourceId, ...(moved === undefined ? {} : { retargetedDependentIds: [...moved] }),
          work: await Promise.all(committedWorkItemIds.map(async id => summarizeWork(await this.dependencies.workItems.read(id, workAuthority)))) });
      }
      let replaces: { workItemId: string; expectedVersion: number } | undefined;
      if (args.replaces !== undefined) {
        const reference = managerToolObject(args.replaces);
        const id = managerToolText(reference.workItemId, "replacement_work_item_id", 256);
        const version = reference.expectedVersion;
        if (!Number.isSafeInteger(version) || Number(version) < 1 || decision.features.length !== 1) {
          throw managerToolFailure("MANAGER_TOOL_REPLACEMENT_INVALID");
        }
        const previous = await this.dependencies.workItems.read(id, workAuthority);
        if (!previous || previous.projectId !== project.id || previous.version !== version || previous.lifecycle !== "CLOSED" ||
            previous.resolutions.at(-1)?.code !== "WONT_DO" || !previous.executionContract || previous.kind === "epic" || previous.kind === "feature") {
          throw managerToolFailure("MANAGER_TOOL_REPLACEMENT_NOT_RETIRED", 409,
            "First end the old execution and reconcile its effects, then stop_work with its current version. Read its retained contract and submission, and author one replacement assignment with the saved file/commit references. Cancellation preserves its history and files; it does not approve its result or satisfy dependencies.");
        }
        if (previous.executionContract.humanDirection) throw managerToolFailure("MANAGER_TOOL_HUMAN_DIRECTION_REQUIRED", 403);
        const prior = await this.dependencies.jira.replacementFor({ tenantId: authority.tenantId, projectId: project.id, workItemId: id });
        if (prior !== undefined && prior.sourceId !== sourceId) throw managerToolFailure("MANAGER_TOOL_REPLACEMENT_EXISTS", 409, REPLACEMENT_EXISTS_GUIDANCE);
        replaces = { workItemId: id, expectedVersion: Number(version) };
      }
      /** A persisted source plan keeps its original repository and assignment coordinates across replay. */
      let idleProfiles: readonly string[] = [];
      if (recorded) decision = recorded.decision;
      else {
        const context = await this.dependencies.delegationContext(project.id, decision.stageId !== undefined || fixes !== undefined);
        const repository = context.projectRepository;
        const authored = (args.assignments as unknown[]).map(managerToolObject);
        if (args.designPlanVersion !== undefined) {
          const item = authored[0];
          if (decision.stageId !== PLANNING_STAGE_ID || args.openingPlanVersion !== undefined ||
              fixes !== undefined || replaces !== undefined || authored.length !== 1 || item?.kind !== "design" ||
              item.artifactPolicy !== "projectOutput" || (item.action ?? "work") !== "work" || item.publishToProject ||
              item.historyPolicy === "rewrite" || item.reviewedAssets || item.planTaskId ||
              [item.dependsOn, item.taskDependencyWorkItemIds].some(ids => ids !== undefined && (!Array.isArray(ids) || ids.length))) {
            throw managerToolFailure("MANAGER_TOOL_HANDOFF_INVALID", 400);
          }
        }
        assertAgentAssignments(decision, project.team);
        // ADR-357: profiles left idle while one got several Tasks that start together; the Tasks are filed as asked.
        idleProfiles = idleProfilesPassedOver(project.team, decision.features, activeTasksByProfile(context.jira.items));
        if (fixes !== undefined) decision = fixDecision(decision, context.jira.items, fixes);
        if (decision.stageId !== undefined && await this.#assertPlanTarget(authority, project.id, context.jira.items, decision, args.openingPlanVersion, args.designPlanVersion)) {
          decision = { ...decision, continuesRound: true };
        }
        // ADR-290: the request's writing Tasks share one checkout, whoever does them.
        const sharedCheckout = `request-${this.dependencies.digest(`shared-checkout\0${project.id}\0${sourceId}`).slice(0, 32)}`;
        decision = { ...decision, features: decision.features.map((feature, index) => {
          const publish = authored[index]!.publishToProject;
          if (publish !== undefined && typeof publish !== "boolean") throw managerToolFailure("MANAGER_TOOL_PUBLICATION_INVALID");
          if (publish && !repository) throw managerToolFailure("MANAGER_TOOL_REPOSITORY_REQUIRED");
          // ADR-283: findings-only work reads the project repository in place, read-only,
          // so it needs no Git contract or separate checkout. Changes and publication do.
          const usesWorkspace = feature.action !== "verifyPreview" &&
            !(feature.action === "work" && feature.artifactPolicy === "evidenceOnly");
          // ADR-284: the files or folders this Task owns while parallel writers run.
          const paths = authored[index]!.paths;
          if (paths !== undefined && (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_OWNED_PATHS ||
            !paths.every(isOwnedPath))) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_INVALID");
          const historyPolicy = managerHistoryPolicy(authored[index]!.historyPolicy);
          if (!repository || (!usesWorkspace && !publish)) {
            if (historyPolicy !== undefined) throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_REQUIRES_GIT");
            return feature;
          }
          const git: TaskGitContract = { repositoryId: repository.repositoryId, repositoryGeneration: repository.repositoryGeneration,
            baseCommit: repository.headCommit, operation: "work" as const,
            // ADR-336: a path named twice is kept once.
            ...(paths === undefined ? {} : { ownedPaths: [...new Set(paths as string[])] }),
            sharedCheckout,
            ...(historyPolicy === undefined ? {} : { historyPolicy }),
            ...(publish ? { targetRef: repository.integrationRef, expectedTargetCommit: repository.headCommit } : {}) };
          if (historyPolicy !== undefined) validateHistoryPolicyPlacement(git, feature);
          return { ...feature, git };
        }) };
        // ADR-420: a file a Task cites by artifact path is one the human gave this project, so its subagent receives it.
        await this.#assertCitedInputs(project.id, decision.features);
        // One project snapshot per new request. Replays keep their original pin even after another version is approved.
        const hasProducer = decision.features.some(feature => feature.git && feature.artifactPolicy === "workspaceChanges" &&
          feature.taskDependencyWorkItemIds?.length);
        if (authored.some(assignment => assignment.reviewedAssets !== undefined) || (hasProducer && this.dependencies.reviewedAssets)) {
          if (!this.dependencies.reviewedAssets) throw managerToolFailure("MANAGER_TOOL_ASSETS_UNAVAILABLE", 503);
          const snapshot = await this.dependencies.reviewedAssets(project.id);
          decision = { ...decision, features: decision.features.map((feature, index) => {
            const assignment = authored[index]!;
            const implicit = assignment.reviewedAssets === undefined ? dependencyAssets(snapshot, feature) : [];
            if (assignment.reviewedAssets === undefined && !implicit.length) return feature;
            try {
              const task = assetAssignment(snapshot, feature, assignment);
              const reviewedAssets = pinReviewedAssets(snapshot, task, implicit.length ? { reviewedAssets: implicit } : assignment);
              if (!task.git?.ownedPaths) return { ...task, reviewedAssets };
              const ownedPaths = [...task.git.ownedPaths];
              for (const { projectPath } of reviewedAssets) {
                if (projectPath && !ownsRepositoryPath(ownedPaths, projectPath)) ownedPaths.push(projectPath);
              }
              if (ownedPaths.length > MAX_OWNED_PATHS) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_INVALID");
              return { ...task, reviewedAssets, git: { ...task.git, ownedPaths } };
            } catch (error) { throw Object.assign(error as Error, { taskRef: feature.clientRef }); }
          }) };
        }
        // Include installed media when testing overlap across shared checkout writers.
        assertParallelWriterPaths(decision.features);
        if (repository && !replaces && !manualReviewTaskRefs.length) {
          decision = { ...decision, features: featureAssignments(decision.stageId, decision.features,
            context.checkoutSources ?? [], sharedCheckout) };
        }
      }
      await authority.validate();
      const plan = await this.dependencies.jira.persistPlan({ tenantId: authority.tenantId, projectId: project.id, sourceMessageId: sourceId,
        ...(replaces === undefined ? {} : { replaces }),
        managerId: authority.actorId, decision, authority: workAuthority, executionPolicy: "orchestra-owner-submission-v1", manualReviewTaskRefs,
        attachments: new Map(turn.inputAttachments.map(attachment => [attachment.attachmentId, attachment])) }).catch((error: unknown) => {
        const code = (error as { orchestraReasonCode?: unknown }).orchestraReasonCode;
        // ADR-373: the human's Reset and retry reserved the successor between the check above and this one.
        if (code === "MANAGER_JIRA_REPLACEMENT_EXISTS") throw managerToolFailure("MANAGER_TOOL_REPLACEMENT_EXISTS", 409, REPLACEMENT_EXISTS_GUIDANCE);
        // ADR-420: a file outside this turn's messages reaches a Task by its artifact path.
        if (code === "MANAGER_JIRA_ATTACHMENT_MISSING") throw Object.assign(error as Error, { orchestraInstruction: ATTACHMENT_MISSING_GUIDANCE });
        throw error;
      });
      for (const activation of plan.activations) this.dependencies.activate(project, sourceId, activation);
      // ADR-373: the retired Task's waiting Tasks wait on its successor, so none is left stranded on the tombstone. The successor
      // has already started, and a move cut short finishes when the same requestId is sent again.
      const moved = replaces === undefined || plan.taskIds[0] === undefined ? undefined
        : await this.dependencies.moveWaits?.(project, replaces.workItemId, plan.taskIds[0], `replacement-retarget:${sourceId}`);
      const spread = idleProfiles.length === 0 ? "" : " The profiles in spread.idleProfiles have no active Tasks. "
        + "Keep each outcome together. Distribute future independent Tasks across fitting profiles before giving one several, honoring the human's model choice and the work's profile needs.";
      // ADR-385: the fix answers the request's one review; its own end gets no review.
      const fix = decision.fixOf === undefined ? "" : ` This is the one fix of request ${decision.fixOf}: when it ends, tell the human the outcome without reviewing it again.`;
      return managerToolJson({ status: "committed", sourceId, requestId: plan.requestId, taskIds: plan.taskIds,
        ...(decision.fixOf === undefined ? {} : { fixes: decision.fixOf }),
        ...(replaces === undefined ? {} : { replaces: replaces.workItemId }),
        ...(moved === undefined ? {} : { retargetedDependentIds: [...moved] }),
        executionStatus: "scheduled",
        attention: `Start failures and Task updates are delivered automatically. Up to ${this.#limits.value("parallelSubagents")} subagents run at once; later Tasks start in order. Return to the user; no polling or shell sleep is needed.${spread}${fix}`,
        ...(idleProfiles.length === 0 ? {} : { spread: { idleProfiles } }),
        completionPolicy: "Orchestra settles owner submissions and starts ready dependencies." });
    }
    // ADR-323: the human answers in the flyout on their message box; the answer is their message, which wakes the Agent.
    if (command === "ask_human") {
      if (this.dependencies.ask === undefined) throw managerToolFailure("MANAGER_TOOL_UNKNOWN");
      const question = managerToolText(args.question, "question", MAX_MANAGER_QUESTION_CHARS);
      const choices = managerQuestionChoices(args.choices);
      await authority.validate();
      const questionId = `question:${this.dependencies.digest(`manager-question\0${project.id}\0${sourceId}`).slice(0, 32)}`;
      const messageId = await this.dependencies.ask(project, sourceId, { questionId, question, ...(choices === undefined ? {} : { choices }) });
      return managerToolJson({ status: "asked", questionId, messageId,
        attention: "The question is in the conversation, and the human answers it in the panel on their message box. " +
          "End your turn now without repeating it: their answer comes back as their message, replying to this question, and wakes you." });
    }
    const workItemId = managerToolText(args.workItemId, "work_item_id", 256);
    const state = await this.dependencies.workItems.read(workItemId, workAuthority);
    if (!state || state.projectId !== project.id) throw managerToolFailure("MANAGER_TOOL_WORK_ITEM_NOT_FOUND", 404);
    if (command === "get_work") {
      const latest = state.submissions.at(-1);
      // A Git candidate and a sealed Output can coexist. Only the latter has a catalog ID.
      // Give the same read coordinates alongside both the compact and the detailed receipt.
      const access = latest === undefined ? {} : {
        artifactId: submittedArtifactId(state.id, latest.artifactRefs),
        ...(latest.artifactRefs.some(ref => ref.startsWith("artifact:git-candidate:")) && {
          repositoryRead: { tool: "read_project_context", section: "repository",
            guidance: "Use the repository record for the project branch and get_work(section=checkout) for this Task's checkout. " +
              "artifactRefs are receipts. Never pass them to artifact_read. Only use artifactId for Task Output. " +
              "git_inspect is limited to your own assigned workspace." },
        }),
      };
      if (args.section !== undefined) {
        const section = managerToolText(args.section, "section", 32);
        if (section === "checkout") {
          let checkout: JsonObject | undefined;
          try { checkout = await this.dependencies.checkout?.(state); } catch { /* Custody may be unavailable. */ }
          return managerToolJson(managerContextDocument(checkout ?? { status: "unavailable", reasonCode: "TASK_CHECKOUT_OBSERVATION_UNAVAILABLE" },
            `${project.id}:${state.id}:checkout`, this.dependencies.digest, args.cursor, this.#limits));
        }
        const sections: Record<string, unknown> = { contract: state.executionContract,
          submission: latest === undefined ? undefined : { ...access, ...latest },
          resolution: state.resolutions.at(-1), history: state };
        if (!Object.hasOwn(sections, section)) throw managerToolFailure("MANAGER_CONTEXT_SECTION_INVALID");
        return managerToolJson(managerContextDocument(sections[section], `${project.id}:${state.id}:${section}`, this.dependencies.digest, args.cursor, this.#limits));
      }
      if (args.cursor !== undefined) throw managerToolFailure("MANAGER_CONTEXT_SECTION_REQUIRED");
      const wait = this.#recoveryHold(project, state);
      const history = taskRecoveryHistory(state, this.dependencies.unchargedGenerations?.(state));
      return managerToolJson({ work: summarizeWork(state), execution: wait ?? await this.#execution(state),
        supersedes: state.links.filter(link => link.kind === "supersedes").map(link => link.targetId),
        ...(state.lifecycle === "CLOSED" && state.resolutions.at(-1)?.code === "WONT_DO" ? {
          replacement: await this.dependencies.jira.replacementFor({ tenantId: authority.tenantId, projectId: project.id, workItemId: state.id }) } : {}),
        retries: { usedWithoutSubmission: history.retries, limit: this.#limits.value("taskRetries") },
        takeovers: { usedWithoutSubmission: history.takeovers, limit: this.#limits.value("taskTakeovers") },
        // ADR-374: the step to take if this Task stalls, and the Agent's restarts of its line.
        ...(["CLAIMED", "IN_PROGRESS"].includes(state.lifecycle) && state.assignments.some(({ active, owner }) => active && owner.kind === "agent")
          ? await (async () => {
            const restarts = await this.#agentRestarts(state, workAuthority);
            if (wait) return { restarts: { usedByYou: restarts, limit: this.#limits.value("taskRestarts") },
              recovery: { next: wait.status === "awaitingHuman" ? "human" : "wait", ifStalled: wait.attention,
                ...("providerResetAt" in wait ? { providerResetAt: wait.providerResetAt } : {}) } };
            const step = await this.#recoveryStep(project, state, workAuthority, false, restarts);
            return { restarts: { usedByYou: restarts, limit: this.#limits.value("taskRestarts") },
              recovery: { ...step, ifStalled: taskRecoveryInstruction(step) } };
          })() : {}),
        submission: latest === undefined ? undefined : { id: latest.id, summary: latest.summaryRef.slice(0, 500), ...access },
        details: { tool: "get_work", workItemId: state.id, sections: ["contract", "submission", "resolution", "history", "checkout"] } });
    }
    /** Read operations end above; the remaining commands require explicit Task version and respect human-directed policy. */
    const expectedVersion = args.expectedVersion;
    if (!Number.isSafeInteger(expectedVersion) || Number(expectedVersion) < 1) throw managerToolFailure("MANAGER_TOOL_EXPECTED_VERSION_INVALID");
    if (command === "repair_work") {
      if (args.action !== "dependencies" && args.action !== "runtime") throw managerToolFailure("MANAGER_TOOL_REPAIR_ACTION_INVALID");
      managerToolText(args.reason, "reason");
      // An exact historical receipt may outlive the Task version. Recover its result before deciding whether a fresh effect is admitted.
      const completed = await this.dependencies.repairReceipt?.(project, sourceId, args.action);
      if (completed !== undefined) {
        if (completed.workItemId !== state.id) throw managerToolFailure("MANAGER_TOOL_REPAIR_RECEIPT_CONFLICT", 409);
        await authority.validate();
        return managerToolJson({ ...completed, action: args.action, reconciled: true,
          attention: "This exact repair completed before its reply was recorded. It was not repeated. Read get_work for the current Task before any continuation; no execution was started by reconciliation." });
      }
    }
    if (state.executionContract?.humanDirection) throw managerToolFailure("MANAGER_TOOL_HUMAN_DIRECTION_REQUIRED", 403);
    if (command === "repair_work") {
      if (args.action !== "dependencies" && args.action !== "runtime") throw managerToolFailure("MANAGER_TOOL_REPAIR_ACTION_INVALID");
      if (expectedVersion !== state.version) throw managerToolFailure("MANAGER_TOOL_WORK_VERSION_CONFLICT", 409,
        "Read get_work again and repair the Task at its current version. Nothing was changed.");
      const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
      if (!state.executionContract || owner?.kind !== "agent" || !["IN_PROGRESS", "VERIFYING"].includes(state.lifecycle) || state.reconciliationRequired) {
        throw managerToolFailure("MANAGER_TOOL_TASK_NOT_REPAIRABLE", 409);
      }
      const waiting = this.#recoveryHold(project, state);
      if (waiting) return waiting;
      if (args.action === "dependencies" && (state.lifecycle !== "IN_PROGRESS" || state.executionContract.git?.operation !== "work" ||
          state.executionContract.git.targetRef !== undefined || !state.executionContract.git.sourceCandidates?.length)) {
        throw managerToolFailure("MANAGER_TOOL_DEPENDENCY_REPAIR_NOT_ADMITTED", 409,
          "Dependency repair applies to an unsubmitted Task with exact saved sourceCandidates and no publishing target. Read its contract with get_work.");
      }
      if (!this.dependencies.repairWork) throw managerToolFailure("MANAGER_TOOL_REPAIR_UNAVAILABLE", 409);
      const original = this.dependencies.digest(JSON.stringify(state));
      const validate = async (): Promise<void> => {
        await authority.validate();
        const current = await this.dependencies.workItems.read(state.id, workAuthority);
        if (!current || this.dependencies.digest(JSON.stringify(current)) !== original) throw managerToolFailure("MANAGER_TOOL_WORK_VERSION_CONFLICT", 409,
          "The Task changed during repair. Read get_work again; its saved work and assignment are retained.");
      };
      await validate();
      const deferred = this.#recoveryHold(project, state);
      if (deferred) return deferred;
      let result: JsonObject;
      try {
        result = await this.dependencies.repairWork(project, state, args.action, sourceId, validate);
      } catch (error) {
        // A native positive receipt precedes post-effect Task validation. A changed
        // Task must not turn a proven completed repair into a durable no-effect refusal.
        const completed = await this.dependencies.repairReceipt?.(project, sourceId, args.action);
        if (completed !== undefined) {
          if (completed.workItemId !== state.id) throw managerToolFailure("MANAGER_TOOL_REPAIR_RECEIPT_CONFLICT", 409);
          await authority.validate();
          return managerToolJson({ ...completed, action: args.action, reconciled: true,
            attention: "This exact repair completed before the Task changed or its reply was recorded. It was not repeated. Read get_work for the current Task before any continuation; no execution was started by reconciliation." });
        }
        throw error;
      }
      return managerToolJson({ ...result, workItemId, action: args.action,
        attention: result.status === "needsWork"
          ? "The repair preserved the Task and its saved files. Read reasonCode. For a dependency merge, tell the same subagent to merge only the contract's missing sourceCandidates in its retained checkout, resolve actual conflicts and resubmit; use retry_work only after its turn ends. No extra human approval is needed for those admitted sources."
          : "Repair did not start, accept or close work, change its owner, or reset any limit. Use get_work, then explicitly retry_work to continue this same Task if needed; its owner must check and resubmit the result." });
    }
    // ADR-373: the break glass.
    if (command === "restart_work") {
      if (this.dependencies.restartTask === undefined) throw managerToolFailure("MANAGER_TOOL_UNKNOWN");
      const refused = (code: string): Error => managerToolFailure(code, code === "TASK_RESTART_NOT_FOUND" ? 404 : 409,
        TASK_RESTART_GUIDANCE[code] ?? "Read get_work for the Task's current state. Nothing was changed.");
      const refusal = TaskRestartService.refusal(state);
      if (refusal !== undefined) throw refused(refusal);
      if (expectedVersion !== state.version) throw managerToolFailure("MANAGER_TOOL_WORK_VERSION_CONFLICT", 409,
        "Read get_work again and restart the Task at its current version. Nothing was changed.");
      // ADR-372: one successor per retired Task, whichever way it was filed. A restart cut short is resumed, not refused.
      const replaced = await this.dependencies.jira.replacementFor({ tenantId: authority.tenantId, projectId: project.id, workItemId: state.id });
      if (replaced !== undefined && replaced.sourceId !== sourceId && (!replaced.restart || state.lifecycle === "CLOSED")) {
        const successor = replaced.workItemIds[0];
        throw managerToolFailure("MANAGER_TOOL_REPLACEMENT_EXISTS", 409, successor === undefined ? TASK_RESTART_GUIDANCE.TASK_RESTART_ALREADY_REPLACED!
          : `This Task already has a replacement, ${successor}, with fresh limits. Recover ${successor} instead; get_work names its next step. Nothing was changed.`);
      }
      const waiting = replaced === undefined && this.#recoveryHold(project, state);
      if (waiting) return waiting;
      // ADR-374: every copy starts each step over, so the Agent's restarts of one Task's line are bounded and
      // a Task that keeps failing comes to the human. Their Reset is not bounded, and resuming a restart cut
      // short, whoever started it, is not a new restart.
      const restartLimit = this.#limits.value("taskRestarts");
      if (replaced === undefined && await this.#agentRestarts(state, workAuthority) >= restartLimit) {
        throw managerToolFailure("MANAGER_TOOL_TASK_RESTART_LIMIT_REACHED", 409, (restartLimit === 0 ? "Restarts by you are switched off in Settings. "
          : `You have restarted this Task ${restartLimit} ${restartLimit === 1 ? "time" : "times"}, and its copies failed too. `)
          + taskRecoveryInstruction({ next: "human" }));
      }
      const reason = managerToolText(args.reason, "reason");
      const lastOwner = state.assignments.findLast(assignment => assignment.owner.kind === "agent")?.owner;
      const profileId = args.profileId === undefined ? lastOwner === undefined ? undefined : subagentProfileId(lastOwner.id)
        : managerToolText(args.profileId, "profile", 512);
      if (profileId === undefined || isSubagentId(profileId) || !isTeamAgent(project.team, profileId)) throw managerToolFailure("MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED");
      // While subagents do the work, the copy goes to a subagent profile, as any new Task does (ADR-356).
      if (!isAgentAssignableProfile(project.team, profileId)) {
        throw managerToolFailure("MANAGER_TOOL_AGENT_CONSERVES_TOKENS", 400, subagentsDoTheWorkInstruction(project.team));
      }
      const jira = await this.dependencies.taskList(project.id);
      const request = jira.items.find(item => item.id === state.id)?.request;
      const group = (await this.dependencies.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: project.id }))
        .find(candidate => candidate.workItemIds.includes(state.id));
      // ADR-385: the copy keeps the old Task's recorded review policy, and a fix's copy is still that request's fix.
      const manualReview = group?.manualWorkItemIds.includes(state.id) === true || state.kind === "approval";
      await authority.validate();
      const deferred = replaced === undefined && this.#recoveryHold(project, state);
      if (deferred) return deferred;
      let restarted: TaskRestartResult;
      try {
        restarted = await this.dependencies.restartTask(project, state, { sourceId, profileId, reason, manualReview,
          ...(request?.stageId === undefined ? {} : { stageId: request.stageId }),
          ...(request?.stageId === undefined || request.planTaskId === undefined ? {} : { planTaskId: request.planTaskId }),
          ...(request?.fixOf === undefined ? {} : { fixOf: request.fixOf }) });
      } catch (error) {
        // A refusal the restart found once it held the Task (it changed meanwhile, or its turn would not stop) changed nothing.
        if (error instanceof TaskRestartError) throw refused(error.code === "TASK_RESTART_ALREADY_REPLACED" ? "MANAGER_TOOL_REPLACEMENT_EXISTS" : error.code);
        throw error;
      }
      return managerToolJson({ status: "restarted", ...restarted,
        attention: `The old Task is a tombstone, closed as not completed, and ${restarted.replacementId} replaces it with a fresh subagent and fresh limits`
          + `${restarted.retargetedDependentIds.length === 0 ? "" : "; the Tasks that waited on it now wait on the copy"}`
          + `${restarted.droppedDependencyIds.length === 0 ? "" : ". The copy does not wait on droppedDependencyIds, which ended without completing and have no successor"}`
          + ". It starts when its dependencies allow. Its updates reach you as usual; tell the user in a sentence what you restarted and why." });
    }
    if (command === "retry_work") {
      if (args.git !== undefined) throw managerToolFailure("MANAGER_TOOL_ARGUMENTS_INVALID");
      const contract = state.executionContract;
      const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
      // ADR-374: a tombstoned Task's copy carries on, so recovery aimed at the tombstone goes to the copy.
      await this.#refuseTombstone(project, state, authority.tenantId);
      if (!contract || !state.planTask || owner?.kind !== "agent" || state.kind === "feature" || state.kind === "epic") {
        throw managerToolFailure("MANAGER_TOOL_TASK_NOT_RETRYABLE");
      }
      // ADR-319/358: with profileId a fresh subagent from that profile takes the Task over; only the Agent's own rescue needs consent.
      const profileId = args.profileId === undefined ? undefined : managerToolText(args.profileId, "profile", 512);
      const paths = retryOwnedPaths(args.paths);
      const historyPolicy = managerHistoryPolicy(args.historyPolicy);
      if (paths !== undefined && profileId !== undefined) throw managerToolFailure("MANAGER_TOOL_RETRY_PATHS_REQUIRE_SAME_OWNER");
      if (paths !== undefined && contract.git === undefined) throw managerToolFailure("MANAGER_TOOL_RETRY_PATHS_REQUIRE_GIT");
      if (historyPolicy !== undefined && profileId !== undefined) throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_REQUIRES_SAME_OWNER");
      if (historyPolicy !== undefined && contract.git === undefined) throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_REQUIRES_GIT");
      if (historyPolicy !== undefined && new Set(state.links.filter(link => link.kind === "depends_on" && link.sourceId === state.id && link.hard)
        .map(link => link.targetId)).size > 1) throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID", 400,
        "A history-policy recovery Task may name at most one code dependency. Use one pinned source or one dependency; ordinary multi-dependency Tasks keep their existing behavior. Nothing was changed.");
      // Scope changes belong to the next assignment; the retained packet remains exact preflight evidence.
      const retryContract = paths === undefined && historyPolicy === undefined ? contract : { ...contract, git: { ...contract.git!,
        ...(paths === undefined ? {} : { ownedPaths: paths }), ...(historyPolicy === undefined ? {} : { historyPolicy }) } };
      if (historyPolicy !== undefined) validateHistoryPolicyPlacement(retryContract.git!, retryContract);
      const takeoverLimit = this.#limits.value("taskTakeovers");
      const { task: history, takeovers, retries } = taskRecoveryHistory(state, this.dependencies.unchargedGenerations?.(state));
      // ADR-356: while subagents do the work, the Agent's own profile only rescues a Task no subagent is left to try.
      const rescue = profileId !== undefined && !isAgentAssignableProfile(project.team, profileId) && profileId === project.team.manager?.id
        ? agentRescue(project.team, history, takeovers, takeoverLimit) : undefined;
      if (profileId !== undefined && (isSubagentId(profileId) || !isTeamAgent(project.team, profileId))) {
        throw managerToolFailure("MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED");
      }
      const reason = managerToolText(args.reason, "reason");
      // ADR-374: a profile of a model that already failed the Task may take it over. The step goes ahead with
      // this warning. A replay reads the Task after its handover, whose new owner would count as a model that
      // failed it, so it carries none.
      const warning = state.lifecycle !== "IN_PROGRESS" || profileId === undefined || expectedVersion !== state.version ? undefined
        : rescue !== undefined ? agentModelFailed(project.team, history) ? repeatedModelWarning(untriedModelProfileIds(project.team, history), true) : undefined
          : taskRecoveryRepeatsModel(project.team, history, profileId) ? repeatedModelWarning(untriedModelProfileIds(project.team, history)) : undefined;
      if (expectedVersion === state.version) {
        if (taskTakeoverRequest(state) !== undefined) {
          throw managerToolFailure("MANAGER_TOOL_TAKEOVER_AWAITING_HUMAN", 409, "A takeover decision is pending. Wait for the result.");
        }
        // ADR-373: a Task that never started can be retried too; it starts as soon as the Tasks it depends on allow.
        const neverStarted = state.lifecycle === "CLAIMED";
        if ((!neverStarted && state.lifecycle !== "IN_PROGRESS") || state.reconciliationRequired || state.waitKind !== "NONE") {
          throw managerToolFailure("MANAGER_TOOL_TASK_NOT_RETRYABLE");
        }
        const waiting = this.#recoveryHold(project, state);
        if (waiting) return waiting;
        if (neverStarted) {
          const { ended, waiting } = await this.#dependencyBlockers(project, state, workAuthority);
          if (ended.length > 0) {
            throw managerToolFailure("MANAGER_TOOL_TASK_DEPENDENCY_ENDED", 409, `This Task never started because ${ended.join(", ")} it depends on ended without completing, so a retry cannot start it. `
              + "restart_work that Task to redo it (this one then waits for the new copy), restart_work this Task to file it again without it, or stop_work this one.");
          }
          if (waiting.length > 0 && profileId === undefined) {
            throw managerToolFailure("MANAGER_TOOL_TASK_WAITING_ON_DEPENDENCIES", 409, `This Task has not started because it waits for ${waiting.join(", ")}. `
              + "It starts by itself when they finish, so nothing changed.");
          }
        }
        // ADR-374: every refusal below names the next step, so the Agent always has one to take. The limits
        // guard against a subagent failing again and again; past them the human decides.
        const nextStep = async (): Promise<string> => taskRecoveryInstruction(await this.#recoveryStep(project, state, workAuthority));
        if (rescue === "notYet") {
          throw managerToolFailure("MANAGER_TOOL_AGENT_CONSERVES_TOKENS", 400, "Subagents do the work while you plan and review, and a subagent of a model "
            + `that has not failed this Task is still free. ${await nextStep()} Your own rescue comes once every subagent model has failed it or takeovers `
            + "have run out, and the human allows it. The human can also hand you a Task.");
        }
        if (rescue === "used") {
          throw managerToolFailure("MANAGER_TOOL_AGENT_CONSERVES_TOKENS", 400,
            `You already took this Task over with a fresh subagent of yours since its last submission. ${await nextStep()}`);
        }
        // Checked before preflight so a refused retry touches no runtime custody.
        if (profileId === undefined && retries >= this.#limits.value("taskRetries")) {
          throw managerToolFailure("MANAGER_TOOL_TASK_RETRY_LIMIT_REACHED", 409, `This subagent has used its retries without a result. ${await nextStep()}`);
        }
        // Each fresh subagent brings its own retries, so takeovers have their own bound; the Agent's rescue is the one past it (ADR-356).
        if (profileId !== undefined && rescue !== "available" && takeovers >= takeoverLimit) {
          throw managerToolFailure("MANAGER_TOOL_TASK_TAKEOVER_LIMIT_REACHED", 409, (takeoverLimit === 0
            ? "Takeovers by fresh subagents are switched off in Settings. "
            : `Fresh subagents have already taken this Task over ${takeoverLimit} ${takeoverLimit === 1 ? "time" : "times"} without a result. `) + await nextStep());
        }
        // A takeover checks that the stalled turn has ended before it hands over; a rescue checks again when the human allows it.
        // A Task that never started has no turn to end and no saved work to check.
        if (paths !== undefined) await this.#assertRetryWriterPaths(state, paths);
        try { if (!neverStarted) await this.dependencies.prepareRetry(project, state, profileId); }
        catch (error) {
          // Preflight has not changed the Task. Persist a definite rejection,
          // rather than leaving an accepted journal entry that looks successful.
          const code = error instanceof Error ? error.message : "";
          if (code === "TASK_RETRY_ATTEMPT_STILL_RUNNING") {
            // ADR-382: the decision waits in the subagent's inbox and applies when its turn ends.
            const queued = options.afterTurn === true ? undefined : this.#queueBehindTurn(project, state, owner.id, "retry_work", args, sourceId, turn);
            if (queued !== undefined) return queued;
            throw managerToolFailure(code, 409, "The subagent's turn is still running, so nothing changed. Its outcome reaches you when the turn ends; retry or take over then.");
          }
          if (isTaskRetryPreflightRejection(code)) throw retryPreflightFailure(code);
          throw error;
        }
        if (paths !== undefined) await this.#assertRetryWriterPaths(state, paths);
        await authority.validate();
        // The prior turn can report a limit while retry preparation is in flight.
        const deferred = this.#recoveryHold(project, state);
        if (deferred) return deferred;
      }
      // The old receipt/version fence is checked by actions, including a retry
      // whose handover committed before the MCP response could be persisted.
      if (profileId !== undefined && rescue !== undefined) {
        // ADR-319/358: the Agent's own rescue needs a decision from the project setting or the user.
        const receipts = await this.dependencies.actions(project, sourceId, [{ clientRef: "takeover-request", action: "requestTakeover", workItemId,
          expectedVersion: expectedVersion as number, profileId, reason }]);
        const committed = receipts.some(receipt => receipt.status === "committed");
        if (committed && warning !== undefined) this.#recoveryWarning(project, workItemId, "agentRescue", authority.correlationId);
        return managerToolJson({ status: committed ? "awaitingHuman" : "rejected", workItemId, receipts, ...(warning === undefined ? {} : { warning }),
          attention: committed ? "This Task keeps its saved work. The user’s project setting can approve your takeover automatically. "
            + "Otherwise the user decides in Chat. Wait for the result." : "Takeover request rejected. Check the receipt." });
      }
      if (profileId !== undefined) {
        // ADR-358: a fresh subagent takes the Task over at once, with the same contract and saved checkout,
        // and starts with its own retries. ADR-374: a model that already failed it is a warning, not a
        // refusal.
        const agentId = spawnSubagentId(profileId, "takeover", workItemId, sourceId);
        const receipts = await this.dependencies.actions(project, sourceId, [{ ...contract, clientRef: "takeover", action: "handover", workItemId,
          expectedVersion: expectedVersion as number, agentId, kind: state.kind, taskAction: contract.action, reason }]);
        const committed = receipts.some(receipt => receipt.status === "committed");
        if (committed && warning !== undefined) this.#recoveryWarning(project, workItemId, "handover", authority.correlationId);
        const current = await this.dependencies.workItems.read(workItemId, workAuthority).catch(() => undefined);
        return managerToolJson({ status: committed ? "recorded" : "rejected",
          workItemId, owner: agentId, receipts, execution: current ? await this.#execution(current) : { status: "unavailable" },
          ...(warning === undefined ? {} : { warning }),
          attention: "A fresh subagent from that profile now owns this Task and continues from its saved work. Start failures and Task updates are delivered automatically." });
      }
      const receipts = await this.dependencies.actions(project, sourceId, [{ ...retryContract, clientRef: "retry", action: "handover", workItemId,
        expectedVersion: expectedVersion as number, agentId: owner.id, kind: state.kind, taskAction: contract.action, reason }]);
      // Optional post-commit observation cannot turn a committed retry into a failed command.
      const current = await this.dependencies.workItems.read(workItemId, workAuthority).catch(() => undefined);
      return managerToolJson({ status: receipts.some(receipt => receipt.status === "committed") ? "recorded" : "rejected",
        workItemId, receipts, execution: current ? await this.#execution(current) : { status: "unavailable" },
        attention: current?.lifecycle === "CLAIMED"
          ? "This Task never started; it starts now if the Tasks it depends on allow. Start failures and Task updates are delivered automatically."
          : "A committed retry schedules this same Task; it does not prove execution started. Start failures and Task updates are delivered automatically." });
    }
    if (command === "accept_work") {
      if (state.kind !== "epic" && state.kind !== "feature" && !["VERIFYING", "CLOSED", "CANCELLED"].includes(state.lifecycle)) throw managerToolFailure("MANAGER_TOOL_SUBMISSION_REQUIRED");
      const reason = managerToolText(args.reason, "reason");
      // ADR-300: accepting a submitted result first merges its changes into the project branch.
      // A blocked merge closes nothing, so the Agent can still send the result back.
      const merge = state.lifecycle === "VERIFYING" && expectedVersion === state.version
        ? await this.dependencies.mergeResult?.(project, state) : undefined;
      // ADR-344: the project's checks are still running on this result.
      if (merge?.status === "waiting") {
        this.dependencies.acceptAfterChecks?.(project, sourceId, { workItemId, expectedVersion: expectedVersion as number,
          candidateId: merge.candidateId, reason });
        return managerToolJson({ status: "waiting", workItemId, reasonCode: "MANAGER_TOOL_CHECKS_RUNNING", merge,
          attention: "The project's checks are still running on this result. Your acceptance is kept: the result merges and its Task closes when they pass. If one fails you are told." });
      }
      if (merge?.status === "blocked") {
        return managerToolJson({ status: "rejected", workItemId, reasonCode: "MANAGER_TOOL_MERGE_BLOCKED", merge,
          attention: managerMergeRepairGuidance(merge, workItemId) });
      }
      if (merge !== undefined) await authority.validate();
      const receipts = await this.dependencies.actions(project, sourceId, [{ clientRef: "accept", action: "close", workItemId,
        expectedVersion: expectedVersion as number, downstreamAcknowledged: true, reason }]);
      return managerToolJson({ status: "recorded", receipts, ...(merge?.status === "merged" ? { merge } : {}) });
    }
    // ADR-291: one batched review round: reopen a submitted result for the same subagent with the Agent's findings.
    if (command === "request_changes") {
      const contract = state.executionContract;
      const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
      if (state.lifecycle !== "VERIFYING" || expectedVersion !== state.version) throw managerToolFailure("MANAGER_TOOL_REVIEW_NOT_PENDING", 409);
      if (!contract || owner?.kind !== "agent" || state.kind === "feature" || state.kind === "epic") throw managerToolFailure("MANAGER_TOOL_TASK_OWNER_UNAVAILABLE");
      const paths = retryOwnedPaths(args.paths);
      if (paths !== undefined && contract.git === undefined) throw managerToolFailure("MANAGER_TOOL_RETRY_PATHS_REQUIRE_GIT");
      // The Agent may include a complete corrected scope with its findings; preflight
      // still observes the submitted contract, before renewing the same owner's grant.
      const reviewContract = paths === undefined ? contract : { ...contract, git: { ...contract.git!, ownedPaths: paths } };
      const findings = args.findings;
      if (!Array.isArray(findings) || findings.length === 0 || findings.length > 16) throw managerToolFailure("MANAGER_TOOL_FINDINGS_INVALID");
      const listed = findings.map(finding => managerToolText(finding, "findings", 2000));
      const acceptanceCriteria = [...listed.map(finding => `${AGENT_REVIEW_FINDING_PREFIX}${finding}`),
        ...contract.acceptanceCriteria.filter(criterion => !criterion.startsWith(AGENT_REVIEW_FINDING_PREFIX))].slice(0, 64);
      const reason = managerToolText(args.reason ?? "Agent review requested changes.", "reason");
      await authority.validate();
      if (paths !== undefined) await this.#assertRetryWriterPaths(state, paths);
      const decision = this.#executionDecision(project, state);
      if (decision) return decision;
      // Review repair must reconcile the exact submitted generation before findings change its contract or ownership.
      try { await this.dependencies.prepareRetry(project, state); }
      catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "TASK_RETRY_ATTEMPT_STILL_RUNNING") {
          // ADR-382: the findings wait in the subagent's inbox and reach it when its turn ends.
          const queued = options.afterTurn === true ? undefined : this.#queueBehindTurn(project, state, owner.id, "request_changes", args, sourceId, turn);
          if (queued !== undefined) return queued;
          throw managerToolFailure(code, 409, "The subagent's turn is still running, so nothing changed. When execution has ended, resend your findings with a fresh requestId and the Task's current version.");
        }
        if (isTaskRetryPreflightRejection(code)) throw retryPreflightFailure(code);
        throw error;
      }
      if (paths !== undefined) await this.#assertRetryWriterPaths(state, paths);
      await authority.validate();
      const deferred = this.#executionDecision(project, state);
      if (deferred) return deferred;
      const receipts = await this.dependencies.actions(project, sourceId, [
        { clientRef: "review-changes", action: "requestChanges", workItemId, expectedVersion: state.version,
          affectedCheckKeys: [...new Set(state.checks.map(({ key }) => key))], reason },
        { ...reviewContract, acceptanceCriteria, clientRef: "review-handover", action: "handover", workItemId, expectedVersion: state.version + 1,
          agentId: owner.id, kind: state.kind, taskAction: contract.action, reason },
      ]);
      // ADR-385: only a Task that asked for review comes back to the Agent; any other next submission settles on its own.
      const reviewed = state.kind === "approval" || (await this.dependencies.jira.automatedWorkGroups({ tenantId: authority.tenantId, projectId: project.id }))
        .some(group => group.manualWorkItemIds.includes(state.id));
      return managerToolJson({ status: receipts.every(receipt => receipt.status === "committed") ? "recorded" : "rejected", workItemId, receipts,
        attention: reviewed ? "The same subagent continues this Task with your findings; its next submission comes back for review."
          : "The same subagent continues this Task with your findings; its next submission merges and closes on its own." });
    }
    // Exact version validation happens in each durable command, including replay after an interrupted HTTP reply.
    if (command === "stop_work") {
      if (args.effectsReconciled !== true) throw managerToolFailure("MANAGER_TOOL_EFFECTS_RECONCILIATION_REQUIRED");
      await authority.validate();
      const receipts = await this.dependencies.actions(project, sourceId, [{ clientRef: "stop", action: "cancel", workItemId,
        expectedVersion: expectedVersion as number, effectsReconciled: true, reason: managerToolText(args.reason, "reason") }]);
      const cancelled = await this.dependencies.workItems.read(workItemId, workAuthority);
      // ADR-373: a stopped Task's subagent stops too, so a stuck turn does not keep its slot. The cancelled Task is no
      // longer current, so the interrupted turn's outcome changes nothing and wakes no one.
      const interruptedTurns = cancelled?.lifecycle === "CANCELLED"
        ? await this.dependencies.interruptTask?.(project, workItemId, sourceId).catch(() => 0) ?? 0 : 0;
      // ADR-373: Tasks that waited for this one can no longer start; name them so the Agent decides about them now.
      const stranded = cancelled?.lifecycle === "CANCELLED" ? await this.#waitingDependents(project.id, workItemId) : [];
      const outcome = { ...(interruptedTurns > 0 ? { interruptedTurns } : {}), ...(stranded.length === 0 ? {} : { strandedDependents: stranded,
        attention: "The Tasks in strandedDependents waited for this one and cannot start now. restart_work each to file it again without it, or stop_work it." }) };
      if (receipts.some(receipt => receipt.status === "committed") && cancelled?.lifecycle === "CANCELLED" && cancelled.kind !== "feature" && cancelled.kind !== "epic") {
        await authority.validate();
        const settlement = await this.dependencies.actions(project, sourceId, [{ clientRef: "settle-cancelled", action: "close", workItemId,
          expectedVersion: cancelled.version, downstreamAcknowledged: true, reason: managerToolText(args.reason, "reason") }]);
        return managerToolJson({ status: "recorded", receipts, settlement, ...outcome });
      }
      return managerToolJson({ status: "recorded", receipts, ...outcome });
    }
    if (command !== "respond_to_agent") throw managerToolFailure("MANAGER_TOOL_UNKNOWN");
    const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
    if (owner?.kind !== "agent") throw managerToolFailure("MANAGER_TOOL_TASK_OWNER_UNAVAILABLE");
    if (state.executionContract?.humanDirection) throw managerToolFailure("MANAGER_TOOL_HUMAN_DIRECTION_REQUIRED", 403);
    await authority.validate();
    // A response can wake the same subagent just as a retry would. Preserve reconciliation of an earlier receipt.
    const decision = expectedVersion === state.version && this.#executionDecision(project, state);
    if (decision) return decision;
    const messageId = await this.dependencies.respond(project, sourceId, managerToolText(args.message, "message", 12000),
      { clientRef: "response", agentId: owner.id, workItemId, expectedVersion: expectedVersion as number });
    return { status: "committed", messageId, workItemId };
  }

  /** ADR-382: hand a decision for a subagent whose turn still runs to its inbox; undefined where no inbox is composed. */
  #queueBehindTurn(project: RegisteredProject, state: WorkItemState, agentId: string, command: QueuedAgentDecision["command"],
    args: Record<string, unknown>, sourceId: string, turn: ManagerContextBridgeTurn): JsonObject | undefined {
    if (this.dependencies.queueBehindTurn === undefined) return undefined;
    const submissionId = state.submissions.at(-1)?.id;
    this.dependencies.queueBehindTurn(project, { projectId: project.id, agentId, workItemId: state.id, sourceId, command, arguments: args,
      generation: state.assignmentGeneration, ...(submissionId === undefined ? {} : { submissionId }), sourceMessageId: turn.sourceMessageId });
    return managerToolJson({ status: "queued", workItemId: state.id, agentId, generation: state.assignmentGeneration,
      ...(submissionId === undefined ? {} : { submissionId }),
      attention: "The subagent's turn is still running, so your decision waits in its inbox and applies when that turn ends, with the "
        + "same checks. Do not send it again. If it cannot apply then, a receipt with the reason wakes you." });
  }

  /**
   * ADR-382: apply a decision the Agent made while its subagent's turn ran, now that the turn ended, through the same checks and
   * durable commands as an immediate one. It applies only to the assignment generation and the latest submission it was made
   * for; other changes since do not stop it (ADR-380). `busy`: another turn of the subagent started first, so it waits again.
   */
  async applyQueuedDecision(authority: ManagerGitUpstreamAuthority, turn: ManagerContextBridgeTurn,
    decision: QueuedAgentDecision): Promise<SubagentDecisionApplication> {
    const project = await this.dependencies.project(authority.projectId);
    const state = await this.dependencies.workItems.read(decision.workItemId, this.dependencies.authority(project, decision.sourceId));
    if (state === undefined || state.projectId !== project.id || state.assignmentGeneration !== decision.generation ||
        state.submissions.at(-1)?.id !== decision.submissionId) {
      throw managerToolFailure("MANAGER_TOOL_QUEUED_DECISION_SUPERSEDED", 409, QUEUED_DECISION_SUPERSEDED);
    }
    let result: JsonObject;
    try {
      result = await this.execute(authority, turn, decision.command, { ...decision.arguments, expectedVersion: state.version },
        decision.sourceId, { afterTurn: true });
    } catch (error) {
      if ((error as { orchestraReasonCode?: unknown }).orchestraReasonCode === "TASK_RETRY_ATTEMPT_STILL_RUNNING") return "busy";
      throw error;
    }
    // A queued decision cannot bypass a new sign-in or usage hold. Preserve its typed reason in the receipt.
    const code = result["reasonCode"];
    if (typeof code === "string" && (code === "TASK_PROVIDER_LIMIT_WAIT" || executionHoldKind(code) !== undefined)) {
      throw managerToolFailure(code, 409, String(result["attention"]));
    }
    if (result["status"] === "rejected") {
      const receipts = Array.isArray(result["receipts"]) ? result["receipts"] as unknown as readonly ManagerCommandReceipt[] : [];
      const refused = receipts.find(receipt => receipt.status === "rejected");
      throw managerToolFailure(refused?.reasonCode ?? "MANAGER_TOOL_QUEUED_DECISION_REJECTED", 409, refused?.reason);
    }
    return "applied";
  }

  /** Compare current sibling custody before and after preflight; hard ordering may traverse completed or read-only Tasks. */
  async #assertRetryWriterPaths(state: WorkItemState, paths: readonly string[]): Promise<void> {
    const git = state.executionContract!.git!;
    if (git.sharedCheckout === undefined || (state.executionContract!.artifactPolicy !== "workspaceChanges" && git.targetRef === undefined)) return;
    const jira = await this.dependencies.taskList(state.projectId);
    if (jira.truncated) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_CONTEXT_UNAVAILABLE", 409);
    const dependencies = new Map(jira.items.map(item => [item.id, item.dependencyWorkItemIds]));
    dependencies.set(state.id, state.links.filter(link => link.kind === "depends_on" && link.hard).map(link => link.targetId));
    const reaches = (from: string, to: string): boolean => {
      const pending = [from], seen = new Set<string>();
      while (pending.length) {
        const id = pending.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const dependency of dependencies.get(id) ?? []) {
          if (dependency === to) return true;
          pending.push(dependency);
        }
      }
      return false;
    };
    for (const sibling of jira.items) {
      const other = sibling.executionContract;
      if (sibling.id === state.id || ["CLOSED", "CANCELLED"].includes(sibling.state) || other?.git?.sharedCheckout !== git.sharedCheckout ||
          (other.artifactPolicy !== "workspaceChanges" && other.git.targetRef === undefined)) continue;
      // A dependency does not revoke a previously admitted writer after its prerequisite returns for repair (ADR-356).
      if (sibling.state !== "IN_PROGRESS" && (reaches(state.id, sibling.id) || reaches(sibling.id, state.id))) continue;
      const owned = other.git.ownedPaths;
      if (owned === undefined) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_REQUIRED");
      if (paths.some(path => owned.some(otherPath => ownedPathsOverlap(path, otherPath)))) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_OVERLAP", 409,
        "The proposed paths overlap another open writer in this checkout. Choose separate parallel paths. A replacement needs a deliberate saved-work and dependency plan; cancelling this Task does not satisfy its dependents.");
    }
  }
}

/** Reissue only the existing local writable non-publishing work grant, before preflight or ledger effects. */
function validateHistoryPolicyPlacement(git: TaskGitContract, placement: {
  readonly action?: string; readonly artifactPolicy?: string; readonly remoteExecution?: unknown;
}): void {
  if (placement.action !== "work" || !["workspaceChanges", "projectOutput"].includes(placement.artifactPolicy ?? "") ||
      placement.remoteExecution !== undefined) throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID");
  try { validateTaskGitContract(git, placement); }
  catch { throw managerToolFailure("MANAGER_TOOL_HISTORY_POLICY_INVALID"); }
}

/** Keep retry path syntax and duplicate handling identical to authored delegation paths. */
function retryOwnedPaths(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_OWNED_PATHS || !value.every(isOwnedPath)) {
    throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_INVALID");
  }
  return [...new Set(value as string[])];
}

/** Two to six distinct short choices, or none for a written answer (ADR-323). */
function managerQuestionChoices(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  const invalid = () => managerToolFailure("MANAGER_TOOL_CHOICES_INVALID", 400,
    `Give two to six distinct choices of at most ${MAX_MANAGER_QUESTION_CHOICE_CHARS} characters, or leave choices out for a written answer.`);
  if (!Array.isArray(value) || value.length < 2 || value.length > 6) throw invalid();
  const choices = value.map((choice) => {
    if (typeof choice !== "string" || !choice.trim() || choice.trim().length > MAX_MANAGER_QUESTION_CHOICE_CHARS || choice.includes("\0")) throw invalid();
    return choice.trim();
  });
  if (new Set(choices.map((choice) => choice.toLowerCase())).size !== choices.length) throw invalid();
  return choices;
}

/** ADR-359: while one phase waits for the human, the other active phases outside review keep taking work. */
function keepWorking(state: ProjectPlanState, submitted: string): string {
  const others = projectPlanActiveStageIds(state).filter(id => id !== submitted && projectPlanStageReview(state, id) === undefined);
  return others.length === 0 ? "" : `; ${others.map(id => projectPlanPhaseLabel(state, id)).join(", ")} ${others.length === 1 ? "keeps" : "keep"} taking work`;
}

/**
 * ADR-350: what the review shows the human from the phase's browser tests, so the Agent's own
 * criteria notes stay honest. Empty when the phase's Tasks reported none.
 */
function browserChecksLine(items: readonly ProjectJiraItem[], stageId: string): string {
  const checks = projectPlanBrowserChecks(items, stageId);
  if (checks.length === 0) return "";
  const notPassed = checks.filter(({ outcome }) => outcome !== "passed");
  const named = notPassed.slice(0, 5).map(({ name, outcome }) => `${name.slice(0, 80)} (${outcome})`).join("; ");
  return ` The review shows the human ${checks.length} browser check${checks.length === 1 ? "" : "s"} from this phase's Tasks, with their screenshots: ${
    notPassed.length === 0 ? "all passed." : `${notPassed.length} did not pass: ${named}${notPassed.length > 5 ? "; …" : ""}.`}`;
}

/** A short view of an edited plan: its version, phases and their task ids, and what waits on the human. */
function planSummary(plan: ProjectPlanState, items: readonly ProjectJiraItem[], mode?: "oneShot" | "guided") {
  return { version: plan.version, activeStageId: plan.activeStageId ?? null, activeStageIds: projectPlanActiveStageIds(plan), accepted: plan.acceptedAt !== undefined,
    phases: plan.stages.map((stage, index) => ({ phase: index, id: stage.id, title: stage.title,
      status: projectPlanStageStatus(plan, stage.id), tasks: stage.tasks.map(({ id }) => id) })),
    waitingOnYou: projectPlanWaitingOnYou(plan, items, mode) };
}

/** Projects a bounded work summary with the active owner and explicit omitted dependency count. */
function summarizeWork(state: WorkItemState | undefined) {
  if (state === undefined) return undefined;
  const title = state.titleRef.replace(/^title:/u, "");
  const dependencies = state.links.filter(link => link.kind === "depends_on" && link.hard).map(link => link.targetId);
  return { id: state.id, version: state.version, title: title.slice(0, 160), titleTruncated: title.length > 160,
    kind: state.kind, state: state.lifecycle, waitKind: state.waitKind, owner: state.assignments.findLast(assignment => assignment.active)?.owner.id,
    waitReason: state.waitReasonRef?.replace(/^(reason|takeover@[^:]*):/u, "").slice(0, 240),
    // ADR-319: a takeover the Agent asked for, still waiting on the human's answer.
    ...(taskTakeoverRequest(state) === undefined ? {} : { takeoverRequestedFor: taskTakeoverRequest(state)!.profileId }),
    parentId: state.parentId, dependencies: dependencies.slice(0, 20), omittedDependencies: Math.max(0, dependencies.length - 20) };
}

/**
 * ADR-284: Tasks that change the repository and can run at the same time must each name
 * the paths they own, and those paths must not overlap. Tasks ordered by dependsOn never
 * run together, so they may share paths.
 */
function assertParallelWriterPaths(features: readonly { readonly clientRef: string; readonly dependsOn?: readonly string[] | undefined;
  readonly artifactPolicy?: string | undefined; readonly git?: { readonly ownedPaths?: readonly string[] | undefined;
    readonly targetRef?: string | undefined } | undefined }[]): void {
  // Source writers change or publish repository files; managed Output and findings are not source writes.
  const writers = features.filter(feature => feature.git !== undefined &&
    (feature.artifactPolicy === "workspaceChanges" || feature.git.targetRef !== undefined));
  const byRef = new Map(features.map(feature => [feature.clientRef, feature]));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    (byRef.get(from)?.dependsOn ?? []).some(ref => ref === to || (!seen.has(ref) && (seen.add(ref), reaches(ref, to, seen))));
  for (let i = 0; i < writers.length; i++) {
    for (let j = i + 1; j < writers.length; j++) {
      const [left, right] = [writers[i]!, writers[j]!];
      if (reaches(left.clientRef, right.clientRef) || reaches(right.clientRef, left.clientRef)) continue;
      const a = left.git!.ownedPaths, b = right.git!.ownedPaths;
      if (a === undefined || b === undefined) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_REQUIRED");
      if (a.some(path => b.some(other => ownedPathsOverlap(path, other)))) throw managerToolFailure("MANAGER_TOOL_OWNED_PATHS_OVERLAP");
    }
  }
}

/**
 * ADR-385: the one fix of a request the Agent filed. It joins that request's plan phase; a request has at
 * most one fix, and a fix has none of its own.
 */
function fixDecision<Decision extends { readonly stageId?: string; readonly fixOf?: string }>(decision: Decision,
  items: readonly ProjectJiraWorkListItem[], fixes: string): Decision {
  const reviewed = items.find(item => item.request?.requestId === fixes)?.request;
  if (reviewed === undefined) {
    throw managerToolFailure("MANAGER_TOOL_FIX_REQUEST_NOT_FOUND", 404,
      "fixes names the requestId of a request you filed in this project, as settledRequests lists it. Nothing was changed.");
  }
  if (reviewed.fixOf !== undefined) {
    throw managerToolFailure("MANAGER_TOOL_FIX_EXISTS", 409, `Request ${fixes} is the fix of request ${reviewed.fixOf}, and a fix gets no review or fix of its own. `
      + "Tell the human the outcome; file anything more they ask for as new work, without fixes. Nothing was changed.");
  }
  // A restarted fix has a copy; name the one still open, if any.
  const filed = items.filter(item => item.request?.fixOf === fixes);
  const fix = (filed.find(item => item.state !== "CLOSED" && item.state !== "CANCELLED") ?? filed.at(-1))?.request;
  if (fix !== undefined) {
    throw managerToolFailure("MANAGER_TOOL_FIX_EXISTS", 409, `Request ${fixes} already has its one fix, request ${fix.requestId}. `
      + "If its Task failed, recover it with retry_work or restart_work; otherwise tell the human what is left, and file anything more they ask for as new work, without fixes. Nothing was changed.");
  }
  if (decision.stageId !== undefined && decision.stageId !== reviewed.stageId) throw managerToolFailure("MANAGER_TOOL_FIX_INVALID", 400, FIX_INVALID_GUIDANCE);
  return { ...decision, fixOf: fixes, ...(reviewed.stageId === undefined ? {} : { stageId: reviewed.stageId }) };
}
