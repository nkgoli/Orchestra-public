/** Sidecar composition root: wires durable project state, authority, execution/recovery owners, read models and authenticated loopback HTTP/SSE routes. */
import { BUNDLED_MCP_CREATION_SERVERS, MCP_COMPONENTS, bundledMcpSettings } from "@orchestra/schemas/wire/mcp";
import { isDeepStrictEqual } from "node:util";
import { availableParallelism, freemem } from "node:os";
import type { WorkPressure } from "./work-pressure.js";

import { ProjectStartupRecovery, startupTaskDiagnostic } from "./project-startup-recovery.js";
import { latestConversationMessageId, latestHumanMessageId, managerReplyReconciliationSourceId } from "./manager-reply-reconciliation.js";
import { createProjectPlanDecisions } from "./project-plan-decisions.js";
import { createTaskTakeoverDecisions } from "./task-takeover-decisions.js";
import { createResearchRuns } from "./research-runs.js";
import { createAgentQuestionAnswers } from "./agent-question-answers.js";
import { createHumanWaitDefaults } from "./human-wait-defaults.js";
import { ProjectPlanService, ProjectPlanCommandService, projectPlanFailureCode, PROJECT_PLAN_STAGE_APPROVAL_KIND, projectPlanAggregateId, projectPlanReviewDesignNames,
  projectWorkFlow, projectWorkPlan } from "../../application/index.js";
import { ProjectArtifactCatalog, citedProjectInputIds, projectArtifactEntries, projectArtifactInputs, projectArtifactOverview, projectDesignSummaries, submittedMediaPath, type CollaborationAuthority,
  type ProjectArtifactMedia, type ProjectArtifactType } from "../../application/index.js";
import { ProjectDiagramService, citedDiagramNames, hasProjectDiagramDocument, projectDiagramOutline, projectDiagramSummary, projectDiagramView,
  taskDiagramOutlines } from "../../application/index.js";
import { projectDecisionInbox } from "./decision-inbox.js";
import { projectPlanOpenYouTasks, PROJECT_PLAN_AGGREGATE_TYPE, ProjectPlanError, blankProjectPlan, latestProjectPlan, projectPlanReviews, projectPlaybookCatalog, latestProjectDiagrams,
  MAX_PUBLIC_PROCESS_NOTE_CHARS, humanWaitDeadlines, latestJourneyMode, latestJourneyKind, projectHumanWaits } from "../../domain/index.js";
import { registerProjectPlanRoutes, registerProjectDiagramRoutes } from "../../transport/index.js";
import { ProjectDesignService, hasProjectDesignDocument, projectDesignEditReply, projectDesignFocusForAgent, projectDesignFocusNote, projectDesignOutline, projectDesignReadView,
  projectPreviewFocusForAgent, projectPreviewFocusNote, PreviewSnapshotService,
  projectDesignSummary, projectDesignTemplatesView, projectDesignThemesView, projectDesignTokensRead, projectDesignView, taskProjectDesignContext, taskCreativeContext, taskToolGuide,
  type ProjectDesignImageSource } from "../../application/index.js";
import { ProjectDesignError, latestProjectDesigns, parseProjectDesignDocument, parseProjectDesignName, projectDesignHasFocus, projectDesignImageAddress,
  projectDesignTemplateDocument, projectDesignWarnings, type ProjectDesignState } from "../../domain/index.js";
import { registerArtifactReviewRoutes, registerProjectArtifactRoutes, registerProjectDesignRoutes } from "../../transport/index.js";
import { dependencyOutput, VerifiedGameBuilds, ArtifactReviewService, availableReviewAssets, pendingAssetCount, planNeedsAssetReview, readArtifactReviews, REVIEW_AGGREGATE, reviewedAssetInput, reviewFailure } from "../../application/index.js";
import { ONE_SHOT_IDLE_PREFIX, oneShotIdleSource } from "../../application/index.js";
import { LimitSettingsService, RemoteChatAccessService } from "../../application/index.js";
import { registerLimitSettingsRoutes, registerRemoteChatAccessRoutes } from "../../transport/index.js";
import { readLimitsFile } from "../../infrastructure/index.js";
import { isHumanSessionIdentity, isOpeningBuild, limitAmount, wakeUpSessionKind, type AdjustableLimitsPort, type AgentTaskBinding,
  type LimitsFileReading } from "../../domain/index.js";
import { ProviderSessionWaits, TaskActivationOwner, ManagerTurnOwner, HumanCommandOwner, ConsultantResponseOwner, SubagentTurnSlots, type QueuedManagerTurn, CockpitReadModels,
  isManagerSignInHold, isTransientManagerTurnFailure, managerTurnContinuationDelayMs, projectIntelligence, taskDurationHistory, taskPlanningHolds, renderQuickStatus, supersededManagerTurnFailures, turnAnswersHuman, managerTurnSessionKind,
  assertManagerSessionCommand, steeredInputBelongsToTurn } from "../../application/index.js";
import { HumanAgentInputOwner, ProjectSettlementQueue, SubagentInbox, queuedAgentDecisions, type QueuedAgentDecision } from "../../application/index.js";
import { TaskCheckoutMaintenance, validateTaskCheckoutMaintenanceGuards, candidateTaskCheckouts, pendingTaskCheckoutReferences } from "../../application/index.js";
import { humanTaskRetryAction, humanTaskRetryCapability, parseHumanTaskRetry, taskRetryObservations, type HumanTaskRetryDecision, humanOperatorRetryAction, parseHumanOperatorRetry, type HumanOperatorRetryDecision } from "../../application/index.js";
import { operatorAuthorityDigest } from "../../infrastructure/index.js";
import { ResearchRunService, researchRunCards, researchRunGate, researchTaskContext, withResearchRuns } from "../../application/index.js";
import { projectCodeOrigin, projectSourceKind } from "../../application/index.js";
import { DEFAULT_ENGINEERING_STANDARDS, latestResearchRuns } from "../../domain/index.js";
import { boundCockpitProjection, isClosedCockpitWork, lazyCockpitWork, type CockpitTrim } from "./cockpit-lazy-load.js";
import { registerResearchRunRoutes } from "../../transport/index.js";
import { TaskRecoveryCoordinator, ProjectBudgetService, TaskTokenBudgetService, UsageTelemetryService, buildTaskUsage, taskRecoveryHistory, keptCheckAcceptances, type KeptCheckAcceptance, buildUsageDashboard, withTaskTokenBudget, usagePreviousRange, usageRangeSince, usageAttributionTasks, projectReviewSpend, type UsageProviderAccount, type UsageTaskTitles } from "../../application/index.js";
import { COCKPIT_DETAIL_VIEWS, type CockpitDetailView } from "@orchestra/schemas/wire/views";
import { executionFailureOf, executionHoldKind, preservesRetryAllowance, requiresProviderSignIn, executionFailureReason, executionFailureRetryable, type ExecutionFailure } from "../../ports/index.js";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { projectCockpitProjection, projectTaskDetail } from "@orchestra/schemas/wire/project";
import { parseStatusAnswer } from "@orchestra/schemas/wire/status-answer";
import { registerHumanProjectCommandRoutes } from "../../transport/index.js";
import { AgentExecutionControlService } from "../../application/index.js";
import { ProjectOutputService, readProjectOutputSelection, isManagerMcpRead, CandidateMergeService, ProjectReadContextBridgeService, TaskResultMergeService, TaskResultMergeBlockedError, managerMergeRepairGuidance, TaskDependencyEndedError, TaskRestartService, moveWaitingTasks, projectResetNote, TASK_RESTART_STOP_POLLS, TASK_RESTART_STOP_POLL_MS, type ProjectResetResult, RequestUndoService, type RequestUndoRecord, ProjectCheckService, ProjectAgentToolService } from "../../application/index.js";
import type { TaskResultMergeOutcome } from "../../application/index.js";
import { McpConnectionService } from "../../application/index.js";
import { HttpMcpClient, HttpMcpGateway, reviewedVideoInputs, sceneImageInputs } from "../../infrastructure/index.js";
import { registerMcpConnectionRoutes, registerMcpAgentRoutes } from "../../transport/index.js";
import { McpProjectBindings } from "./mcp-project-bindings.js";
import { managerContextOverview, managerReviewWorkItemIds, managerSelfRecoveryEpisode, bindProjectMemoryCandidates } from "../../application/index.js";
import { parseManagerTurnDecision } from "../../infrastructure/index.js";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import { FileProjectEvidenceStore, FileProjectReportStore } from "../../infrastructure/index.js";
import { FileProjectDesignImageStore } from "../../infrastructure/index.js";
import { ProjectDesignImageService } from "../../application/index.js";
import { FileContextSigningTrust, measureProjectStorage, LocalProjectArchiveFiles, LocalProjectArchiveSelections, ProjectArchiveService, type ProjectArchiveBlocker } from "../../infrastructure/index.js";
import { registerProjectArchiveRoutes } from "../../transport/index.js";
import process from "node:process";
import { v5 as uuidv5 } from "uuid";
import { TaskCollaborationService, projectTechnicalCollaboration, projectChatrooms, chatroomSubmissionAttention } from "../../application/index.js";
import { registerTaskCollaborationRoutes, registerTaskHelperRoutes } from "../../transport/index.js";
import { parseLibraryItems } from "@orchestra/schemas/wire/project-library";
import { ProjectLibrary, ProjectToolApproval, readTaskExecution, TaskHelpers } from "../../application/index.js";
import { registerManagerMcpRoutes } from "../../transport/index.js";
import { ManagerMcpService, ManagerMcpController, isTaskRetryPreflightRejection, isTaskRepairPreflightRejection, managerToolFailure, managerToolText, managerFailureSection, type ManagerContextSection, ManagedTaskLifecycleService, ManagedTaskActivationService, dependencyStartGit, dependencyCandidateId, TaskDependencyGitError } from "../../application/index.js";
import { isLaunchableRuntimeKind, localModelEndpointKey, taskTokenBudgetContinueAssignmentId } from "../../domain/index.js";
import { ACP_RUNTIME_BACKEND_ID, LocalTaskHelperWorkspace, OLLAMA_DEFAULT_BASE_URL } from "../../infrastructure/index.js";
import { ProjectWorkspaceService, createTaskGitUpstreamAuthority } from "../../application/index.js";
import { LocalProjectWorkspaceSelections } from "../../infrastructure/index.js";
import { registerProjectWorkspaceRoutes } from "../../transport/index.js";
import type { AgentBridgeTaskPacket, DependencyOutput, ProjectGitWorkspacePort, ProjectGitCommitCandidate, ManagerContextBridgeBinding } from "../../ports/index.js";
import { ProjectGitHubService, ProjectGitHubPublicationService } from "../../application/index.js";
import { ProjectGitHubError, mcpError, isMcpSkillCall } from "../../domain/index.js";
import { registerProjectGitHubRoutes, registerProjectGitHubPublicationRoutes, registerDesktopControlRoutes } from "../../transport/index.js";
import type { ProjectGitHubGatewayPort, ProjectGitHubPublicationGatewayPort } from "../../ports/index.js";

import {
  AgentPublicActivityService,
  ApprovalConflictError,
  ApprovalNotFoundError,
  ApprovalService,
  AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE,
  AgentBridgeService,
  ManagerContextBridgeService,
  AgentTaskContextReceiptService,
  ConsultantTaskService,
  ConsultantResponseDeliveryService,
  ManagerHierarchyCommandJournalService,
  flatTaskRequests,
  flatTaskRequestFor,
  CodingAgentTaskContextService,
  ManagerAttentionService,
  managerCommandReceiptNeedsDecision,
  managerCommandReceiptAttentionBatch,
  managerSubagentUpdateAttentionBatch,
  managerReviewFailureAttentionOwner,
  projectManagerAttention,
  restartRetiredNotices,
  ManagerRuntimeReadinessTransitions, type ReadyRuntimeRoute,
  CollaborationService,
  CollaborationServiceError,
  CommittedFeed,
  CommittedFeedSession,
  ProjectLeadContextReceiptService,
  ProjectMemoryInspectorProjectionService,
  ProjectLeadService,
  ProviderAccountService,
  ProviderCapabilityCenter,
  AgentSignInService,
  ProjectCorpusService,
  ProjectRegistryService,
  SnapshotService,
  StaffingService,
  StaffingSuggestionService,
  TaskWorkingSetCheckpointService,
  TaskWorkingSetContinuityService,
  WorkItemService,
  EventStoreWorkItemRelationshipAuthorizer,
  ManagerJiraCommandService,
  ManagerRequirementCommandService,
  ManagerPlanCommandService,
  ManagerAcceptedPlanCommandService,
  RequirementSetService,
  PlanVersionService,
  ConsultationService,
  ManagerConsultationCommandService,
  HumanChatCommandService,
  compileHumanTaskFollowup,
  humanTaskFollowupActions,
  createPollingFeedWaiter,
  createProjectionInvalidationHub,
  type ProjectionSnapshotPort,
  type RealtimeAccessPort,
  type RosterAssignment,
  type ManagerCommandReceipt,
  type ManagerAttentionState,
  type ManagerTurnFailure,
  type ManagerConsultantUpdate,
  type ManagerJiraPlanResult,
  type ManagerConsultationActivation,
  type RequirementAcceptancePreview,
  type RequirementImpactDraft,
  type ObservedCommunicationSource,
  buildProjectStatusView,
  renderManagerStatusAnswer,
  resolveManagerStatusAnswer,
  selectOrchestraObservedMemory,
  selectProjectMemory,
  isChannelCheckpointEvent,
  isChannelDeltaEvent,
  replayChannelEvents,
} from "../../application/index.js";
import {
  APPROVAL_EVENT_SCHEMA,
  ApprovalHashMismatchError,
  ApprovalInvariantError,
  actionHashPreimage,
  ChannelInvariantError,
  canonicalize,
  compileTaskReviewDigests,
  computeRequirementSemanticDiff,
  currentChecks,
  CONSULTATION_EVENT_SCHEMA,
  PLAN_VERSION_EVENT_SCHEMA,
  projectJira,
  projectJiraWorkList,
  readChannel,
  REQUIREMENT_SET_EVENT_SCHEMA,
  replayStaffingTransition,
  replayApproval,
  SelfApprovalError,
  WorkItemConflictError,
  WorkItemGateError,
  type ChannelAgentAttribution,
  type ChannelMessage,
  type ManagerReplyReconciliation,
  type WorkItemChannel,
  type ChannelManagerStatusAnswer,
  type ActorRef,
  type CommittedDomainEvent,
  type ApprovalState,
  type JsonObject,
  type CanonicalValue,
  type ConsultationRunState,
  type ConsultationResponse,
  type ContextCandidate,
  type ProjectJiraSource,
  type ProjectJiraProjection,
  type ProjectDeletionTombstone,
  type ProjectRegistryState,
  type RegisteredProject,
  type RequirementSetState,
  type RequirementSetVersion,
  type RequirementSemanticDiff,
  type PlanVersionState,
  type TransitionModel,
  type WorkItemState,
  type HumanTaskDirection,
  type HumanTaskFollowupEnvelope,
  type UsageTelemetryRecord,
  agentAssignableProfileIds, subagentsDoTheWork, waitsForReview, dependencySatisfied, isSubagentId, isTeamAgent, resolveSubagent, resolveTeamAgent, spawnSubagentId, subagentProfileId, teamAgentName,
  taskTakeoverReasonRef, taskTakeoverRequest, activeTasksByProfile, agentRestarts, taskRecoveryLimits, taskRecoveryStep,
} from "../../domain/index.js";
import {
  DeliveryPreviewSupervisor,
  prepareReviewPreview,
  DesktopControlSupervisor,
  DIAGNOSTIC_SCHEMA_VERSION,
  DiagnosticTraceReader,
  SupportBundleBuilder,
  SqliteCockpitProjectionStore,
  SqliteUsageTelemetryStore,
  EventStoreProjectLeadStore,
  FileProjectInputAttachmentStore,
  FileGeneratedChatImageStore,
  CompositeProjectCorpusSource,
  ProjectCorpusProjectionSource,
  ProjectCorpusWorkspaceSource,
  ProjectOutputFileReader,
  SqliteEventStore,
  UnavailableProviderAuthDriverRegistry,
  OpenRouterModelCatalog,
  OpenRouterUsageClient,
  saveGeneratedImage,
  readGeneratedImageReceipt,
  generateImageOnce,
  captureSelectedWorkspaceEvidence,
  BrowserCheckEvidenceKeeper,
  compileConsultantProjectBaseline,
  compileManagerProjectContinuity,
  assertManagerDecisionResponseCompatibility,
  createEncryptedFeedCursorCodec,
  isManagerCorrectableFailureReasonCode,
  managerTurnDecisionFailureDetail,
} from "../../infrastructure/index.js";
import {
  MANAGER_DECISION_FEEDBACK_REASON_CODES,
  ManagerSessionPreparationError,
} from "../../ports/index.js";
import type {
  AgentPublicActivityObserverPort,
  ManagedWorkExecutorPort,
  AgentAttemptControlPort,
  AgentBridgeProvisioningPort,
  ManagerContextBridgePort,
  ConsultationExecutorPort,
  CodingAgentReadinessPort,
  OwnMcpServersPort,
  ManagerConsultantResponse,
  ManagerJiraAction,
  ManagerPlanAction,
  ManagerProjectContext,
  ManagerTurnDecision,
  ManagerTurnPort,
  NodeWebPreviewRuntimePort,
  OperationalDiagnosticEvent,
  OperationalDiagnosticsPort,
  EventStorePort,
  CockpitCommandPort,
  ProjectInputAttachmentReference,
  ProjectInputAttachmentStorePort,
  GeneratedChatImageStorePort,
  ProviderAuthDriverPort,
  ProviderCapabilityPort,
  TaskWorkingSetContinuityPort,
} from "../../ports/index.js";
import {
  channelMessageIdForIdempotencyKey,
  postChannelMessageWithRetry,
} from "./channel-append.js";
import {
  buildHttpServer,
  createLocalSessionAuthenticator,
  listenLocal,
  registerCockpitRoutes,
  registerCollaborationRoutes,
  registerAgentBridgeRoutes,
  registerCodingAgentReadinessRoutes,
  registerOwnMcpServerRoutes,
  registerAgentExecutionControlRoutes,
  registerAgentAttemptControlRoutes,
  registerAgentInputControlRoutes,
  registerDiagnosticTraceRoutes,
  registerSupportBundleRoutes,
  registerDeliveryPreviewRoutes,
  registerHandshakeRoutes,
  registerServiceMaintenanceRoutes,
  registerProjectLeadRoutes,
  registerProjectInputAttachmentRoutes,
  registerChatImageRoutes,
  registerProjectEvidenceRoutes,
  registerProjectOutputRoutes,
  registerTaskWorkingSetAuditRoutes,
  registerUsageDashboardRoutes,
  registerTaskTokenBudgetRoutes,
  registerReliabilityRoutes,
  registerTaskDetailRoutes,
  registerStatusAnswerRoutes,
  registerTaskTakeoverRoutes,
  registerRequestUndoRoutes,
  registerProjectLibraryRoutes,
  registerProjectCheckRoutes,
  registerProjectAgentToolRoutes,
  registerAgentQuestionRoutes,
  registerToolPermissionRoutes,
  registerProjectRegistryRoutes,
  registerPlanReviewRoutes,
  registerProviderAccountRoutes,
  registerRequirementReviewRoutes,
  registerRealtimeRoutes,
  registerRemoteWorkerRoutes,
  registerStaffingRoutes,
  type RequestAuthenticator,
} from "../../transport/index.js";
import {
  latestProjectChannels,
  projectAgentLiveStreams,
  projectCurrentTaskActivities,
  projectTeamActivity,
  workItemActivityObservation,
  type WorkItemActivityObservation,
  projectAgentWorkNarratives,
  projectManagerRoomContext, projectCreativeSubjects,
  projectOpenAgentQuestions,
  projectRoomChannelId,
  projectRuntimeStreams,
  projectSubmissionMessageCoordinates,
  projectTaskOwnerReports,
  projectTaskUpdate,
  projectTeamConversations,
  projectGitChangeMessages,
} from "./project-room.js";
import { phaseReviewSource } from "./phase-review-source.js";
import { createReliabilityReader } from "./project-reliability.js";
import { gitCandidateResults, projectGitChangeProjection, requestGitCandidates, taskUndoImpact } from "./project-git-changes.js";
import {
  agentActivityProjection,
  activeAgentWorkProjection,
  enrichWithProjectRegistry,
  projectDashboardProjection,
  reconcileProjectShells,
  type AgentActivityProjectionInput,
} from "./project-registry-projection.js";
import { projectCanvasProjections } from "./project-canvas-projection.js";
import { projectDeliverySummary, projectOutputTaskIds, projectSubmittedOutputSummaries } from "./project-delivery-summary.js";
import { CockpitMemoryCommandPort } from "./cockpit-memory-command.js";

const TENANT_ID = "local";
const SUBJECT_ID = "local-user";
/** Tail page for the newest non-receipt feed position; sized to absorb a receipt burst. */
const CONTEXT_INVALIDATION_TAIL_PAGE = 256;
const PROJECT_ID = "welcome";
const AUTHORIZATION_GENERATION = "local-auth-1";
const SNAPSHOT_GENERATION = "local-snapshot-1";
const CONTRACT_VERSION = "1.0.0";
const SERVICE_VERSION = "0.0.1";
// ADR-327: the conversation's first page holds the human's chatHistoryPage messages (200 by default). Earlier pages the app
// asks for hold at most 200 messages, or the larger first page.
const MAX_CHAT_HISTORY_PAGE_SIZE = 200;
const MAX_CHAT_HISTORY_PAGE_BYTES = 1024 * 1024;
const PROJECT_ROOM_BOOTSTRAP_ACTOR_ID = "agent:project-room-bootstrap";
const INTERNAL_PROJECT_ROOM_AUTHOR_PREFIX = "agent:orchestra-";
const PROJECT_LEAD_ASSIGNMENT = {
  logicalAgentId: "agent:project-lead",
  assignmentId: "assignment:project-lead",
  assignmentGeneration: 1,
  responsibilityAssignmentId: "responsibility:project-lead",
  responsibilityGeneration: 1,
  roleVersion: "project-lead@1",
  grantGeneration: 1,
} as const;
const PROJECT_LEAD_ATTEMPT_ID = "attempt:project-lead:1";
const MANAGER_DECISION_FEEDBACK_CODES: ReadonlySet<string> = new Set(
  MANAGER_DECISION_FEEDBACK_REASON_CODES,
);

interface SelectedChannelHistory {
  readonly messages: readonly ChannelMessage[];
  readonly history: {
    readonly hasEarlier: boolean;
    readonly before?: string;
  };
}

/** Select messages before an exact cursor, bounded by count and approximate serialized bytes; retain a single oversized message so pagination can advance. */
export function selectChannelHistory(
  messages: readonly ChannelMessage[],
  before: string | undefined,
  limit: number,
  maximum: number = MAX_CHAT_HISTORY_PAGE_SIZE,
): SelectedChannelHistory {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Math.max(MAX_CHAT_HISTORY_PAGE_SIZE, maximum)) {
    throw Object.assign(new Error("COCKPIT_CHAT_HISTORY_LIMIT_INVALID"), {
      statusCode: 400,
    });
  }
  const end = before === undefined
    ? messages.length
    : messages.findIndex(({ messageId }) => messageId === before);
  if (end < 0) {
    throw Object.assign(new Error("COCKPIT_CHAT_HISTORY_CURSOR_INVALID"), {
      statusCode: 400,
    });
  }
  let start = end;
  let selectedBytes = 0;
  while (start > 0 && end - start < limit) {
    const candidate = messages[start - 1];
    if (candidate === undefined) break;
    const candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (selectedBytes > 0 && selectedBytes + candidateBytes > MAX_CHAT_HISTORY_PAGE_BYTES) {
      break;
    }
    selectedBytes += candidateBytes;
    start -= 1;
  }
  const selected = messages.slice(start, end);
  return {
    messages: selected,
    history: {
      hasEarlier: start > 0,
      ...(start > 0 && selected[0] !== undefined
        ? { before: selected[0].messageId }
        : {}),
    },
  };
}

/** Join committed messages with reply previews, typed human-command receipts and Manager failures, suppressing duplicate legacy intent presentations. */
function projectRoomEntries(
  project: RegisteredProject,
  channelId: string,
  messages: readonly ChannelMessage[],
  managerTurnFailures: readonly ManagerTurnFailure[],
  taskTitles: ReadonlyMap<string, string>,
  commandReceipts: readonly ManagerCommandReceipt[] = [],
  humanTaskIds: ReadonlySet<string> = new Set(),
  replySources: readonly ChannelMessage[] = messages,
  inputDeliveries: ReadonlyMap<string, import("@orchestra/schemas/wire").AgentInputDelivery> = new Map(),
): readonly JsonObject[] {
  const managerTurnFailureBySource = new Map(
    managerTurnFailures.map((failure) => [failure.sourceMessageId, failure]),
  );
  const sourcesById = new Map(replySources.map((message) => [message.messageId, message]));
  // Older clients persisted both an intent and its addressed delivery. Keep the
  // addressed message visible without changing either durable message or replay.
  const replySignature = (message: ChannelMessage) => JSON.stringify([message.humanDecisionRef, message.body, message.replyToMessageId]);
  const addressedHumanReplies = new Set(replySources.filter(message => message.authorKind === "human" &&
    message.tombstone === undefined && message.humanDecisionRef !== undefined &&
    (message.managerConsultantResponses?.length ?? 0) > 0).map(replySignature));
  return JSON.parse(JSON.stringify(messages.flatMap((message) => {
    if (message.managerReplyDraft !== undefined) return [];
    if (message.authorKind === "human" && message.tombstone === undefined && message.humanDecisionRef !== undefined &&
        !message.managerConsultantResponses?.length && addressedHumanReplies.has(replySignature(message))) return [];
    const humanReceipt = commandReceipts.filter((receipt) => (receipt.sourceId === message.messageId || receipt.sourceId === message.humanDecisionRef) && receipt.decisionAuthority === "human").at(-1);
    const presentation = registeredProjectAgentPresentation(project, message.authorId);
    const replyTo = message.tombstone === undefined ? message.replyToMessageId ?? message.humanCommand?.taskReference?.sourceMessageId : undefined;
    const original = replyTo === undefined ? undefined : sourcesById.get(replyTo);
    const originalAvailable = original !== undefined && original.managerReplyDraft === undefined && original.tombstone === undefined && original.deliveredMemberIds.includes(SUBJECT_ID) && !isInternalProjectRoomAuthor(original.authorId);
    const originalText = originalAvailable ? (original.consultantUpdate?.summary ?? original.body ?? "").replace(/\s+/gu, " ").trim() : "";
    const originalImage = originalAvailable ? original.attachments?.find(({ detectedMediaType }) => detectedMediaType.startsWith("image/")) : undefined;
    const replyPreview = replyTo === undefined ? undefined : originalAvailable ? { messageId: replyTo,
      senderName: original.authorKind === "human" ? "You" : registeredProjectAgentPresentation(project, original.authorId).displayName,
      committedAt: original.committedAt, excerpt: originalText.length > 240 ? `${originalText.slice(0, 240)}…` : originalText,
      ...(originalImage === undefined ? {} : { attachment: originalImage }) } : { messageId: replyTo, unavailable: true };
    const taskUpdate = projectTaskUpdate(message,
      taskTitles.get(message.consultantUpdate?.workItemId ?? ""), humanTaskIds.has(message.consultantUpdate?.workItemId ?? ""));
    const messageEntry = {
      kind: "message",
      eventId: `channel-message:${message.messageId}`,
      channelId,
      committedAt: message.committedAt,
      reconcilesProvisionalIds: [],
      messageId: message.messageId,
      ...(message.authorKind !== "human" || message.tombstone !== undefined || !inputDeliveries.has(message.messageId) ? {} : { agentInput: inputDeliveries.get(message.messageId) }),
      ...(replyPreview === undefined ? {} : { replyPreview }),
      ...(message.tombstone !== undefined || message.mentions === undefined ? {} : { mentions: message.mentions }),
      ...(message.tombstone !== undefined || message.design === undefined ? {} : { design: message.design }),
      ...(message.tombstone !== undefined || message.preview === undefined ? {} : { preview: message.preview }),
      // ADR-282: an Agent reply to subagents names them, so the conversation view can leave it to the dashboard.
      ...(message.humanCommand !== undefined ? { addressedAgentIds: message.humanCommand.agentIds } :
        message.humanDecisionRef === undefined && !message.managerConsultantResponses?.length ? {} :
          { addressedAgentIds: (message.managerConsultantResponses ?? []).map(({ agentId }) => agentId) }),
      ...(humanReceipt === undefined ? {} : { humanCommandReceipt: {
        status: humanReceipt.status, workItemId: humanReceipt.workItemId,
        ...(message.humanCommand === undefined
          ? message.humanDecisionRef !== undefined && message.managerConsultantResponses?.length ? { commandKind: "followup" } : {}
          : { commandKind: message.humanCommand.kind }),
        ...(humanReceipt.reasonCode === undefined ? {} : { reasonCode: humanReceipt.reasonCode }),
      } }),
      author: message.authorKind === "human"
        ? { kind: "human", displayName: "You" }
        : {
            kind: "agent",
            displayName: presentation.displayName,
            attribution: {
              logicalRole: presentation.logicalRole,
              logicalAgentId: message.authorId,
              attemptNumber: 1,
              executor: "Orchestra",
              executionLocation: "local",
              ...(message.agentAttribution === undefined
                ? {}
                : message.agentAttribution),
            },
          },
      body: message.tombstone === undefined
        ? message.body ?? "Message content is unavailable."
        : "Message removed by policy.",
      ...(taskUpdate === undefined ? {} : { taskUpdate }),
      ...(message.tombstone !== undefined || message.attachments === undefined
        ? {}
        : { attachments: message.attachments }),
    };
    const failure = managerTurnFailureBySource.get(message.messageId);
    return failure === undefined
      ? [messageEntry]
      : [
          messageEntry,
          {
            kind: "error",
            eventId: `manager-response-failure:${failure.attentionSourceId}`,
            channelId,
            committedAt: failure.failedAt,
            reconcilesProvisionalIds: [],
            stableCode: failure.reasonCode,
            summary: isManagerSignInHold(failure)
              ? `Your message is saved. Sign in for ${project.team.manager?.name ?? "Project Manager"} under Settings → Agents.` +
                (ManagerRuntimeReadinessTransitions.supportsSignIn(project.team.manager)
                  ? " Orchestra will recheck the account and continue automatically." : " Then select Retry now in All agents.")
              : requiresProviderSignIn(failure.reasonCode)
                ? "The Manager lost access during this earlier request. Orchestra kept the message without repeating its actions."
              : failure.continueAt !== undefined
                ? `${project.team.manager?.name ?? "Project Manager"} stopped before finishing this response. Orchestra continues it on its own shortly (retry ${failure.continuationAttemptsUsed ?? 1}).`
                : `${project.team.manager?.name ?? "Project Manager"} could not complete this response. Send a follow-up to retry.`,
          },
        ];
  }))) as JsonObject[];
}

/** Group and replay committed approval histories using their domain codec. */
function projectApprovals(
  events: readonly CommittedDomainEvent[],
): readonly ApprovalState[] {
  const histories = new Map<string, CommittedDomainEvent[]>();
  for (const event of events) {
    if (
      event.aggregate.type !== "approval" ||
      event.schema !== APPROVAL_EVENT_SCHEMA
    ) continue;
    const history = histories.get(event.aggregate.id) ?? [];
    history.push(event);
    histories.set(event.aggregate.id, history);
  }
  return [...histories.values()].map((history) => replayApproval(history));
}

/** Fold current work states while retaining assignment authorship, unchanged-overlay start times and each Task's filing request. */
export function projectJiraSources(
  events: readonly CommittedDomainEvent[],
): readonly ProjectJiraSource[] {
  const workItems = new Map<string, ProjectJiraSource>();
  for (const event of events) {
    if (
      event.aggregate.type !== "workItem" ||
      event.payload["type"] !== "orchestra.work-item.transitioned.v1"
    ) {
      continue;
    }
    const candidate = event.payload["state"];
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("MANAGER_JIRA_WORK_ITEM_INVALID");
    }
    const prior = workItems.get(event.aggregate.id);
    const state = candidate as unknown as WorkItemState;
    const action = event.payload["action"];
    const assignmentChanged =
      typeof action === "string" &&
      ["assign", "claim", "handover"].includes(action);
    workItems.set(event.aggregate.id, {
      state,
      ...(assignmentChanged
        ? { assignedBy: event.actor }
        : prior?.assignedBy === undefined
          ? {}
          : { assignedBy: prior.assignedBy }),
      ...(hasWorkItemOverlay(state)
        ? {
            overlayStartedAt:
              prior !== undefined && sameWorkItemOverlay(prior.state, state)
                ? prior.overlayStartedAt ?? event.occurredAt
                : event.occurredAt,
          }
        : {}),
    });
  }
  const requests = flatTaskRequests(events);
  return [...workItems.values()].map((source) => {
    const request = requests.get(source.state.id);
    return request === undefined ? source : { ...source, request: flatTaskRequestFor(request, source.state.planTask?.taskKey) };
  });
}

/** Identify explicit waits or blocked, at-risk and stale attention overlays. */
function hasWorkItemOverlay(state: WorkItemState): boolean {
  return state.waitKind !== "NONE" ||
    ["BLOCKED", "AT_RISK", "STALE"].includes(state.attention);
}

/** Compare wait kind, attention and reason reference to determine whether an overlay’s duration continues. */
function sameWorkItemOverlay(
  left: WorkItemState,
  right: WorkItemState,
): boolean {
  return left.waitKind === right.waitKind &&
    left.attention === right.attention &&
    left.waitReasonRef === right.waitReasonRef;
}

/** Retain each requirement aggregate’s latest committed state, ordered by its latest event in the supplied window. */
function projectRequirementSets(
  events: readonly CommittedDomainEvent[],
): readonly RequirementSetState[] {
  const latest = new Map<string, { readonly index: number; readonly state: RequirementSetState }>();
  events.forEach((event, index) => {
    if (
      event.aggregate.type !== "requirementSet" ||
      event.payload["type"] !== REQUIREMENT_SET_EVENT_SCHEMA
    ) {
      return;
    }
    const candidate = event.payload["state"];
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error("MANAGER_REQUIREMENT_SET_STATE_INVALID");
    }
    latest.set(event.aggregate.id, {
      index,
      state: candidate as unknown as RequirementSetState,
    });
  });
  return [...latest.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ state }) => state);
}

export interface CommittedHumanRequirementDecision {
  readonly idempotencyKey: string;
  readonly content: string;
}

/**
 * Recover only the exact human command which produced the current accepted
 * Requirement Set head. The service does not choose an older acceptance,
 * reinterpret prose, or manufacture a replacement decision.
 */
export function committedHumanRequirementDecision(
  state: RequirementSetState,
  humanActorId: string,
): CommittedHumanRequirementDecision | undefined {
  const head = state.acceptedHead;
  if (head === undefined) return undefined;
  const acceptance = [...state.acceptances].reverse().find(({ version }) =>
    version.requirementSetId === head.requirementSetId &&
    version.versionId === head.versionId &&
    version.ordinal === head.ordinal &&
    version.contentHash === head.contentHash
  );
  if (
    acceptance === undefined ||
    acceptance.acceptedBy.kind !== "human" ||
    acceptance.acceptedBy.id !== humanActorId ||
    !acceptance.reasonRef.startsWith("decision:")
  ) {
    return undefined;
  }
  const idempotencyKey = acceptance.reasonRef.slice("decision:".length);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(idempotencyKey)) {
    return undefined;
  }
  const version = state.versions.find(({ id }) => id === head.versionId);
  if (
    version === undefined ||
    version.ordinal !== head.ordinal ||
    version.contentHash !== head.contentHash
  ) {
    return undefined;
  }
  return {
    idempotencyKey,
    content: `Requirement Set version ${version.ordinal} accepted.`,
  };
}

/** Retain the latest state per plan aggregate and order it by the supplied committed event sequence. */
function projectPlanVersions(
  events: readonly CommittedDomainEvent[],
): readonly PlanVersionState[] {
  const latest = new Map<string, { readonly index: number; readonly state: PlanVersionState }>();
  events.forEach((event, index) => {
    if (
      event.aggregate.type !== "planVersion" ||
      event.payload["type"] !== PLAN_VERSION_EVENT_SCHEMA
    ) return;
    const candidate = event.payload["state"];
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new Error("MANAGER_PLAN_VERSION_STATE_INVALID");
    }
    latest.set(event.aggregate.id, {
      index,
      state: candidate as unknown as PlanVersionState,
    });
  });
  return [...latest.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ state }) => state);
}

/** Map semantic requirement changes through accepted plans to Task checks/evidence, retaining authored impact assessments and hashing the observed dependency boundary. */
function requirementImpactDraft(
  state: RequirementSetState,
  version: RequirementSetVersion,
  semanticDiff: RequirementSemanticDiff,
  events: readonly CommittedDomainEvent[],
): RequirementImpactDraft {
  const priorAcceptedVersionId = state.acceptedHead?.versionId;
  const plans = priorAcceptedVersionId === undefined
    ? []
    : projectPlanVersions(events).flatMap((planState) =>
        planState.acceptedHead === undefined
          ? []
          : planState.versions.filter(({ id, requirementSetBinding }) =>
          id === planState.acceptedHead?.versionId &&
          requirementSetBinding.requirementSetId === state.id &&
          requirementSetBinding.requirementSetVersionId === priorAcceptedVersionId
        )
      );
  const changedRequirementKeys = new Set(
    semanticDiff.changes
      .filter(({ section }) =>
        section === "functionalRequirements" ||
        section === "nonfunctionalRequirements"
      )
      .map(({ key }) => key),
  );
  const changedCriterionKeys = new Set(
    semanticDiff.changes
      .filter(({ section }) => section === "acceptanceCriteria")
      .map(({ key }) => key),
  );
  const hasUnmappedChange = semanticDiff.changes.some(({ section }) =>
    section !== "functionalRequirements" &&
    section !== "nonfunctionalRequirements" &&
    section !== "acceptanceCriteria"
  );
  const affectsWholePlan =
    semanticDiff.desiredOutcomeChanged ||
    semanticDiff.extensionChanged ||
    hasUnmappedChange;
  const affectedTasks = plans.flatMap((plan) =>
    plan.content.tasks.filter((task) =>
      affectsWholePlan ||
      task.requirementKeys.some((key) => changedRequirementKeys.has(key)) ||
      task.acceptanceCriterionKeys.some((key) => changedCriterionKeys.has(key))
    ).map((task) => ({ planVersionId: plan.id, taskId: task.taskId }))
  );
  const taskCoordinates = new Set(
    affectedTasks.map(({ planVersionId, taskId }) => `${planVersionId}\0${taskId}`),
  );
  const affectedWorkItems = projectJiraSources(events)
    .map(({ state: workItem }) => workItem)
    .filter(({ planTask }) =>
      planTask !== undefined &&
      taskCoordinates.has(`${planTask.planVersionId}\0${planTask.taskId}`)
    );
  const affectedChecks = affectedWorkItems.flatMap((workItem) =>
    currentChecks(workItem)
  );
  const affectedEvidenceIds = new Set(
    affectedChecks.flatMap(({ evidenceIds }) => evidenceIds),
  );
  const affectedEvidence = affectedWorkItems.flatMap(({ evidence }) =>
    evidence.filter(({ id }) => affectedEvidenceIds.has(id))
  );
  const assessment = version.impactAssessment;

  const unique = (values: readonly string[]) => [...new Set(values)].sort();
  const asOf = `impact-fence:sha256:${createHash("sha256")
    .update(canonicalize({
      requirementSetVersion: state.version,
      planVersions: plans.map(({ id, contentHash }) => ({ id, contentHash })),
      workItems: affectedWorkItems.map((workItem) => ({
        id: workItem.id,
        version: workItem.version,
        checkIds: currentChecks(workItem)
          .map(({ id: checkId }) => checkId),
        evidenceIds: affectedEvidence
          .filter(({ workItemId }) => workItemId === workItem.id)
          .map(({ id: evidenceId }) => evidenceId),
      })),
    }), "utf8")
    .digest("hex")}`;
  return {
    id: `impact:${uuidv5(`${state.id}\0${version.id}`, uuidv5.URL)}`,
    asOf,
    materiality: semanticDiff.materiality,
    affectedPlanVersionIds: unique(plans.map(({ id }) => id)),
    affectedPlanTaskIds: unique(affectedTasks.map(({ taskId }) => taskId)),
    affectedWorkItemIds: unique(affectedWorkItems.map(({ id }) => id)),
    affectedAttemptIds: unique(affectedEvidence.map(({ agentAttemptId }) => agentAttemptId)),
    affectedCheckIds: unique(affectedChecks.map(({ id }) => id)),
    affectedEvidenceIds: unique(affectedEvidence.map(({ id }) => id)),
    scheduleEffects: assessment === undefined ? [] : [...assessment.scheduleEffects],
    budgetEffects: assessment === undefined ? [] : [...assessment.budgetEffects],
    reworkRefs: assessment === undefined ? [] : [...assessment.reworkRefs],
    riskRefs: assessment === undefined ? [] : [...assessment.riskRefs],
    approvalRefs: assessment === undefined ? [] : [...assessment.approvalRefs],
    safeBoundaryHolds: assessment === undefined ? [] : [...assessment.safeBoundaryHolds],
    unknownCategories: assessment === undefined && priorAcceptedVersionId !== undefined
      ? ["Project Lead impact assessment is missing"]
      : [...(assessment?.unknownCategories ?? [])],
  };
}

/** Fold the latest consultation state per aggregate in supplied event order. */
function projectConsultations(
  events: readonly CommittedDomainEvent[],
): readonly ConsultationRunState[] {
  const latest = new Map<string, { readonly index: number; readonly state: ConsultationRunState }>();
  events.forEach((event, index) => {
    if (
      event.aggregate.type !== "consultation" ||
      event.payload["type"] !== CONSULTATION_EVENT_SCHEMA
    ) return;
    const candidate = event.payload["state"];
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new Error("MANAGER_CONSULTATION_STATE_INVALID");
    }
    latest.set(event.aggregate.id, {
      index,
      state: candidate as unknown as ConsultationRunState,
    });
  });
  return [...latest.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ state }) => state);
}

/** Hide first-round planning-Studio responses and failures until its independent-response barrier ends. */
function managerVisibleConsultation(
  consultation: ConsultationRunState,
): ConsultationRunState {
  if (
    consultation.specification.interactionMode !== "planningStudio" ||
    consultation.status !== "active" ||
    (consultation.currentRound ?? 1) !== 1
  ) return consultation;
  // ADR-039's first-round barrier covers content and metadata. The raw event remains
  // durable for recovery, while every agent/UI context sees an empty unrevealed set.
  return {
    ...consultation,
    responses: [],
    failures: [],
  };
}

export interface SidecarRuntime {
  readonly port: number;
  readonly sessionToken: string;
  readonly instanceId: string;
  readonly rendezvousPath: string;
  close(): Promise<void>;
}

export interface StartSidecarOptions {
  readonly dataRoot: string;
  readonly nativeToolPermissions?: import("../../infrastructure/index.js").NativeToolPermissionDirectory;
  /** ADR-368: phone access — the bridge factory, given this service's own port and token, and the native gateway key reader. */
  readonly remoteChatAccess?: {
    readonly createBridge: (configuration: import("../../infrastructure/index.js").RemoteChatBridgeConfiguration) => import("../../ports/index.js").RemoteChatAccessBridge;
    readonly keys?: import("../../ports/index.js").RemoteChatKeyPort;
  };
  /** ADR-327: limits.json as the entry point read it; when absent the service reads it from the data folder. */
  readonly limitsFile?: LimitsFileReading;
  readonly managedTaskActivationTiming?: {
    readonly now: () => string;
    readonly waitUntil: (deadline: string) => Promise<boolean>;
  };
  /** ADR-373: the clock and wait for the Agent turn's automatic continuations; tests replace the real timer. */
  readonly managerTurnContinuationTiming?: {
    readonly now: () => string;
    readonly waitUntil: (deadline: string) => Promise<boolean>;
  };
  /** ADR-373: the clock and wait for starting a requested project again after its start failed; tests replace the real timer. */
  readonly projectActivationRetryTiming?: {
    readonly now: () => string;
    readonly waitUntil: (deadline: string) => Promise<boolean>;
  };
  readonly projectGit?: ProjectGitWorkspacePort;
  /** ADR-344: runs the human's check commands on submitted results; absent where commands cannot run. */
  readonly projectChecks?: import("../../ports/index.js").ProjectCheckRunnerPort;
  readonly projectGitHub?: ProjectGitHubGatewayPort | undefined;
  readonly projectGitHubPublication?: ProjectGitHubPublicationGatewayPort | undefined;
  /** Exact release-authenticated runtime generation selected by the native supervisor. */
  readonly processId?: number;
  /** Exact high port already negotiated into the current WebView CSP, for one replacement. */
  readonly supervisedRecoveryPort?: number;
  readonly diagnostics?: OperationalDiagnosticsPort;
  readonly workPressure?: Pick<WorkPressure, "throttled" | "watch" | "close">;
  readonly workExecutor?: ManagedWorkExecutorPort;
  readonly workExecutorFactory?: (
    context: {
      readonly selectedOutputRevision: (projectId: string) => Promise<string | undefined>;
      readonly dependencyOutput: (projectId: string, workItemId: string) => Promise<import("../../ports/index.js").DependencyOutput | undefined>;
      readonly projectGit?: ProjectGitWorkspacePort;
      readonly validateGitContract?: (projectId: string, git: import("../../domain/index.js").TaskGitContract) => Promise<void>;
      readonly agentBridge: AgentBridgeProvisioningPort;
      /** ADR-365: read accepted submission request evidence without replaying reports or touching runtime custody. */
      readonly terminalSubmissions: import("../../infrastructure/runtime/runtime-service-recovery-receipts.js").RuntimeTerminalSubmissionLookup;
      readonly managerContextBridge: ManagerContextBridgePort;
      readonly projectReadContextBridge: import("../../ports/index.js").ProjectReadContextBridgePort;
      readonly agentBridgeEndpoint: () => string;
      readonly taskWorkingSetContinuity: TaskWorkingSetContinuityPort;
      readonly refreshTaskContext: (task: import("../../ports/index.js").ManagedWorkTaskContext, agentId: string, followup?: string) => Promise<import("../../ports/index.js").ManagedWorkTaskContext>;
      readonly taskContext: import("../../ports/index.js").CodingAgentTaskContextPort;
      readonly projectInputAttachments: ProjectInputAttachmentStorePort;
      readonly readReviewedAsset: import("../../ports/index.js").ReadReviewedAsset;
      readonly agentPublicActivity: AgentPublicActivityObserverPort;
      /** FR-COST-003: project-wide budget, checked at the last new-turn boundary. */
      readonly assertProjectBudget: (binding: Pick<AgentTaskBinding, "tenantId" | "projectId" | "taskId">) => Promise<void>;
      /** ADR-303: saved human ceiling, read before new model executions. */
      readonly providerRequestLimit: () => Promise<number | null>;
      /** ADR-340: the ceiling counts every request while the token budget is off, else only while the provider reports no token use. */
      readonly providerRequestLimitScope: () => Promise<"all" | "unreportedUsage">;
      /** Size is tied to the human-selected project type, never a model's request. */
      readonly isMediaProject: (projectId: string) => Promise<boolean>;
      /** ADR-327: the human-set limits in force, read at each use. */
      readonly limits: AdjustableLimitsPort;
      /** ADR-346: the agent's own MCP servers a project blocks, read when an agent runtime starts. */
      readonly blockedMcpServers: (projectId: string) => Promise<readonly string[]>;
      /** REQ-1/FR-COST-003: record normalized provider usage observed at the ACP boundary. */
      readonly captureUsage: (observation: {
        readonly provider: import("../../domain/index.js").UsageProvider;
        readonly model: string;
        readonly binding: import("../../domain/index.js").AgentTaskBinding;
        readonly turnId: string;
        readonly eventId?: string;
        readonly raw: unknown;
      }) => void;
      readonly customModelBinding: (profileId: string, modelId: string) => Promise<import("../../ports/index.js").CustomModelExecutionBinding | undefined>;
      readonly providerBindingReady: (
        providerProfileId: string | undefined,
        runtimeKind:
          | "codex-cli"
          | "claude-code-cli"
          | "github-copilot-cli"
          | "gemini-cli"
          | "qwen-code-cli"
          | "grok-build-cli"
          | "muse-code-cli"
          | "openrouter-api" | "custom-api"
          | "nvidia-kimi-api",
        options?: { readonly recheckFailure?: boolean },
      ) => Promise<boolean>;
      readonly providerCredentialBinding: (
        providerProfileId: string,
        runtimeKind:
          | "codex-cli"
          | "claude-code-cli"
          | "github-copilot-cli"
          | "muse-code-cli"
          | "openrouter-api" | "custom-api"
          | "nvidia-kimi-api",
      ) => Promise<import("../../application/index.js").ProviderExecutionCredentialBinding | undefined>;
      readonly recordProviderFailure: (input: {
        readonly providerProfileId?: string | undefined;
        readonly runtimeKind:
          | "codex-cli"
          | "claude-code-cli"
          | "github-copilot-cli"
          | "muse-code-cli"
          | "openrouter-api" | "custom-api"
          | "nvidia-kimi-api";
        readonly reasonCode: string;
      }) => void;
      readonly assertExecutionRunning: (projectId: string, agentId: string) => Promise<void>;
      readonly invalidateProjectProjection: (projectId: string) => void;
      readonly dataRoot: string;
      readonly now: () => string;
      readonly loadProject: (
        projectId: string,
      ) => Promise<RegisteredProject | undefined>;
    },
  ) => Promise<
    | ManagedWorkExecutorPort
    | {
        readonly executor: ManagedWorkExecutorPort;
        readonly availability?: (
          projectId: string,
        ) => Promise<{ readonly available: boolean; readonly reason?: string }>;
        readonly outputFiles?: (
          projectId: string,
        ) => Promise<readonly string[]>;
        readonly ensureOutputDirectory?: (projectId: string) => Promise<string>;
        readonly outputRoot?: (projectId: string) => string | undefined | Promise<string | undefined>;
        readonly savedStaticPreviewRoot?: (projectId: string) => Promise<string | undefined>;
        readonly saveReadyStaticPreview?: (projectId: string, sourceRoot: string, isCurrent: () => boolean) => Promise<void>;
        readonly outputCustody?: import("../../ports/index.js").ProjectOutputCustodyPort;
        readonly workingOutputFiles?: (
          projectId: string,
          attemptId: string,
        ) => Promise<readonly string[]>;
        readonly inheritedSceneSources?: (
          projectId: string,
          attemptId: string,
        ) => Promise<DependencyOutput | undefined>;
        readonly workingOutputRoot?: (
          projectId: string,
          attemptId: string,
        ) => Promise<string | undefined>;
        readonly prepareOutputSubmission?: (input: {
          readonly projectId: string;
          readonly attemptId: string;
          readonly action?: "work" | "publishPreview" | "verifyPreview";
          readonly forPreview?: boolean;
          readonly previewScope?: "task";
          readonly reportedFiles?: readonly { readonly path: string; readonly digest: string }[];
          readonly artifactPolicy?:
            | "evidenceOnly"
            | "workspaceChanges"
            | "projectOutput";
        }) => Promise<{ readonly revision: string; readonly path: string } | null>;
        readonly deleteProjectData?: (projectId: string) => Promise<void>;
        readonly managerTurns?: ManagerTurnPort;
        readonly consultationExecutor?: ConsultationExecutorPort;
        readonly agentAttemptControls?: AgentAttemptControlPort;
      }
    | undefined
  >;
  readonly codingAgentReadiness?: CodingAgentReadinessPort;
  /** Names the MCP servers in the agents' own settings for first start; absent, the route is not offered. */
  readonly ownMcpServers?: OwnMcpServersPort;
  readonly providerChecks?: ProviderCapabilityPort;
  readonly providerAuthDrivers?: ProviderAuthDriverPort;
  /** ADR-419: Codex and Claude Code sign in and out through their own ACP connectors; absent, their cards offer neither. */
  readonly agentSignIn?: import("../../ports/index.js").AgentSignInPort;
  /** ADR-496: the plan usage windows agents' own accounts reported during their turns. */
  readonly planUsage?: { read(runtimeKind: string): import("../../domain/index.js").PlanUsageObservation | undefined };
  readonly customModels?: import("../../ports/index.js").CustomModelDiscoveryPort;
  readonly managedMcp?: import("../../ports/index.js").ManagedMcpPort;
  /** ADR-366: draws design screens with the packaged Chromium and serves the render page; without it, screen images are unavailable. */
  readonly designRender?: {
    readonly renderer: import("../../ports/index.js").DesignScreenRendererPort;
    readonly views: import("../../ports/index.js").DesignViewGrantsPort & { close?(): Promise<void> };
  };
  /** ADR-254: last known bundled tool inventories served while a server starts. */
  readonly bundledMcpInventory?: import("../../ports/index.js").BundledMcpInventoryPort;
  readonly mcpConnections?: import("../../ports/index.js").McpConnectionPort;
  readonly mcpOAuth?: import("../../ports/index.js").McpOAuthPort;
  /** Native credential-isolated OpenRouter account reader, when the installed broker is available. */
  readonly openRouterUsage?: OpenRouterUsageClient;
  readonly openRouterImages?: import("../../infrastructure/runtime/openrouter-image-client.js").OpenRouterImageClient;
  /** OpenRouter's public model catalog, which Settings browses and checks an image model against; tests inject one without the network. */
  readonly providerModelBrowser?: import("../../ports/index.js").ProviderModelBrowserPort;
  /** ADR-351: immutable generated-image custody; tests inject the deterministic store without touching a provider. */
  readonly generatedChatImages?: GeneratedChatImageStorePort;
  readonly nodePreviewRuntime?: NodeWebPreviewRuntimePort;
  readonly remoteWorkers?: import("../../transport/index.js").RemoteWorkerAdministrationPort;
  /** Test seam for a crash after acceptance commits but before delivery reconciliation. */
  readonly afterRequirementAcceptanceCommit?: () => void;
  /** Start owned runtime maintenance only after this instance holds its lease and publishes its listener. */
  readonly onListenerReady?: () => void;
  /** After the listener and execution producers close, retire idle runtimes before releasing this root. */
  readonly onRuntimeDrained?: () => Promise<void>;
  /** Native maintenance closes the complete process through the entry point. */
  readonly onStopRequested?: () => void;
  readonly nativeCredentialBroker?: {
    readonly instanceId: () => string | undefined;
    readonly rebind: (broker: { port: number; token: string; instanceId: string }, expectedInstanceId: string) => Promise<void>;
  };
}

/**
 * Composes the packaged Mode-A process from the same HTTP, authentication, projection,
 * event-store, cursor, and SSE boundaries used by the service test batteries.
 */
export async function startSidecar(
  options: StartSidecarOptions,
): Promise<SidecarRuntime> {
  const processId = options.processId ?? process.pid;
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    throw new Error("SIDECAR_PROCESS_ID_INVALID");
  }
  await recordDiagnostic(options.diagnostics, {
    severity: "info",
    code: "SIDECAR_START_REQUESTED",
    stage: "bootstrap",
    processId,
  });
  await mkdir(options.dataRoot, { recursive: true });
  await recordDiagnostic(options.diagnostics, {
    severity: "info",
    code: "SIDECAR_DATA_ROOT_READY",
    stage: "dataRoot",
    processId,
  });
  const instanceId = `instance-${randomUUID()}`;
  const processLease = await acquireProcessLease(
    join(options.dataRoot, "sidecar.lock"),
    processId,
    instanceId,
  );
  await recordDiagnostic(options.diagnostics, {
    severity: "info",
    code: "SIDECAR_PROCESS_LEASE_ACQUIRED",
    stage: "processLease",
    instanceId,
    processId,
  });
  let cursorKey: Buffer;
  let contextSigningKeys: {
    readonly privateKey: KeyObject;
    readonly publicKey: KeyObject;
    readonly keyId: string;
  };
  let contextTrust: FileContextSigningTrust;
  try {
    cursorKey = await loadOrCreateCursorKey(options.dataRoot);
    contextSigningKeys =
      await loadOrCreateContextSigningKeys(options.dataRoot);
    // ADR-043/353: this installation's key signs; keys that arrived with imported projects only verify.
    contextTrust = await FileContextSigningTrust.open(join(options.dataRoot, "context-trust.json"),
      { keyId: contextSigningKeys.keyId, publicKey: contextSigningKeys.publicKey });
    await recordDiagnostic(options.diagnostics, {
      severity: "info",
      code: "SIDECAR_KEYS_READY",
      stage: "keyMaterial",
      instanceId,
      processId,
    });
  } catch (error) {
    await processLease.release();
    throw error;
  }
  /** ADR-043/353: verify a context signature with the issuer trust record its key ID names. */
  const verifyContextSignature = (keyId: string, preimage: string, signature: string): boolean => {
    const key = contextTrust.verificationKey(keyId);
    return key !== undefined && verify(null, Buffer.from(preimage, "utf8"), key, Buffer.from(signature, "base64url"));
  };
  // The event log is authoritative; cockpit stores and incremental folds are rebuildable projections.
  const databasePath = join(options.dataRoot, "orchestra.db");
  const projections = new SqliteCockpitProjectionStore(databasePath);
  const events = new SqliteEventStore({ dbPath: databasePath });
  const usageTelemetry = new SqliteUsageTelemetryStore(databasePath);
  const usageTelemetryService = new UsageTelemetryService({
    store: usageTelemetry,
    clock: { now: () => new Date().toISOString() },
    ids: { nextId: () => "usage-" + randomUUID() },
  });
  // ADR-308: the current assignment bounds the execution budget; telemetry keeps all history.
  const projectBudget = new ProjectBudgetService({
    events, usage: usageTelemetry, now: () => new Date().toISOString(), nextId: () => randomUUID(),
  });
  const taskTokenBudget = new TaskTokenBudgetService({
    events,
    usage: usageTelemetry,
    clock: { now: () => new Date().toISOString() },
    ids: { nextId: () => randomUUID() },
    settingsOwner: { tenantId: TENANT_ID, subjectId: SUBJECT_ID },
    executionStartedAt: async scope => {
      const project = (await loadRegistry()).projects.find(item => item.id === scope.projectId);
      if (project === undefined) return null;
      const state = await interruptedWorkItems.read(scope.taskId, humanJiraAuthority(project, `task-budget:${scope.taskId}`));
      if (state?.projectId !== scope.projectId) return null;
      return (state.assignments.findLast(assignment => assignment.active) ?? state.assignments.at(-1))?.assignedAt ?? null;
    },
    defaultExecutionRequestLimit: () => limits.value("executionRequestLimit"),
  });
  // ADR-354: research runs keep their journal in the event store; a paused or stopped run starts no turn.
  const researchRunService = new ResearchRunService({ events, clock: { now: () => new Date().toISOString() }, eventIds: { nextId: () => randomUUID() },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex") });
  // ADR-327: limits.json is read once at start; Settings values apply from their next use.
  const limitsFile = options.limitsFile ?? await readLimitsFile(options.dataRoot);
  const limitSettings = new LimitSettingsService({
    events,
    clock: { now: () => new Date().toISOString() },
    ids: { nextId: () => randomUUID() },
    settingsOwner: { tenantId: TENANT_ID, subjectId: SUBJECT_ID },
    file: limitsFile,
  });
  await limitSettings.load();
  const limits = limitSettings.limits;
  // ADR-368: the bridge reaches this service over loopback once its listener is ready.
  let localServicePort: number | undefined;
  const remoteChatAccess = new RemoteChatAccessService({
    events,
    clock: { now: () => new Date().toISOString() },
    ids: { nextId: () => randomUUID() },
    settingsOwner: { tenantId: TENANT_ID, subjectId: SUBJECT_ID },
    bridges: { create(configuration) {
      if (options.remoteChatAccess === undefined || localServicePort === undefined) throw new Error("REMOTE_CHAT_BRIDGE_UNAVAILABLE");
      return options.remoteChatAccess.createBridge({ ...configuration, localPort: localServicePort, localSessionToken: sessionToken });
    } },
    ...(options.remoteChatAccess?.keys === undefined ? {} : { keys: options.remoteChatAccess.keys }),
  });
  if (limitsFile.status !== "absent") {
    const rejected = (code: string) => limitsFile.rejected.filter(entry => entry.code === code).length;
    await recordDiagnostic(options.diagnostics, {
      severity: limitsFile.status === "invalid" || limitsFile.rejected.length > 0 ? "warning" : "info",
      code: limitsFile.status === "invalid" ? "LIMITS_FILE_INVALID" : "LIMITS_FILE_READ", subsystem: "sidecar", stage: "limits",
      counters: { applied: Object.keys(limitsFile.values).length, unknown: rejected("LIMIT_UNKNOWN"),
        setInSettings: rejected("LIMIT_SET_IN_SETTINGS"), invalidValue: rejected("LIMIT_VALUE_INVALID") },
    });
  }
  /**
   * ADR-256: pause a running Task turn once its measured spend reaches the budget.
   * The interrupt stops the exact live attempt; the executor's budget gate then
   * refuses automatic continuation of that assignment. An explicit retry may
   * start a fresh assignment and budget.
   */
  const budgetChecks = new Map<string, Promise<void>>();
  const enforceTaskTokenBudget = (binding: import("../../domain/index.js").AgentTaskBinding): void => {
    const key = `${binding.projectId}:${binding.taskId}`;
    const check = (budgetChecks.get(key) ?? Promise.resolve()).then(async () => {
      const status = await taskTokenBudget.status({ tenantId: binding.tenantId, projectId: binding.projectId, taskId: binding.taskId });
      if (!status.reached) return;
      const controls = agentAttemptControls?.observeActiveAttempts(binding.projectId)
        .filter(control => control.workItemId === binding.taskId && control.agentAttemptId === binding.attemptId && control.state === "running") ?? [];
      for (const control of controls) {
        // Usage can arrive after handoff. Record the choice only against the exact
        // running owner and attempt. A projection failure must not defeat the cap.
        const project = (await loadRegistry().catch(() => undefined))?.projects.find(item => item.id === binding.projectId);
        if (project) {
          const state = await interruptedWorkItems.read(binding.taskId, humanJiraAuthority(project, "budget:" + binding.attemptId)).catch(() => undefined);
          const owner = state?.assignments.findLast(assignment => assignment.active)?.owner;
          if (state?.lifecycle === "IN_PROGRESS" && owner?.kind === "agent" && owner.id === control.agentId &&
              (!owner.agentAttemptId || owner.agentAttemptId === binding.attemptId)) {
            providerWaits.requireChoice(project, owner.id, state.id, state.assignmentGeneration, "TASK_TOKEN_BUDGET_REACHED");
          }
        }
        await agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId: binding.projectId, agentId: control.agentId,
          agentAttemptId: control.agentAttemptId, expectedVersion: 1, idempotencyKey: `task-token-budget:${control.agentAttemptId}` });
        await recordDiagnostic(options.diagnostics, { severity: "warning", code: "TASK_TOKEN_BUDGET_REACHED", subsystem: "ledger",
          stage: "tokenBudget", projectId: binding.projectId, workItemId: binding.taskId, attemptId: control.agentAttemptId });
      }
    }).catch(() => undefined).finally(() => { if (budgetChecks.get(key) === check) budgetChecks.delete(key); });
    budgetChecks.set(key, check);
  };
  /** ADR-373: interrupt every running turn of one Task once per key and return how many there were; a failed interrupt is not retried here. */
  const interruptTaskTurns = async (projectId: string, workItemId: string, key: string): Promise<number> => {
    const controls = agentAttemptControls?.observeActiveAttempts(projectId)
      .filter(control => control.workItemId === workItemId && control.state === "running") ?? [];
    for (const control of controls) {
      await agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId, agentId: control.agentId, agentAttemptId: control.agentAttemptId,
        expectedVersion: 1, idempotencyKey: `stop-${createHash("sha256").update(`${key}\0${control.agentAttemptId}`).digest("hex").slice(0, 32)}` })
        .catch(() => undefined);
    }
    return controls.length;
  };
  const openRouterUsageCatalog = new OpenRouterModelCatalog();
  /** Resolve published OpenRouter pricing/capability metadata with its source and freshness; Ollama is local and unpriced. */
  const usageModelMetadata = {
    async lookup(provider: "openrouter" | "ollama", model: string) {
      if (provider !== "openrouter") return undefined;
      const published = await openRouterUsageCatalog.metadata(model).catch(() => undefined);
      if (published === undefined) return undefined;
      return {
        pricing:
          published.inputUsdPerMillion === undefined && published.outputUsdPerMillion === undefined
            ? null
            : {
                inputUsdPerMillion: published.inputUsdPerMillion ?? 0,
                outputUsdPerMillion: published.outputUsdPerMillion ?? 0,
                source: "openrouter.ai/api/v1/models",
                updatedAt: published.observedAt,
              },
        contextLength: published.contextWindowTokens ?? null,
        capabilities: published.capabilities ?? [],
        source: "openrouter.ai/api/v1/models",
        updatedAt: published.observedAt,
      };
    },
  };
  const { readSnapshotEvents, readRecoverySnapshotEvents } = createActivationSnapshotReaders({ events });
  const cockpitReadModels = new CockpitReadModels();
  // ADR-346: the agents' own MCP servers each project uses and blocks.
  const executionControl = new AgentExecutionControlService({ tenantId: TENANT_ID, events, now: () => new Date().toISOString(),
    createId: () => randomUUID(), digest: value => createHash("sha256").update(value, "utf8").digest("hex") });
  const agentTools = new ProjectAgentToolService({ tenantId: TENANT_ID, events, now: () => new Date().toISOString(),
    createId: () => randomUUID(), digest: value => createHash("sha256").update(value, "utf8").digest("hex") });
  const agentPublicActivity = new AgentPublicActivityService({
    events,
    digest: (value) =>
      createHash("sha256").update(value, "utf8").digest("hex"),
    // ADR-346: a project learns each of the agents' own servers the first time a Task's agent calls it.
    agentToolSeen: (seen) => { if (seen.tenantId === TENANT_ID) void agentTools.observe(seen.projectId, seen.server, seen.observedAt); },
    // DIAGNOSTICS.md: a failed tool call's reason, tool and argument name reach the log; its arguments and output never do.
    toolFailed: (failed) => recordDiagnostic(options.diagnostics, {
      severity: "warning",
      code: "AGENT_TOOL_CALL_FAILED",
      subsystem: "toolGateway",
      outcome: failed.failure.reasonCode.startsWith("TOOL_ARGUMENT") ? "refused" : "failed",
      reasonCode: failed.failure.reasonCode,
      stage: agentToolFailureStage(failed.mcpServerName, failed.toolName, failed.failure.field),
      projectId: failed.binding.projectId,
      workItemId: failed.binding.taskId,
      attemptId: failed.binding.attemptId,
      correlationId: failed.correlationId,
      ...(failed.failure.issues === undefined ? {} : { counters: { issues: failed.failure.issues } }),
    }),
  });
  await recordDiagnostic(options.diagnostics, {
    severity: "info",
    code: "SIDECAR_STORAGE_READY",
    stage: "storage",
    instanceId,
    processId,
  });
  const sessionToken = randomBytes(48).toString("base64url");

  /** Supply UTC wall-clock timestamps to the composed local services. */
  const now = (): string => new Date().toISOString();
  const chatroomAttentionDeadlines = new Map<string, ReturnType<typeof setTimeout>>();
  const managedActivationWaits = new Set<() => void>();
  const oneShotChecks = new Map<string, ReturnType<typeof setTimeout>>();
  let closing = false;

  /** Fence shutdown immediately, cancel activation waits and remove pending chatroom deadline timers. */
  const clearChatroomAttentionDeadlines = (): void => {
    closing = true;
    options.nativeToolPermissions?.close();
    clearInterval(humanWaitTimer);
    clearInterval(researchSweepTimer);
    for (const cancel of managedActivationWaits) cancel();
    // Queued subagent turns end without starting; running turns drain below.
    options.workPressure?.close();
    subagentTurnSlots.close();
    for (const timer of chatroomAttentionDeadlines.values()) clearTimeout(timer);
    chatroomAttentionDeadlines.clear();
    for (const timer of oneShotChecks.values()) clearTimeout(timer);
    oneShotChecks.clear();
  };
  const projectionInvalidations = createProjectionInvalidationHub();
  // ADR-276: one per-project limit for every subagent Task turn this sidecar starts or resumes.
  const subagentTurnSlots = new SubagentTurnSlots({
    now,
    limit: () => limits.value("parallelSubagents"),
    hostPressure: () => options.workPressure?.throttled ?? false,
    // Keep per-key limits in addition to the temporary cross-resource fence.
    keyCapacity: key => {
      if (key.startsWith("local-model:")) return limits.value("localModelTurns");
      if (key === "host-work:gpu") return limits.value("gpuHeavyTurns");
      if (key === "host-work:cpu") return Math.min(limits.value("cpuHeavyTurns"), Math.max(1, Math.floor(availableParallelism() / 2)));
      if (key === "host-work:memory") return Math.min(limits.value("memoryHeavyTurns"), 1 + Math.floor(freemem() / (4 * 1024 ** 3)));
      return 1;
    },
    changed: projectId => {
      options.workPressure?.watch(subagentTurnSlots.busy, () => subagentTurnSlots.admitQueued());
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
    },
  });
  const managerAttention = new ManagerAttentionService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    limits,
  });
  const requirementSetService = new RequirementSetService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    hasher: {
      hash: (value) =>
        createHash("sha256")
          .update(canonicalize(value as CanonicalValue), "utf8")
          .digest("hex"),
    },
    acceptanceGuard: {
      /** Check required source references and acceptance-criterion links for requirement acceptance; retain explicit unknown-impact blocking. */
      async evaluate({ version }) {
        const requirementKeys = new Set([
          ...version.content.functionalRequirements.map(({ key }) => key),
          ...version.content.nonfunctionalRequirements.map(({ key }) => key),
        ]);
        return {
          missingRequiredSourceKeys: version.content.sources
            .filter(({ required, ref }) => required && ref.trim().length === 0)
            .map(({ key }) => key),
          invalidCriterionKeys: version.content.acceptanceCriteria
            .filter(({ requirementKeys: references }) =>
              references.length === 0 || references.some((key) => !requirementKeys.has(key))
            )
            .map(({ key }) => key),
          policyHold: false,
          requiredApprovalsSatisfied: true,
          unknownImpactBlocks: true,
        };
      },
    },
  });
  const approvalService = new ApprovalService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
  });
  // ADR-311: one shared plan per project; a human-gated phase is parked in the Approval aggregate.
  /** Read only the persisted human journey selection, independent of the text of the brief. */
  const readJourneyMessages = async (projectId: string) => {
    const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, projectId), { tenantId: TENANT_ID,
      projectId, actorId: SUBJECT_ID, actorKind: "human", correlationId: `correlation:phase-mode:${projectId}`,
      classification: ["internal"] });
    return channel?.messages ?? [];
  };
  const readPhaseMode = async (projectId: string) => latestJourneyMode(await readJourneyMessages(projectId));
  const projectPlanCommands = new ProjectPlanCommandService({
    permitsPhaseDefault: async (projectId, oneShot) => {
      const mode = await readPhaseMode(projectId);
      return !closing && activatedProjects.has(projectId) && (oneShot ? mode === "oneShot" : mode === undefined);
    },
    plans: new ProjectPlanService({ events, clock: { now }, eventIds: { nextId: () => `event-${randomUUID()}` },
      digest: (value) => createHash("sha256").update(value, "utf8").digest("hex") }),
    approvals: approvalService,
    clock: { now },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    limits,
  });
  // ADR-315: project diagrams, one aggregate each, listed from the project's committed events.
  const projectDiagrams = new ProjectDiagramService({ events, clock: { now }, eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    list: async (_tenantId, projectId) => latestProjectDiagrams((await readSnapshotEvents({ projectId, activityLimit: 1 })).events, projectId) });
  // ADR-360: project designs, one aggregate each, listed the same way. The Agent designs; the human edits in Design mode.
  const projectDesigns = new ProjectDesignService({ events, clock: { now }, eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    list: async (_tenantId, projectId) => latestProjectDesigns((await readSnapshotEvents({ projectId, activityLimit: 1 })).events, projectId) });
  const managerRequirementCommands = new ManagerRequirementCommandService({
    requirementSets: requirementSetService,
    digest: (value) =>
      createHash("sha256").update(value, "utf8").digest("hex"),
    uuid: (scope) => uuidv5(scope, uuidv5.URL),
  });
  const planVersionService = new PlanVersionService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    hasher: {
      hash: (value) => `sha256:${createHash("sha256")
        .update(canonicalize(value as CanonicalValue), "utf8")
        .digest("hex")}`,
    },
    requirementSets: requirementSetService,
  });
  const managerPlanCommands = new ManagerPlanCommandService({
    plans: planVersionService,
    requirementSets: requirementSetService,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    uuid: (scope) => uuidv5(scope, uuidv5.URL),
  });
  const consultationService = new ConsultationService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
  });
  const managerConsultationCommands = new ManagerConsultationCommandService({
    consultations: consultationService,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    uuid: (scope) => uuidv5(scope, uuidv5.URL),
    limits,
  });
  const consultantResponseDeliveries = new ConsultantResponseDeliveryService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
  });
  // The first desktop GET can race the registry read after the listener is published.
  // Keep it on the existing startup subscription until the selected checks have begun.
  let managerDiscoveryPending = options.codingAgentReadiness?.ensureReady !== undefined;
  const managerReadinessTransitions =
    options.codingAgentReadiness === undefined
      ? undefined
      : new ManagerRuntimeReadinessTransitions(
          options.codingAgentReadiness.snapshot(),
        );
  const managerHierarchyJournal = new ManagerHierarchyCommandJournalService({
    events,
    readCommandHeads: (tenantId, projectId) => readSnapshotEvents.readHeads(tenantId, projectId, "manager_hierarchy_command"),
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
  });
  /** Wait for a saved deadline; shutdown ends the wait early with false, and the deadline stays where its caller saved it. */
  const waitForDeadline = (deadline: string): Promise<boolean> => new Promise(resolve => {
    if (closing) { resolve(false); return; }
    /** Resolve the wait and remove both its timer and shutdown cancellation hook. */
    const finish = (ready: boolean) => { clearTimeout(timer); managedActivationWaits.delete(cancel); resolve(ready); };
    /** End this wait without authorizing what follows it. */
    const cancel = () => finish(false);
    const timer = setTimeout(() => finish(true), Math.max(0, Date.parse(deadline) - Date.parse(now())));
    managedActivationWaits.add(cancel);
  });
  // Activation retries use the durable hierarchy journal; shutdown cancels only this process’s pending waits.
  const managedTaskActivations = new ManagedTaskActivationService({
    journal: managerHierarchyJournal, now: options.managedTaskActivationTiming?.now ?? now,
    digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    waitUntil: options.managedTaskActivationTiming?.waitUntil ?? waitForDeadline,
    limits,
  });

  /** Attribute durable attention bookkeeping to the sidecar service and its source event. */
  const managerAttentionAuthority = (
    projectId: string,
    sourceId: string,
  ) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: `correlation:manager-attention:${sourceId}`,
    classification: ["internal"],
  });

  /** Attribute addressed-response delivery bookkeeping to the sidecar service. */
  const consultantResponseDeliveryAuthority = (
    projectId: string,
    sourceMessageId: string,
  ) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: { kind: "service" as const, id: "orchestra-sidecar" },
    correlationId: `correlation:manager-response:${sourceMessageId}`,
    classification: ["internal"],
  });
  const projectWorkspaceSelections = new LocalProjectWorkspaceSelections({
    now, createId: randomUUID,
    ...(options.projectGit?.inspectWorkspace === undefined ? {} : {
      inspect: (root: string) => options.projectGit!.inspectWorkspace!(root, true, false),
    }),
    protectedRoots: [options.dataRoot, process.env["LOCALAPPDATA"], process.env["APPDATA"], process.env["SYSTEMROOT"]]
      .filter((root): root is string => root !== undefined),
    broadRoots: [process.env["USERPROFILE"], process.env["HOME"]].filter((root): root is string => root !== undefined),
  });
  /** Bind Git custody to the exact recorded Task submission, optionally at its historical version. */
  const candidateSubmission = async (candidate: ProjectGitCommitCandidate, version?: number) => {
    const authority = {
      tenantId: TENANT_ID, projectId: candidate.projectId, workspaceId: `workspace:${candidate.projectId}`,
      actor: { kind: "service" as const, id: "project-git-custody" }, correlationId: candidate.attemptId,
      classification: ["internal"], aclSnapshotId: "acl:manager-jira", retentionPolicyId: "retention:manager-jira", permissions: ["workItem:write"],
    };
    const state = version === undefined ? await interruptedWorkItems.read(candidate.workItemId, authority)
      : await interruptedWorkItems.readAtVersion(candidate.workItemId, version, authority);
    const submission = state?.submissions.at(-1);
    return submission !== undefined && submission.submittedBy.id === candidate.agentId && submission.submittedBy.agentAttemptId === candidate.attemptId &&
      submission.artifactRefs.includes(`artifact:git-candidate:${candidate.candidateId}`) ? state : undefined;
  };
  const projectWorkspaces = options.projectGit === undefined ? undefined : new ProjectWorkspaceService({
    events, clock: { now }, ids: { nextId: () => `event-${randomUUID()}` },
    git: options.projectGit, selections: projectWorkspaceSelections,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),

    /** Require the exact candidate’s agent, attempt and artifact reference in the recorded Task submission. */
    async candidateSubmitted(candidate, version) { return (await candidateSubmission(candidate, version)) !== undefined; },
    /** Require the matched submission to have a resolved/closed Task with a completed, fixed or verified resolution. */
    async candidateAccepted(candidate, version) {
      const state = await candidateSubmission(candidate, version);
      return state !== undefined && ["RESOLVED", "CLOSED"].includes(state.lifecycle) &&
        ["COMPLETED", "FIXED", "VERIFIED"].includes(state.resolutions.at(-1)?.code ?? "");
    },
  });
  const projectRegistry: ProjectRegistryService = new ProjectRegistryService({
    ...(projectWorkspaces === undefined ? {} : {
      findSelectedProject: (selectionId, projectIds, authority) => projectWorkspaces.findSelectedProject(selectionId, projectIds, authority),
      prepareWorkspace: async (projectId, selectionId, authority, onProgress) => {
        await projectWorkspaces.configure(projectId, selectionId, authority, onProgress);
      },
    }),
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    modelSelectionAllowed: (runtimeKind, model, authority) =>
      providerAccounts.modelSelectionAllowed(runtimeKind, model, authority),
  });
  const interruptedWorkItems = new WorkItemService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    relationshipAuthorizer:
      new EventStoreWorkItemRelationshipAuthorizer(events),
  });

  /** Create a local-human registry authority with a fresh request correlation ID. */
  const registryAuthority = () => ({
    tenantId: TENANT_ID,
    subjectId: SUBJECT_ID,
    actorId: SUBJECT_ID,
    correlationId: `correlation-${randomUUID()}`,
    classification: ["internal"],
  });
  let registry = await projectRegistry.load(registryAuthority());
  if (registry === undefined) {
    registry = (
      await projectRegistry.create(
        {
          project: {
            id: PROJECT_ID,
            name: "Welcome",
            organization: "Local",
            environment: "Development",
            dataClassification: "local",
            definitionSchemaVersion: 1,
            team: { consultants: [] },
          },
          expectedVersion: 0,
          idempotencyKey: "packaged-project-registry-bootstrap-v1",
          idempotencyFingerprint:
            "packaged-project-registry-bootstrap-v1-fingerprint",
        },
        registryAuthority(),
      )
    ).registry;
  }
  const projectGitHub = new ProjectGitHubService({
    events, clock: { now }, ids: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value).digest("hex"),
    ...(options.projectGitHub === undefined ? {} : { gateway: options.projectGitHub }),
  });
  const projectGitHubPublication = options.projectGit === undefined || projectWorkspaces === undefined ? undefined : new ProjectGitHubPublicationService({
    events, clock: { now }, ids: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value).digest("hex"),
    connections: projectGitHub, workspaces: projectWorkspaces, git: options.projectGit,
    ...(options.projectGitHubPublication === undefined ? {} : { gateway: options.projectGitHubPublication }),
  });
  // Bundled and external servers share the HTTP connection service; project bindings capture the selected configuration.
  const mcpConnections = options.mcpConnections ?? new HttpMcpClient({ limits, ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}) });
  const mcpSettings = new McpConnectionService({ events, clock: { now }, ids: { nextId: () => randomUUID() }, connections: mcpConnections, bundledServers: bundledMcpSettings() });
  const externalMemoryProvider = async (correlationId: string) =>
    (await mcpSettings.load({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, correlationId })).componentProviders?.memory;
  const mcpProjects = new McpProjectBindings(mcpSettings, { tenantId: TENANT_ID, subjectId: SUBJECT_ID }, options.diagnostics);
  const agentSignIn = options.agentSignIn === undefined ? undefined : new AgentSignInService({
    port: options.agentSignIn, onSignedIn: (kind, account) => scheduleManagerSignInRecovery(kind, account),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }) });
  const providerAccounts = new ProviderAccountService({
    ...(options.customModels === undefined ? {} : { customModels: options.customModels }),
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    ...(agentSignIn === undefined ? {} : { agentSignIn }),
    ...(options.planUsage === undefined ? {} : { planUsage: options.planUsage }),
    modelBrowser: options.providerModelBrowser ?? new OpenRouterModelCatalog(),
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    profileIds: { nextId: () => `provider-profile:${randomUUID()}` },
    sessionIds: { nextId: () => `provider-auth-session:${randomUUID()}` },
    drivers:
      options.providerAuthDrivers ?? new UnavailableProviderAuthDriverRegistry(),
    readiness: options.codingAgentReadiness ?? {
      snapshot: () => [],
      refresh: async () => [],
    },

    /** Count current roster references before allowing provider-profile removal. */
    async referenceCount(providerProfileId) {
      const current = await projectRegistry.load(registryAuthority());
      if (current === undefined) return 0;
      return current.projects.reduce((count, project) => {
        const agents = [
          ...(project.team.manager === undefined ? [] : [project.team.manager]),
          ...project.team.consultants,
        ];
        return count + agents.filter(
          (agent) => agent.providerProfileId === providerProfileId,
        ).length;
      }, 0);
    },
  });
  await reconcileProjectShells(registry, projections, SUBJECT_ID, now);
  const projectInputAttachments = new FileProjectInputAttachmentStore(
    join(options.dataRoot, "project-inputs"),
    () => limitAmount(limits, "attachmentMegabytes"),
  );
  const generatedChatImages = options.generatedChatImages ?? new FileGeneratedChatImageStore(
    join(options.dataRoot, "generated-chat-images"), () => limitAmount(limits, "generatedImageMegabytes"),
  );
  const projectReports = new FileProjectReportStore(join(options.dataRoot, "project-reports"));
  // ADR-350: screenshots from the agents' browser tests, kept for the phase review.
  const projectEvidence = new FileProjectEvidenceStore(join(options.dataRoot, "project-evidence"));
  // ADR-366: design screens drawn once per revision and kept as a cache, and design links for agents' own browsers.
  const designImageStore = new FileProjectDesignImageStore(join(options.dataRoot, "design-images"));
  // ADR-389 stage B: the images designs show are the project's own Inputs and delivered files, read through the artifact catalog as the human sees them.
  const designImageScope = (projectId: string) => ({ tenantId: TENANT_ID, projectId, inputs: "all" as const,
    authority: { tenantId: TENANT_ID, projectId, actorId: SUBJECT_ID, actorKind: "human" as const, correlationId: "design-images", classification: ["local"] } });
  const designImageSource: ProjectDesignImageSource = {
    async versions({ projectId }, images) {
      const addresses = images.map((image) => [image, projectDesignImageAddress(image).id] as const);
      const versions = await projectArtifactCatalog.versions(designImageScope(projectId), [...new Set(addresses.map(([, id]) => id))]);
      return new Map(addresses.flatMap(([image, id]) => versions.has(id) ? [[image, String(versions.get(id))] as const] : []));
    },
    async read({ projectId }, image) {
      const { id, path } = projectDesignImageAddress(image);
      const media = await projectArtifactCatalog.media(designImageScope(projectId), id, path === undefined ? {} : { path });
      // ADR-488: a WebP picture shows as well.
      return media.mediaType === "image/png" || media.mediaType === "image/jpeg" || media.mediaType === "image/gif" || media.mediaType === "image/webp"
        ? { content: media.content, mediaType: media.mediaType } : undefined;
    },
  };
  const designImages = options.designRender === undefined ? undefined : new ProjectDesignImageService({
    read: (_tenantId, projectId, name, revision) => projectDesigns.read(TENANT_ID, projectId, name, revision),
    renderer: options.designRender.renderer, grants: options.designRender.views, store: designImageStore, limits, images: designImageSource });
  const collaboration = new CollaborationService({
    reports: projectReports,
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (preimage) => createHash("sha256").update(preimage).digest("hex"),
    attachments: projectInputAttachments,
    limits,
    // One pass for every ref. `derivedFrom` admits up to 1,000 refs, so resolving them
    // individually meant up to 1,001 complete scans of an append-only feed in a single
    // request, each serialising every payload it read (NFR-PERF-001). The match itself is
    // unchanged: event id, aggregate id, or the ref quoted in the serialised payload.
    /** Resolve all requested references in one project-feed pass, stopping once every reference is found. */
    async sourceRefsResolve({ tenantId, projectId, sourceRefs }) {
      const resolved = new Set<string>();
      const pending = new Set(sourceRefs);
      if (pending.size === 0) return resolved;
      await visitCompleteProjectFeed({
        events,
        tenantId,
        projectId,

        /** Match pending references against event/aggregate IDs, then one serialized payload per event. */
        visit(event) {
          for (const ref of pending) {
            if (event.id === ref || event.aggregate.id === ref) {
              resolved.add(ref);
              pending.delete(ref);
            }
          }
          // Serialise at most once per event, and only for refs the identifiers missed.
          if (pending.size > 0) {
            const payload = JSON.stringify(event.payload);
            for (const ref of pending) {
              if (payload.includes(`"${ref}"`)) {
                resolved.add(ref);
                pending.delete(ref);
              }
            }
          }
          return pending.size === 0;
        },
      });
      return resolved;
    },
  });
  const projectMemoryInspector = new ProjectMemoryInspectorProjectionService({
    events,
    limits,
    digest: (content) => createHash("sha256").update(content, "utf8").digest("hex"),
  });

  /** Combine Orchestra-observed facts with retained memory records without loading report bodies into the projection. */
  const projectMemoryProjection = (input: {
    readonly communication?: ObservedCommunicationSource;
    readonly project: RegisteredProject;
    readonly requirementSets: readonly RequirementSetState[];
    readonly plans: readonly PlanVersionState[];
    readonly jira: ProjectJiraProjection;
    readonly events: readonly CommittedDomainEvent[];
    readonly observedAt: string;
    readonly retrieval?: boolean;
    readonly includeSavedNotes?: boolean;
  }) => [
    ...selectOrchestraObservedMemory({
      ...input,
      limits,
      digest: (content) =>
        createHash("sha256").update(content, "utf8").digest("hex"),
    }),
    ...(input.includeSavedNotes === false ? [] : selectProjectMemory(input.events, input.project.id, input.retrieval === true, limits)),
  ];
  const bridgeProjectRoomAppendTails = new Map<string, Promise<void>>();
  // ADR-382: what follows a submission or an Agent command (settlement, the Tasks it starts, joins, the Agent's notice) runs
  // here, one job at a time per project; no subagent update and no Agent call waits for it.
  const settlementQueue = new ProjectSettlementQueue({
    failed: (projectId, error) => void recordDiagnostic(options.diagnostics, { severity: "warning", code: "PROJECT_SETTLEMENT_JOB_FAILED",
      subsystem: "collaboration", stage: "settlementQueue", projectId, outcome: "failed", reasonCode: safeReasonCode(error) }),
  });
  let queueManagerDrivenTurn:
    | ((input: QueuedManagerTurn) => boolean)
    | undefined;
  /**
   * ADR-393: a human decision on something the coordinator asked or proposed belongs to the project session. Its attention
   * records that, so a restart queues it there too, and its wake-up runs in the project lane among the turns the human waits on.
   */
  const recordHumanDecision = (projectId: string, messageId: string) => managerAttention.reconcilePending(
    { sourceId: messageId, sourceKind: "humanMessage", sessionKind: "project" }, managerAttentionAuthority(projectId, messageId));
  const wakeForHumanDecision = (projectId: string, messageId: string, content: string): void => {
    queueManagerDrivenTurn?.({ projectId, sourceMessageId: messageId, content, trigger: "humanMessage", sessionKind: "project" });
  };
  // A restart reconstructs durable attention globally, but only an authenticated
  // presentation activation may release work for a project in this process.
  const activatedProjects = new Map<string, number>();
  // Read independent local consent again before each automatic handoff.
  const takeoverStore = new ProjectToolApproval({ events, now, nextId: () => `event-${randomUUID()}`, purpose: "managerTakeover" });
  const managerTakeover = {
    read: (projectId: string) => takeoverStore.read(TENANT_ID, projectId),
    async set(projectId: string, subjectId: string, command: Parameters<ProjectToolApproval["set"]>[3]) {
      const result = await takeoverStore.set(TENANT_ID, projectId, subjectId, command);
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
      return result;
    },
  };
  // Never infer takeover consent from tool permissions, One shot, or the passage of time.
  const automaticManagerId = async (project: RegisteredProject, items: ProjectJiraProjection["items"]) =>
    items.some(item => item.takeover) && (await managerTakeover.read(project.id).catch(() => undefined))?.enabled
      ? project.team.manager?.id : undefined;
  const approvalStore = new ProjectToolApproval({ events, now, nextId: () => `event-${randomUUID()}` });
  type Approval = Awaited<ReturnType<typeof approvalStore.read>>;
  const approvalState = new Map<string, Approval>();
  function observeApproval(projectId: string, saved: Approval): Approval {
    const latest = approvalState.get(projectId);
    if (latest && latest.version >= saved.version) return latest;
    approvalState.set(projectId, saved);
    options.nativeToolPermissions?.setProjectApproval(TENANT_ID, projectId, saved, async () => {
      const current = await approvalStore.read(TENANT_ID, projectId);
      return !closing && current.enabled && current.version === saved.version;
    });
    return saved;
  }
  const projectApproval = {
    async read(projectId: string) {
      const cached = approvalState.get(projectId);
      if (cached || !options.nativeToolPermissions || closing) return cached;
      try {
        return observeApproval(projectId, await approvalStore.read(TENANT_ID, projectId));
      } catch (error) {
        // Keep manual decisions available if the saved choice cannot be verified.
        void recordDiagnostic(options.diagnostics, { severity: "warning", code: "PROJECT_TOOL_APPROVAL_READ_FAILED",
          subsystem: "runtime", stage: "toolPermission", projectId, outcome: "failed", reasonCode: safeReasonCode(error) });
        return undefined;
      }
    },
    async set(projectId: string, subjectId: string, command: Parameters<typeof approvalStore.set>[3]) {
      if (closing || subjectId !== SUBJECT_ID) throw Object.assign(new Error("PROJECT_TOOL_APPROVAL_UNAVAILABLE"), { statusCode: 409 });
      try {
        const saved = await approvalStore.set(TENANT_ID, projectId, subjectId, command);
        return observeApproval(projectId, saved);
      } catch (error) {
        // Refresh after concurrent edits or an uncertain write. Automatic decisions always check durable consent.
        approvalState.delete(projectId);
        throw error;
      }
    },
  };
  // ADR-337: when each project became active in this process. The human's wait counts from then at the earliest, so time
  // with Orchestra closed or the project not yet resumed never counts toward a default.
  const projectActiveSince = new Map<string, string>();
  // UI-101/106, ADR-179: explicit activation survives incomplete setup within this
  // service instance. Readiness still fences execution; restart does not restore intent.
  const requestedProjectActivations = new Map<string, number>();
  const pendingProjectActivations = new Set<string>();
  const projectActivationRuns = new Map<string, Promise<void>>();
  // ADR-373: why a requested project has not started and when Orchestra tries again; cleared once it starts.
  const projectActivationFailures = new Map<string, { readonly revision: number; readonly reasonCode: string;
    readonly failedAt: string; readonly attempts: number; readonly retryAt?: string }>();
  const agentTaskContextReceipts = new AgentTaskContextReceiptService({
    events,
    diagnostic: (event) => recordDiagnostic(options.diagnostics, event),
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (preimage) =>
      createHash("sha256").update(preimage, "utf8").digest("hex"),
    signer: {
      algorithm: "Ed25519",
      issuer: "orchestra-mode-a",
      keyId: contextSigningKeys.keyId,
      sign: (preimage) =>
        sign(
          null,
          Buffer.from(preimage, "utf8"),
          contextSigningKeys.privateKey,
        ).toString("base64url"),
    },
  });
  const taskWorkingSets = new TaskWorkingSetCheckpointService({
    events,
    clock: { now },
    checkpointIds: {
      nextId: () => `task-working-set:${randomUUID()}`,
    },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (preimage) =>
      createHash("sha256").update(preimage, "utf8").digest("hex"),
    integrityProvider: {
      digest: (preimage) =>
        `sha256:${createHash("sha256").update(preimage, "utf8").digest("hex")}`,
      seal: (preimage) => ({
        method: "signature" as const,
        algorithm: "Ed25519" as const,
        issuer: "orchestra-mode-a",
        keyId: contextSigningKeys.keyId,
        signature: sign(
          null,
          Buffer.from(preimage, "utf8"),
          contextSigningKeys.privateKey,
        ).toString("base64url"),
      }),
      verify: ({ preimage, integrity }) =>
        integrity.method === "signature" &&
        integrity.issuer === "orchestra-mode-a" &&
        verifyContextSignature(integrity.keyId, preimage, integrity.signature),
    },
    contextReceiptVerifier: {
      verify: ({ preimage, algorithm, issuer, keyId, signature }) =>
        algorithm === "Ed25519" &&
        issuer === "orchestra-mode-a" &&
        verifyContextSignature(keyId, preimage, signature),
    },
    contentInspector: {
      inspect: ({ value }) => unsafeWorkingSetContent(value),
    },
    policy: {
      policyVersion: "task-working-set-policy-v1",
      allowedClassifications: ["internal"],
      maxWorkUnits: 128,
      maxObservations: 128,
      maxVerifications: 128,
      maxUnresolvedItems: 128,
      maxChangedResources: 128,
      maxReferencesPerItem: 64,
      maxSubjectRevisions: 256,
      maxFieldCharacters: 4_096,
      maxCheckpointBytes: 256 * 1_024,
      maxRetentionMs: 30 * 24 * 60 * 60 * 1_000,
    },
    retentionMs: 7 * 24 * 60 * 60 * 1_000,
  });
  const taskWorkingSetContinuity = new TaskWorkingSetContinuityService({
    checkpoints: taskWorkingSets,
    clock: { now },
    snapshot: captureSelectedWorkspaceEvidence,
    evidenceWarning: ({ projectId, taskId, fileCount }) => recordDiagnostic(options.diagnostics, {
      severity: "warning", code: "TASK_WORKING_SET_EVIDENCE_UNAVAILABLE", subsystem: "runtime",
      stage: "workingSetRehydration", projectId, workItemId: taskId,
      counters: { fileCount },
    }),
    projectJira: async (projectId) => {
      const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
      return projectJira(projectJiraSources(page.events), { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
    },
  });
  /** Recheck Manager identity and project revision independently of activation state. */
  const currentManagerBinding = async (binding: ManagerContextBridgeBinding): Promise<boolean> => {
    const current = await projectRegistry.load(registryAuthority());
    const project = current?.projects.find(({ id }) => id === binding.projectId);
    return !closing && project !== undefined && project.revision === binding.projectRevision &&
      project.team.manager?.id === binding.agentId;
  };
  /** Release HTTP sessions and managed server ownership when the corresponding bridge grant is revoked. */
  const onMcpSessionRevoked = (subjectId: string): void => {
    void (async () => {
      await mcpConnections.closeSession(subjectId);
      await options.managedMcp?.closeSession(subjectId);
    })().catch(() => recordDiagnostic(options.diagnostics, { severity: "warning", subsystem: "toolGateway", code: "MCP_SESSION_CLEANUP_FAILED", stage: "close", runtimeSessionId: subjectId }));
  };
  const managerContextBridge = new ManagerContextBridgeService({
    onSessionRevoked: onMcpSessionRevoked,
    command: (...args) => managerMcp.command(...args),
    tenantId: TENANT_ID,
    nextId: randomUUID,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    capabilities: {

      /** Issue a random Manager bridge bearer token while retaining only its digest for matching. */
      issue() {
        const bearerToken = randomBytes(32).toString("base64url");
        return { bearerToken, tokenDigest: createHash("sha256").update(bearerToken, "utf8").digest("base64url") };
      },

      /** Compare a Manager token’s digest in constant time after validating equal byte length. */
      matches(candidate, expectedDigest) {
        const actual = createHash("sha256").update(candidate, "utf8").digest();
        const expected = Buffer.from(expectedDigest, "base64url");
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      },
    },

    /** Require the current Manager/project revision and completed activation before accepting Manager commands. */
    async isCurrent(binding) {
      return await currentManagerBinding(binding) && activatedProjects.get(binding.projectId) === binding.projectRevision;
    },
    /** Allow MCP setup during an explicitly requested activation while retaining the current Manager and project revision fence. */
    async isConfigurationCurrent(binding) {
      return await currentManagerBinding(binding) &&
        (activatedProjects.get(binding.projectId) === binding.projectRevision ||
          requestedProjectActivations.get(binding.projectId) === binding.projectRevision);
    },
  });
  const projectReadContextBridge = new ProjectReadContextBridgeService({
    onSessionRevoked: onMcpSessionRevoked,
    tenantId: TENANT_ID, nextId: randomUUID,
    digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    capabilities: {
      /** Issue a separate random project-read bridge capability for a consultation context. */
      issue() {
        const bearerToken = randomBytes(32).toString("base64url");
        return { bearerToken, tokenDigest: createHash("sha256").update(bearerToken, "utf8").digest("base64url") };
      },
      /** Compare a consultation read token’s digest in constant time after validating equal byte length. */
      matches(candidate, expectedDigest) {
        const actual = createHash("sha256").update(candidate, "utf8").digest();
        const expected = Buffer.from(expectedDigest, "base64url");
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      },
    },
    /** Require the activated project, current consultant and exact unfinished consultation round/context receipt. */
    async isCurrent(binding) {
      const registry = await projectRegistry.load(registryAuthority());
      const project = registry?.projects.find(item => item.id === binding.projectId);
      if (project === undefined || project.revision !== binding.projectRevision ||
          activatedProjects.get(project.id) !== project.revision ||
          resolveSubagent(project.team, binding.agentId) === undefined) return false;
      const consultation = await consultationService.read(TENANT_ID, binding.consultationId);
      return consultation !== undefined && consultation.projectId === binding.projectId && consultation.status === "active" &&
        consultation.contextReceiptId === binding.contextReceiptId &&
        (consultation.currentRound ?? 1) === binding.round &&
        consultation.specification.participants.some(participant => participant.logicalAgentId === binding.agentId) &&
        !consultation.responses.some(response => response.participantId === binding.agentId && response.round === binding.round) &&
        !consultation.failures.some(failure => failure.participantId === binding.agentId && (failure.round ?? 1) === binding.round);
    },
  });
  /** ADR-482: bound once the Preview supervisor exists; a Task's own Previews end with its attempt's bridge grant. */
  let stopTaskPreviews: ((attemptId: string) => Promise<void>) | undefined;
  const agentBridge = new AgentBridgeService({
    onSessionRevoked: (subjectId, attemptId) => {
      onMcpSessionRevoked(subjectId);
      void stopTaskPreviews?.(attemptId).catch(() => recordDiagnostic(options.diagnostics, {
        severity: "warning", subsystem: "runtime", code: "DELIVERY_PREVIEW_TASK_CLEANUP_FAILED", stage: "deliveryPreview", attemptId }));
    },
    tenantId: TENANT_ID,
    committedSubmission: packet => consultantTasks.committedSubmission(packet),
    // ADR-380: authority only (owner, handover generation, open Task, active project); other Task changes never refuse.
    validateTaskAuthority: async packet => {
      const state = await consultantTasks.validate(packet);
      if (packet.task.assignmentGeneration !== state.assignmentGeneration ||
          activatedProjects.get(state.projectId) === undefined) throw new Error("CONSULTANT_TASK_BINDING_STALE");
    },
    contextReceipts: agentTaskContextReceipts,
    capabilities: {

      /** Issue an attempt bridge bearer token and its digest without embedding authority in the token text. */
      issue() {
        const bearerToken = randomBytes(32).toString("base64url");
        return {
          bearerToken,
          tokenDigest: createHash("sha256")
            .update(bearerToken, "utf8")
            .digest("base64url"),
        };
      },

      /** Compare the attempt token digest in constant time after checking its decoded length. */
      matches(candidate, expectedDigest) {
        const actual = createHash("sha256")
          .update(candidate, "utf8")
          .digest();
        const expected = Buffer.from(expectedDigest, "base64url");
        return (
          actual.length === expected.length &&
          timingSafeEqual(actual, expected)
        );
      },
    },
    updates: {
      /** Serialize typed consultant updates per project, revalidate Task ownership inside the queue, and durably deliver decision-bearing attention after chat append. */
      append({ packet, update }, onCommitted) {
        const workItemId = packet.task.workItemId;
        const projectId = packet.task.scope.projectId;
        const previous =
          bridgeProjectRoomAppendTails.get(projectId) ?? Promise.resolve();
        const delivery = previous
          .catch(() => undefined)
          .then(async () => {
            const current = await projectRegistry.load(registryAuthority());
            const project = current?.projects.find(
              ({ id }) => id === projectId,
            );
            if (project === undefined) {
              throw new Error("AGENT_BRIDGE_PROJECT_MISSING");
            }
            if (update.suggestedRespondent !== undefined) {
              const suggested = resolveSubagent(project.team, update.suggestedRespondent);
              if (
                update.kind !== "question" ||
                suggested === undefined ||
                suggested.id === packet.agentId
              ) {
                throw new Error(
                  "AGENT_QUESTION_SUGGESTED_RESPONDENT_INVALID",
                );
              }
            }
            await ensureProjectRoom(project);
            // PM-125/134: questions, blockers and progress must obey
            // the same Task fence as submissions, including same-owner recovery.
            // Check inside the serialized append so queued old-owner updates
            // cannot bypass the current assignment/contract binding.
            if (update.kind !== "submission") await consultantTasks.validate(packet);
            const content = agentUpdateMessage({
              kind: update.kind,
              summary: update.summary,
              workItemKey: packet.task.workItemKey,
              workItemId,
            });
            const messageId = await postChannelMessageWithRetry(
              collaboration,
              {
                channelId: projectRoomChannelId(TENANT_ID, projectId),
                content,
                consultantUpdate: {
                  ...(update.kind !== "submission" ? {} : { submissionId: `submission:${createHash("sha256").update(JSON.stringify([packet.task.workItemId, update.idempotencyKey])).digest("hex")}` }),
                  ...(update.workReport?.repositoryChanges === undefined ? {} : {
                    repositoryDelivery: update.workReport.repositoryChanges.mode === "keepUncommitted" ? "uncommitted" as const : "committed" as const,
                  }),
                  workItemId,
                  kind: update.kind,
                  summary: update.summary,
                  artifactRefs: [...update.artifactRefs],
                  checkRefs: [...update.checkRefs],
                  evidenceRefs: [...(update.evidenceRefs ?? [])],
                  risks: [...(update.risks ?? [])],
                  ...(update.suggestedRespondent === undefined
                    ? {}
                    : { suggestedRespondent: update.suggestedRespondent }),
                },
                ...(update.kind === "progress"
                  ? {
                      publicProcessNote: {
                        kind: "consultantProgress" as const,
                        summary: update.summary,
                      },
                    }
                  : {}),
                idempotencyKey: update.idempotencyKey,
                missingChannelCode: "AGENT_BRIDGE_PROJECT_ROOM_MISSING",
              },
              {
                tenantId: TENANT_ID,
                projectId,
                actorId: packet.agentId,
                actorKind: "agent",
                correlationId: packet.task.scope.journeyId,
                classification: ["internal"],
                ...agentRuntimeAttribution(packet),
              },
            );
            // The report and typed chat message are durable. Settlement may start
            // other Tasks or checks; it must not hold the owner's terminal ACK open.
            if (update.kind === "submission") onCommitted?.({ eventRef: messageId });
            return { project, content, messageId };
          });
        const append = delivery.then(async ({ project, content, messageId }) => {
          // Startup reconciliation reads the committed report/chat outbox.
          // A later bookkeeping failure cannot revoke the delivered result.
          const followUpFailed = (error: unknown) => recordDiagnostic(options.diagnostics, {
            severity: "warning", code: "PROJECT_CHAT_AGENT_RESULT_FOLLOWUP_FAILED",
            subsystem: "collaboration", stage: "resultDelivery", projectId, workItemId,
            attemptId: packet.attemptId, operationId: messageId,
            outcome: "degraded", reasonCode: safeReasonCode(error),
          });
          try {
            projectionInvalidations.publish({
              tenantId: TENANT_ID,
              scope: { kind: "project", resourceId: projectId },
            });
            await recordDiagnostic(options.diagnostics, {
              severity: "info",
              code: "PROJECT_CHAT_AGENT_RESULT_COMMITTED",
              subsystem: "collaboration",
              stage: "resultDelivery",
              projectId,
              channelId: projectRoomChannelId(TENANT_ID, projectId),
              workItemId,
              attemptId: packet.attemptId,
              operationId: messageId,
              outcome: "succeeded",
            });
            // Progress is already projected directly into the shared UI from
            // the consultant-authored message. It is non-decision-bearing and
            // must not spend another CLI turn merely so the Manager repeats it.
            const humanDirected = packet.task.executionContract?.humanDirection !== undefined;
            // ADR-382: a submission's settlement and the Agent's notice of it run on the project's settlement queue, one job at a
            // time per project and drained at shutdown; no update and no Agent call waits for them. A question or blocker reaches
            // the Agent here.
            const followUp = async (): Promise<void> => {
              // Jobs queued before this one may have run meanwhile, so a submission settles the project as it is now.
              const settling = update.kind !== "submission" ? project
                : (await projectRegistry.load(registryAuthority()))?.projects.find(({ id }) => id === projectId);
              if (settling === undefined) return;
              // P10TERMINALDELIVERY-01: persist/acknowledge the report before checks,
              // merging and routine closure. Startup also resumes submitted results.
              if (update.kind === "submission") await consultantTasks.settleSubmission(packet);
              if (humanDirected && update.kind === "submission") await settleHumanTask(settling, workItemId);
              // Keep a failed settlement decision-bearing; the committed owner result is never discarded.
              // ADR-326: the pass learns which Task was just submitted, so the Agent hears that it finished.
              // A managed Task can depend on a human-directed result. Wake it after human settlement,
              // while only managed submissions take part in request check-ins and joins.
              const autoSettled = update.kind === "submission" &&
                (await settleManagedTasks(settling, humanDirected ? undefined : workItemId)).has(workItemId);
              if (update.kind !== "progress" && !humanDirected && !autoSettled) {
                await managerAttention.recordPending(
                  {
                    sourceId: messageId,
                    sourceKind: "consultantUpdate",
                    consultantUpdate: {
                      authorId: packet.agentId,
                      workItemId,
                      kind: update.kind,
                      summary: update.summary,
                      artifactRefs: [...update.artifactRefs],
                      checkRefs: [...update.checkRefs],
                      evidenceRefs: [...(update.evidenceRefs ?? [])],
                      risks: [...(update.risks ?? [])],
                      ...(update.suggestedRespondent === undefined
                        ? {}
                        : { suggestedRespondent: update.suggestedRespondent }),
                      committedAt:
                        (await collaboration.readChannel(
                          projectRoomChannelId(TENANT_ID, projectId),
                          {
                            tenantId: TENANT_ID,
                            projectId,
                            actorId: packet.agentId,
                            actorKind: "agent",
                            correlationId: packet.task.scope.journeyId,
                            classification: ["internal"],
                          },
                        ))?.messages.find(
                          ({ messageId: candidate }) => candidate === messageId,
                        )?.committedAt ?? now(),
                    },
                  },
                  managerAttentionAuthority(projectId, messageId),
                );
                queueManagerDrivenTurn?.({
                  projectId,
                  sourceMessageId: messageId,
                  content,
                  trigger: "consultantUpdate",
                });
              }
            };
            if (update.kind !== "submission") await followUp();
            else void settlementQueue.queue(projectId, () => followUp().catch(async (error: unknown) => { await followUpFailed(error); }));
          } catch (error) {
            if (update.kind !== "submission") throw error;
            await followUpFailed(error);
          }
          return { eventRef: messageId };
        });
        const tail = delivery.then(() => undefined, () => undefined).finally(() => {
          if (bridgeProjectRoomAppendTails.get(projectId) === tail) bridgeProjectRoomAppendTails.delete(projectId);
        });
        bridgeProjectRoomAppendTails.set(projectId, tail);
        return append;
      },
    },
  });
  let agentBridgeBaseUrl: string | undefined;
  let workRuntime:
    | ManagedWorkExecutorPort
    | {
        readonly executor: ManagedWorkExecutorPort;
        readonly availability?: (
          projectId: string,
        ) => Promise<{ readonly available: boolean; readonly reason?: string }>;
        readonly outputFiles?: (
          projectId: string,
        ) => Promise<readonly string[]>;
        readonly ensureOutputDirectory?: (projectId: string) => Promise<string>;
        readonly outputRoot?: (projectId: string) => string | undefined | Promise<string | undefined>;
        readonly savedStaticPreviewRoot?: (projectId: string) => Promise<string | undefined>;
        readonly saveReadyStaticPreview?: (projectId: string, sourceRoot: string, isCurrent: () => boolean) => Promise<void>;
        readonly outputCustody?: import("../../ports/index.js").ProjectOutputCustodyPort;
        readonly workingOutputFiles?: (
          projectId: string,
          attemptId: string,
        ) => Promise<readonly string[]>;
        readonly inheritedSceneSources?: (
          projectId: string,
          attemptId: string,
        ) => Promise<DependencyOutput | undefined>;
        readonly workingOutputRoot?: (
          projectId: string,
          attemptId: string,
        ) => Promise<string | undefined>;
        readonly prepareOutputSubmission?: (input: {
          readonly projectId: string;
          readonly attemptId: string;
          readonly action?: "work" | "publishPreview" | "verifyPreview";
          readonly forPreview?: boolean;
          readonly previewScope?: "task";
          readonly reportedFiles?: readonly { readonly path: string; readonly digest: string }[];
          readonly artifactPolicy?:
            | "evidenceOnly"
            | "workspaceChanges"
            | "projectOutput";
        }) => Promise<{ readonly revision: string; readonly path: string } | null>;
        readonly managerTurns?: ManagerTurnPort;
        readonly consultationExecutor?: ConsultationExecutorPort;
        readonly agentAttemptControls?: AgentAttemptControlPort;
      }
    | undefined = options.workExecutor;
  if (
    workRuntime === undefined &&
    options.workExecutorFactory !== undefined
  ) {
    try {
      workRuntime = await options.workExecutorFactory({
        assertExecutionRunning: (projectId, agentId) => executionControl.assertRunning(projectId, agentId),
        dependencyOutput: async (projectId, workItemId) => {
          if (!managerJiraCommands || !artifactReviews) return;
          const tasks = (await readManagerTaskSources(projectId, false)).map(source => source.state);
          const owner = tasks.find(task => task.id === workItemId);
          if (!owner?.links.some(link => link.sourceId === workItemId && link.kind === "depends_on" && link.hard)) return;
          const mode = await readPhaseMode(projectId);
          if (mode !== "oneShot") return;
          // A dependency can start on the same wake as the preceding settlement.
          await syncProjectAssets(projectId);
          const [reviews, plan, groups] = await Promise.all([
            readArtifactReviews(events, TENANT_ID, projectId), projectPlanCommands.read(TENANT_ID, projectId),
            managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId }),
          ]);
          return dependencyOutput(projectId, TENANT_ID, workItemId, tasks,
            { ...availableReviewAssets(reviews, mode, plan), mode }, new Set(groups.flatMap(group => group.manualWorkItemIds)),
            value => createHash("sha256").update(value, "utf8").digest("hex"));
        },
        selectedOutputRevision: async (projectId) => (await readProjectOutputSelection(events, TENANT_ID, projectId))?.revision ?? undefined,
        ...(options.projectGit === undefined || projectWorkspaces === undefined ? {} : {
          projectGit: options.projectGit,
          validateGitContract: (projectId, git) => projectWorkspaces.validateContract(projectId, git, TENANT_ID),
        }),
        taskContext: new CodingAgentTaskContextService({
          hierarchyJournal: managerHierarchyJournal,
          requirementSets: requirementSetService,
          digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
          uuid: (scope) => uuidv5(scope, uuidv5.URL),
        }),
        agentBridge,
        terminalSubmissions: async binding => {
          if (binding.tenantId !== TENANT_ID) return [];
          const managerRequests = await ManagerMcpService.completedRuntimeRequests({ journal: managerHierarchyJournal,
            digest: value => createHash("sha256").update(value, "utf8").digest("hex") }, binding);
          const state = await interruptedWorkItems.read(binding.taskId, {
            tenantId: binding.tenantId, projectId: binding.projectId, workspaceId: `workspace:${binding.projectId}`,
            actor: { kind: "service", id: "runtime-terminal-reconciliation" },
            correlationId: `terminal-receipt:${binding.taskId}`, classification: ["internal"], aclSnapshotId: "acl:manager-jira",
            retentionPolicyId: "retention:manager-jira", permissions: ["workItem:write"],
          });
          if (!state || state.projectId !== binding.projectId) return managerRequests;
          return [...managerRequests, ...state.submissions.flatMap(submission => {
            const proof = submission.terminalRequest;
            if (!proof || !submission.notificationKey || submission.submittedBy.kind !== "agent" ||
                !submission.submittedBy.agentAttemptId || !isDeepStrictEqual(proof.binding, binding) ||
                proof.requestIdentityHash !== createHash("sha256").update(JSON.stringify([
                  proof.binding, "POST", "/agent/v1/updates", submission.notificationKey,
                ])).digest("hex")) return [];
            return [structuredClone(proof)];
          })];
        },
        managerContextBridge,
        projectReadContextBridge,
        taskWorkingSetContinuity,
        refreshTaskContext,
        agentPublicActivity,
        assertProjectBudget: binding => projectBudget.assertAvailable(binding),
        providerRequestLimit: async () => (await taskTokenBudget.settings()).executionRequestLimit,
        providerRequestLimitScope: async () => (await taskTokenBudget.settings()).taskTokenLimit === null ? "all" : "unreportedUsage",
        isMediaProject: async projectId => {
          const kind = latestJourneyKind(await readJourneyMessages(projectId));
          return kind === "game" || kind === "video" || kind === "model";
        },
        limits,
        blockedMcpServers: (projectId) => agentTools.blocked(projectId),
        /** REQ-1/FR-COST-003: persist normalized provider usage attributed to the exact attempt. */
        captureUsage: (observation) => {
          usageTelemetryService.captureEvent(
            {
              tenantId: observation.binding.tenantId,
              projectId: observation.binding.projectId,
              taskId: observation.binding.taskId,
              attemptId: observation.binding.attemptId,
              turnId: observation.turnId,
              ...(observation.eventId === undefined ? {} : { eventId: observation.eventId }),
              provider: observation.provider,
              model: observation.model,
            },
            observation.raw as Parameters<typeof usageTelemetryService.captureEvent>[1],
          );
          enforceTaskTokenBudget(observation.binding);
        },
        providerBindingReady: async (providerProfileId, runtimeKind, options) => {
          const input = { providerProfileId, runtimeKind };
          const authority = { tenantId: TENANT_ID, subjectId: SUBJECT_ID };
          const ready = await providerAccounts.executionBindingReady(input, authority, options);
          if (!ready && providerAccounts.signInRequired(input, authority)) throw new Error("PROJECT_RUNTIME_NOT_AUTHENTICATED");
          return ready;
        },
        customModelBinding: (profileId, modelId) => providerAccounts.customModelBinding(profileId, modelId, { tenantId: TENANT_ID, subjectId: SUBJECT_ID }),
        providerCredentialBinding: (providerProfileId, runtimeKind) =>
          providerAccounts.executionCredentialBinding(
            { providerProfileId, runtimeKind },
            { tenantId: TENANT_ID, subjectId: SUBJECT_ID },
          ),
        recordProviderFailure: (input) =>
          providerAccounts.recordExecutionFailure(input),

        /** Notify project-scoped read models when runtime readiness or attempt activity changes. */
        invalidateProjectProjection(projectId) {
          projectionInvalidations.publish({
            tenantId: TENANT_ID,
            scope: { kind: "project", resourceId: projectId },
          });
        },
        projectInputAttachments,
        readReviewedAsset: async (projectId, pin, batch) => {
          if (!artifactReviews) throw new Error("REVIEWED_ASSET_STORE_UNAVAILABLE");
          await assertCurrentAssetUse(projectId, [pin]);
          const snapshot = await readArtifactReviews(events, TENANT_ID, projectId, pin.reviewVersion);
          return reviewedAssetInput(snapshot, pin, source => artifactReviews.file(projectId, source, batch),
            (source, path) => projectOutputFiles.read(projectId, path, undefined, source));
        },
        agentBridgeEndpoint: () => {
          if (agentBridgeBaseUrl === undefined) {
            throw new Error("AGENT_BRIDGE_LISTENER_NOT_READY");
          }
          return agentBridgeBaseUrl;
        },
        dataRoot: options.dataRoot,
        now,

        /** Read the current registry project for exact executor binding. */
        async loadProject(projectId) {
          const current = await projectRegistry.load(registryAuthority());
          return current?.projects.find(({ id }) => id === projectId);
        },
      });
    } catch (error) {
      await recordDiagnostic(options.diagnostics, {
        severity: "warning",
        code: "WORK_EXECUTOR_UNAVAILABLE",
        stage: "executorComposition",
        processId,
        reasonCode:
          error instanceof Error ? error.message : "UNKNOWN_COMPOSITION_FAILURE",
      });
    }
  }
  const unbudgetedWorkExecutor =
    workRuntime !== undefined &&
    "executor" in workRuntime
      ? workRuntime.executor
      : workRuntime;
  // ADR-256: execute, continue, recover and retry preflight all pass the Task token budget.
  // ADR-354: and a research Task's turn starts only while its run is running.
  const workExecutor = unbudgetedWorkExecutor === undefined ? undefined
    : withResearchRuns(withTaskTokenBudget(unbudgetedWorkExecutor, taskTokenBudget, TENANT_ID, projectBudget), researchRunGate(researchRunService, TENANT_ID,
      (_projectId, taskId) => ({ actor: { kind: "system", id: "orchestra" }, correlationId: `correlation:research-start:${taskId}`, classification: ["internal"] }),
      ({ projectId, taskId }) => void recordDiagnostic(options.diagnostics, { severity: "info", code: "RESEARCH_RUN_STARTED", subsystem: "runtime",
        stage: "researchRun:start", projectId, workItemId: taskId, outcome: "succeeded" })));
  const workOutputFiles =
    workRuntime !== undefined &&
    "outputFiles" in workRuntime &&
    typeof workRuntime.outputFiles === "function"
      ? workRuntime.outputFiles
      : undefined;
  /** Create the managed output directory even when no work executor currently provides output custody. */
  const ensureProjectOutput = async (projectId: string): Promise<string> => {
    if (workRuntime !== undefined && "ensureOutputDirectory" in workRuntime && typeof workRuntime.ensureOutputDirectory === "function") return workRuntime.ensureOutputDirectory(projectId);
    const path = join(options.dataRoot, "project-output", createHash("sha256").update(projectId).digest("hex"));
    await mkdir(path, { recursive: true });
    return path;
  };
  const workOutputRoot =
    workRuntime !== undefined &&
    "outputRoot" in workRuntime &&
    typeof workRuntime.outputRoot === "function"
      ? workRuntime.outputRoot
      : undefined;
  const workWorkingOutputFiles =
    workRuntime !== undefined &&
    "workingOutputFiles" in workRuntime &&
    typeof workRuntime.workingOutputFiles === "function"
      ? workRuntime.workingOutputFiles
      : undefined;
  const workWorkingOutputRoot =
    workRuntime !== undefined &&
    "workingOutputRoot" in workRuntime &&
    typeof workRuntime.workingOutputRoot === "function"
      ? workRuntime.workingOutputRoot
      : undefined;
  const inheritedSceneSources =
    workRuntime !== undefined &&
    "inheritedSceneSources" in workRuntime &&
    typeof workRuntime.inheritedSceneSources === "function"
      ? workRuntime.inheritedSceneSources
      : undefined;
  const prepareOutputSubmission =
    workRuntime !== undefined &&
    "prepareOutputSubmission" in workRuntime &&
    typeof workRuntime.prepareOutputSubmission === "function"
      ? workRuntime.prepareOutputSubmission
      : undefined;
  const deleteProjectData =
    workRuntime !== undefined &&
    "deleteProjectData" in workRuntime &&
    typeof workRuntime.deleteProjectData === "function"
      ? workRuntime.deleteProjectData
      : undefined;
  const outputCustody = workRuntime !== undefined && "outputCustody" in workRuntime ? workRuntime.outputCustody : undefined;
  const projectOutputs = outputCustody === undefined ? undefined : new ProjectOutputService({
    events, clock: { now }, ids: { nextId: () => `event-${randomUUID()}` }, custody: outputCustody,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    readTask: (tenantId, projectId, workItemId) => interruptedWorkItems.read(workItemId, {
      tenantId, projectId, workspaceId: `workspace:${projectId}`, actor: { kind: "service", id: "project-output-custody" },
      correlationId: `output:${workItemId}`, classification: ["internal"], aclSnapshotId: "acl:manager-jira",
      retentionPolicyId: "retention:manager-jira", permissions: ["workItem:write"],
    }),
  });

  /** ADR-420: the files the human gave a project, as the catalog lists its Inputs, for the Tasks that cite them. */
  const projectInputsOf = async (projectId: string) =>
    projectArtifactInputs((await readSnapshotEvents({ projectId, activityLimit: 1 })).events, projectId);
  // ADR-316: one artifact catalog over the stores that keep each artifact, for the agents' tools and the Artifacts menu's lists (ADR-407)
  // (step 2). A report read keeps its memory standing checks; ADR-360 step 4: designs are Design artifacts.
  const projectArtifactCatalog = new ProjectArtifactCatalog<CollaborationAuthority>({
    sources: async (projectId) => {
      const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
      return { inputs: projectArtifactInputs(page.events, projectId), memory: selectProjectMemory(page.events, projectId, true),
        diagrams: latestProjectDiagrams(page.events, projectId), designs: latestProjectDesigns(page.events, projectId),
        outputs: await projectOutputs?.context(TENANT_ID, projectId,
          projectJiraSources(page.events).filter(item => !["epic", "feature"].includes(item.state.kind)).map(item => item.state.id)) };
    },
    readInput: (projectId, attachmentId) => projectInputAttachments.readBytes({ projectId, attachmentId }),
    readReport: async (recordId, authority) => (await collaboration.readReport(recordId, authority)).content,
    readDiagram: (_tenantId, projectId, name, revision) => projectDiagrams.read(TENANT_ID, projectId, name, revision),
    readDesign: (_tenantId, projectId, name, revision) => projectDesigns.read(TENANT_ID, projectId, name, revision),
    readOutputFile: async (projectId, reference, path) => {
      if (projectOutputs === undefined) throw new Error("PROJECT_OUTPUT_STORE_UNAVAILABLE");
      const stored = await projectOutputs.read(TENANT_ID, projectId, reference);
      return new ProjectOutputFileReader(() => stored.root, limits).read(projectId, path, undefined, reference);
    },
    readOutputMedia: async (projectId, reference, path) => {
      if (projectOutputs === undefined) throw new Error("PROJECT_OUTPUT_STORE_UNAVAILABLE");
      const stored = await projectOutputs.read(TENANT_ID, projectId, reference);
      // Large submissions carry a shortened list in the catalog. Only the verified revision has every name.
      const selected = path.startsWith("output/") ? submittedMediaPath(new Set(stored.files), path) : path;
      return new ProjectOutputFileReader(() => stored.root, limits).readMedia(projectId, selected, undefined, reference);
    },
    limits,
  });

  /** Output operations require the currently activated registry revision. */
  const requireCurrentOutputAuthority = (project: RegisteredProject) => {
    if (activatedProjects.get(project.id) !== project.revision) throw new Error("PROJECT_OUTPUT_PROJECT_NOT_CURRENT_OR_ACTIVE");
  };
  const verifiedGames = projectOutputs && new VerifiedGameBuilds(TENANT_ID,
    async projectId => latestJourneyKind(await readJourneyMessages(projectId)) === "game"
      ? (await readManagerTaskSources(projectId, false)).map(source => source.state) : [], projectOutputs);
  const deliveryPreview = new DeliveryPreviewSupervisor({
    ...(verifiedGames && { verifiedBuildFor: (projectId: string) => verifiedGames.resolve(projectId) }),
    rootFor: (projectId) => workOutputRoot?.(projectId),
    ...(workRuntime && "savedStaticPreviewRoot" in workRuntime && workRuntime.savedStaticPreviewRoot
      ? { savedStaticRootFor: workRuntime.savedStaticPreviewRoot } : {}),
    ...(workRuntime && "saveReadyStaticPreview" in workRuntime && workRuntime.saveReadyStaticPreview
      ? { saveReadyStaticPreview: workRuntime.saveReadyStaticPreview } : {}),
    ...(options.nodePreviewRuntime === undefined
      ? {}
      : { nodeRuntime: options.nodePreviewRuntime }),
    ...(options.diagnostics === undefined
      ? {}
      : { diagnostics: options.diagnostics }),
    now,
    limits,
  });
  // Inspection never takes over the user's Preview, even for a historical comparison. Deduplicate
  // concurrent requests, then retain only the sealed submission as the durable source of truth.
  const gameRenderer = options.designRender?.renderer;
  const inspections = new Map<string, ReturnType<NonNullable<NonNullable<typeof gameRenderer>["models"]>>>();
  const inspectGame = async (projectId: string, revision: string) => {
    const key = JSON.stringify([projectId, revision]);
    const pending = inspections.get(key);
    if (pending) return pending;
    const run = (async () => {
      const source = await verifiedGames?.resolve(projectId, revision);
      if (!source || !gameRenderer?.models) reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
      const maxBytes = Math.min(8 * 1024 * 1024, limitAmount(limits, "designImageMegabytes"));
      const saved = await designImageStore.gameModels(projectId, revision, maxBytes);
      if (saved) return saved;
      const isolated = new DeliveryPreviewSupervisor({ rootFor: () => source.root, limits });
      try {
        const view = await isolated.start(projectId);
        if (view.state !== "ready" || !view.url) reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
        const models = await gameRenderer.models({ url: view.url, timeoutMs: limitAmount(limits, "designRenderSeconds"), maxBytes });
        if (models.length && !closing) {
          await designImageStore.keepGameModels(projectId, revision, models).catch(() => recordDiagnostic(options.diagnostics, {
            severity: "warning", code: "GAME_MODEL_CACHE_FAILED", subsystem: "runtime", stage: "artifacts:models", projectId, outcome: "failed" }));
        }
        return models;
      } finally { await isolated.close(); }
    })();
    inspections.set(key, run);
    try { return await run; }
    catch (error) {
      await recordDiagnostic(options.diagnostics, { severity: "warning", code: "GAME_MODEL_INSPECTION_FAILED",
        subsystem: "runtime", stage: "artifacts:models", projectId, outcome: "failed", reasonCode: safeReasonCode(error) });
      throw error;
    } finally { inspections.delete(key); }
  };
  // ADR-498: the project's own Preview page drawn by the packaged Chromium for pointing; never a Task's Preview.
  const previewSnapshots = options.designRender?.renderer.snapshot === undefined ? undefined : new PreviewSnapshotService({
    observe: (projectId) => deliveryPreview.observe(projectId), renderer: options.designRender.renderer, limits });
  stopTaskPreviews = (attemptId) => deliveryPreview.stopAttempt(attemptId);
  const desktopControl = new DesktopControlSupervisor({ now });
  const managerTurns =
    workRuntime !== undefined &&
    "managerTurns" in workRuntime
      ? workRuntime.managerTurns
      : undefined;
  const consultationExecutor =
    workRuntime !== undefined &&
    "consultationExecutor" in workRuntime
      ? workRuntime.consultationExecutor
      : workRuntime !== undefined && "consult" in workRuntime
        ? workRuntime as ConsultationExecutorPort
        : undefined;
  const agentAttemptControls =
    workRuntime !== undefined &&
    "agentAttemptControls" in workRuntime
      ? workRuntime.agentAttemptControls
      : undefined;
  // Knowledge reads use the incremental event projection, independent of Git,
  // output directories, Preview and runtime availability.
  const projectKnowledgeContext = async (projectId: string, retrieval = true, readerId?: string, forAgent = false) => {
    const [currentRegistry, includeSavedNotes] = await Promise.all([
      projectRegistry.load(registryAuthority()),
      // Keep Task history available when Settings cannot be read, without selecting a notes provider on the user's behalf.
      forAgent ? externalMemoryProvider(projectId).then(id => id === undefined, () => false) : true,
    ]);
    const project = currentRegistry?.projects.find(({ id }) => id === projectId);
    if (project === undefined) throw new Error("PROJECT_REGISTRY_PROJECT_MISSING");
    const page = await readSnapshotEvents({
      projectId,
      activityLimit: 1,
    });
    const requirementSets = projectRequirementSets(page.events);
    const planVersions = projectPlanVersions(page.events);
    const jiraSources = projectJiraSources(page.events);
    const jira = projectJira(jiraSources, {
      asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false,
    });
    // Channel history is authorized for the actual reader, never reused across agents.
    const channel = readerId === undefined ? undefined : await collaboration.readChannel(
      projectRoomChannelId(TENANT_ID, projectId), {
        tenantId: TENANT_ID, projectId, actorId: readerId, actorKind: "agent",
        correlationId: `correlation:memory:${projectId}`, classification: ["internal"],
      },
    );
    const projectMemory = projectMemoryProjection({
      project, retrieval, includeSavedNotes, requirementSets, plans: planVersions, jira, events: page.events, observedAt: now(),
      ...(channel === undefined || readerId === undefined ? {} : {
        communication: {
          channel: { ...channel, messages: channel.messages.filter(message => !isInternalProjectRoomAuthor(message.authorId)) },
          tenantId: TENANT_ID, readerId, classification: "internal",
        },
      }),
    });
    return { project, page, requirementSets, planVersions, jira, jiraSources, projectMemory };
  };
  const managerActivationFailures = (
    team: Parameters<typeof taskRecoveryStep>[0]["team"],
    jira: ReturnType<typeof projectJira>,
    jiraSources: ReturnType<typeof projectJiraSources>,
    attention: ReturnType<typeof projectManagerAttention>,
  ) => {
    const workStates = new Map(jiraSources.map(({ state }) => [state.id, state]));
    const recoveryLimits = taskRecoveryLimits(limits);
    const loadByProfile = activeTasksByProfile(jira.items);
    return attention.workActivationFailures.map(failure => {
      const state = workStates.get(failure.workItemId);
      if (state && (providerWaits.decision({ id: state.projectId, team }, state) || providerWaits.repeatedRequestTooLarge(state))) {
        return { ...failure, recovery: { next: "human" as const } };
      }
      return state === undefined || state.lifecycle !== "IN_PROGRESS" ? failure : { ...failure, recovery: taskRecoveryStep({
        team, ...taskRecoveryHistory(state, providerWaits.unchargedGenerations(state)),
        restarts: agentRestarts(state, workItemId => workStates.get(workItemId)), limits: recoveryLimits, activeTasks: loadByProfile }) };
    });
  };
  /**
   * ADR-391/393: what both of the Agent's sessions read from the events a turn already loaded, so neither overview silently lacks
   * a section: results awaiting review, each failed Task's next recovery step (ADR-374), Tasks finished while their requests work
   * and settled requests (ADR-326), status answers, the plan, diagrams, designs and the artifact line (ADR-316). Project output
   * joins the artifact line only when the caller read it.
   */
  const managerEventSections = (input: {
    readonly projectId: string;
    readonly team: Parameters<typeof taskRecoveryStep>[0]["team"];
    readonly events: Parameters<typeof projectManagerAttention>[0];
    readonly attention: ReturnType<typeof projectManagerAttention>;
    readonly jira: ReturnType<typeof projectJira>;
    readonly jiraSources: ReturnType<typeof projectJiraSources>;
    readonly reviewGroups: Parameters<typeof managerReviewWorkItemIds>[0];
    readonly outputs?: Parameters<typeof projectArtifactEntries>[0]["outputs"];
  }) => {
    const { projectId, team, events, attention, jira } = input;
    // ADR-374: each failed Task in progress carries the next recovery step, computed from its own counts, its
    // line's restarts and the human-set limits, so the Agent takes it at once.
    const workActivationFailures = managerActivationFailures(team, jira, input.jiraSources, attention);
    // ADR-326: Tasks finished while their requests still work; a request whose join is recorded is reviewed whole.
    const finishedTasks = attention.taskSettlements.filter(({ sourceMessageId }) =>
      !attention.states.some(({ requestSettlement }) => requestSettlement !== undefined && requestSettlement.sourceMessageId === sourceMessageId));
    const projectPlan = latestProjectPlan(events, projectId);
    const projectDiagrams = latestProjectDiagrams(events, projectId);
    const projectDesigns = latestProjectDesigns(events, projectId);
    // ADR-316: every artifact the Agent may see, for the overview's line, from the events already read: every report record, not
    // only the few selected for memory, and the files the human's messages gave. Nothing is scanned on the way to a turn.
    const inputs = projectArtifactInputs(events, projectId);
    const sourceAtSetup = projectSourceKind(events, projectId);
    const artifacts = projectArtifactEntries({ inputs,
      memory: selectProjectMemory(events, projectId, true), diagrams: projectDiagrams, designs: projectDesigns, outputs: input.outputs });
    return {
      managerReviewWorkItemIds: team.manager === undefined ? [] : managerReviewWorkItemIds(input.reviewGroups, jira.items),
      workActivationFailures,
      ...projectManagerRoomContext(events, TENANT_ID, projectId, true),
      ...(attention.requestSettlements.length === 0 ? {} : { settledRequests: attention.requestSettlements }),
      ...(finishedTasks.length === 0 ? {} : { finishedTasks }),
      ...(projectPlan === undefined ? {} : { projectPlan }),
      // Preserve verified empty collections so the coordinator can distinguish
      // an empty project from sections that were not read on this turn.
      projectDiagrams, projectDesigns, inputCount: inputs.length,
      ...(sourceAtSetup === undefined ? {} : { sourceAtSetup }),
      ...(artifacts.length === 0 ? {} : { projectArtifacts: projectArtifactOverview(artifacts, limits) }),
    };
  };
  const managerRepository = async (projectId: string): Promise<ManagerProjectContext["projectRepository"]> => {
    const summary = await projectWorkspaces?.summary(projectId, TENANT_ID);
    if (summary === undefined) return undefined;
    const candidates = await projectWorkspaces!.candidates(projectId, TENANT_ID);
    return {
      repositoryId: summary.repositoryId, repositoryGeneration: summary.repositoryGeneration,
      integrationRef: summary.integrationRef, headCommit: summary.headCommit,
      ...(summary.setupInspection === undefined ? {} : { setupInspection: summary.setupInspection }),
      upstream: summary.upstream,
      candidates: candidates.map(({ candidateId, workItemId, agentId, attemptId, baseCommit, commitSha, treeSha, branch, sealedAt }) =>
        ({ candidateId, workItemId, agentId, attemptId, baseCommit, commitSha, treeSha, branch, sealedAt })),
    };
  };
  const managerPreview = (projectId: string): ManagerProjectContext["deliveryPreview"] => {
    const preview = deliveryPreview.observe(projectId);
    return {
      state: preview.state, sessionGeneration: preview.sessionGeneration,
      ...(preview.descriptor === undefined ? {} : {
        descriptorKind: preview.descriptor.kind, outputRevision: preview.descriptor.outputRevision,
      }),
      ...(preview.reasonCode === undefined ? {} : { reasonCode: preview.reasonCode }),
      ...(preview.diagnosticId === undefined ? {} : { diagnosticId: preview.diagnosticId }),
    };
  };
  const managerFailureFacts = async (projectId: string, attention: ReturnType<typeof projectManagerAttention>) => {
    const recoveryHistory = attention.receiptHistory.filter(receipt =>
      receipt.action === "planMaterialize" && receipt.clientRef.startsWith("recovery:") && receipt.status === "rejected");
    const unfinished = recoveryHistory.length === 0 ? []
      : await managerHierarchyJournal.pending({ tenantId: TENANT_ID, projectId });
    const recoveryReceipts = recoveryHistory.filter(receipt => unfinished.some(command =>
      command.commandId === receipt.sourceId && command.version === receipt.expectedVersion));
    return {
      recoveryReceipts,
      commandReceipts: [...attention.commandReceipts, ...recoveryReceipts.filter(receipt =>
        !attention.commandReceipts.some(existing => existing.receiptId === receipt.receiptId))],
      consultantResponseFailures: attention.consultantResponseFailures,
      managerTurnFailures: attention.managerTurnFailures,
      recoveryNotifications: [...new Map(attention.pending.flatMap(item => item.automaticRecovery === undefined ? [] :
        [[item.automaticRecovery.workItemId, { workItemId: item.automaticRecovery.workItemId,
          delivery: item.automaticRecovery.delivery,
          automaticWakeupsUsed: Math.min(limits.value("agentRecoveryWakeups"), item.automaticRecovery.ordinal),
          automaticWakeupLimit: limits.value("agentRecoveryWakeups") }] as const])).values()],
    };
  };
  const managerRoomContext = (project: RegisteredProject, page: readonly CommittedDomainEvent[],
    jira: ReturnType<typeof projectJira>, updates: readonly ManagerConsultantUpdate[]) => ({
    technicalCollaboration: JSON.parse(JSON.stringify(projectTechnicalCollaboration(
      page, now(), true, updates.flatMap(update => update.evidenceRefs ?? []), { team: project.team, jira },
    ))) as JsonObject,
    chatrooms: JSON.parse(JSON.stringify(projectChatrooms(page, { projectId: project.id, jira, team: project.team, now: now() }))) as JsonObject[],
  });
  // This is a hint for new work only. The dispatch guard always checks again.
  const planningBudget = (projectId: string) => projectBudget.read({ tenantId: TENANT_ID, projectId })
    .then(status => status.reached ? "reached" as const : "open" as const, () => "unknown" as const);
  const currentPlanning = (project: RegisteredProject, page: readonly CommittedDomainEvent[], jira: ReturnType<typeof projectJira>,
    budget: Awaited<ReturnType<typeof planningBudget>>, sources: readonly ProjectJiraSource[]) => ({
    budget,
    durations: taskDurationHistory(project.id, sources.map(source => source.state)),
    active: !closing && activatedProjects.get(project.id) === project.revision,
    holds: taskPlanningHolds(project.team, jira.items, executionControl.projectedPause(project.id, page),
      options.codingAgentReadiness?.snapshot() ?? []),
  });
  const managerTurnProgress = (projectId: string) => ({
    ...subagentTurnSlots.observe(projectId), progress: Object.fromEntries(subagentTurnSlots.progress(projectId)),
    attempts: agentAttemptControls?.observeActiveAttempts(projectId).filter(attempt => attempt.workItemId !== undefined) ?? [],
  });
  const managerProjectContext = async (projectId: string, retrieval = true, readerId?: string, promptOnly = false) => {
    // Initial prompts defer output and Git inventories to explicit retrieval.
    const budgetRead = planningBudget(projectId);
    const settled = <T,>(promise: Promise<T>) => { promise.catch(() => undefined); return promise; };
    const outputFilesRead = settled(promptOnly || workOutputFiles === undefined ? Promise.resolve([] as readonly string[]) : workOutputFiles(projectId));
    const hierarchyRead = settled(managerJiraCommands?.completedHierarchyContext({ tenantId: TENANT_ID, projectId }) ??
      Promise.resolve({ projectPlans: [], reviewGroups: [] }));
    const repositoryRead = settled(promptOnly ? Promise.resolve(undefined) : managerRepository(projectId));
    const { project, page, requirementSets, planVersions, jira, jiraSources, projectMemory } =
      await projectKnowledgeContext(projectId, retrieval, readerId, true);
    const attention = projectManagerAttention(page.events);
    const materialUpdates: readonly ManagerConsultantUpdate[] =
      attention.consultantUpdates;
    const outputFiles = await outputFilesRead;
    const { recoveryReceipts, ...failureFacts } = await managerFailureFacts(projectId, attention);
    const { projectPlans, reviewGroups } = await hierarchyRead;
    const consultations = projectConsultations(page.events)
      .map(managerVisibleConsultation);
    const truncated = false;
    const repository = await repositoryRead;
    const projectOutputContext = promptOnly || projectOutputs === undefined ? undefined : await projectOutputs.context(TENANT_ID, projectId,
      jira.items.filter(({ level }) => level === "task").map(({ id }) => id));
    const sections = managerEventSections({ projectId, team: project.team, events: page.events, attention, jira, jiraSources,
      reviewGroups, outputs: projectOutputContext });
    return {
      truncated,
      ...(promptOnly ? { deferredSections: ["outputs", "repository"] as const } : {}),
      jira,
      ...(repository === undefined ? {} : { projectRepository: repository }),
      ...managerRoomContext(project, page.events, jira, materialUpdates),
      chatroomObservedAt: now(),
      projectPlans,
      requirementSets,
      planVersions,
      consultations,
      materialUpdates,
      ...failureFacts,
      ...(recoveryReceipts.length === 0 ? {} : { recoveryFailures: recoveryReceipts.map(receipt => ({
        commandId: receipt.sourceId, reasonCode: receipt.reasonCode ?? "MANAGER_PLAN_RECOVERY_FAILED",
      })) }),
      outputFiles,
      ...(projectOutputContext === undefined ? {} : { projectOutputs: projectOutputContext }),
      deliveryPreview: managerPreview(projectId),
      projectMemory,
      statusView: buildProjectStatusView(projectId, jira),
      subagentTurns: { ...managerTurnProgress(projectId), planning: currentPlanning(project, page.events, jira, await budgetRead, jiraSources) },
      // ADR-344: the Agent knows the checks that hold or report every result.
      ...await (async () => {
        const checks = (await projectChecks.settings(projectId).catch(() => undefined))?.settings;
        return checks === undefined || checks.commands.length === 0 ? {}
          : { projectChecks: { names: checks.commands.map(({ name }) => name), holdMerge: checks.holdMerge } };
      })(),
      ...sections,
    };
  };
  /**
   * Human replies read current ledger projections; files, Git and full evidence load through tools on request. ADR-393: the
   * sections read from events alone match the coordinator's, and the rest are named as deferred, never left out silently. Its
   * overview keeps their facts; the instructions for acting on them stay with the coordinator.
   */
  const managerHumanContext = async (projectId: string): Promise<ManagerProjectContext> => {
    const reviewGroupsRead = managerJiraCommands?.automatedWorkGroups({ tenantId: TENANT_ID, projectId }) ?? Promise.resolve([]);
    reviewGroupsRead.catch(() => undefined);
    const [page, registry] = await Promise.all([readSnapshotEvents({ projectId, activityLimit: 1 }), projectRegistry.load(registryAuthority())]);
    const project = registry?.projects.find(({ id }) => id === projectId);
    if (project === undefined) throw new Error("PROJECT_REGISTRY_PROJECT_MISSING");
    const attention = projectManagerAttention(page.events);
    const jiraSources = projectJiraSources(page.events);
    const jira = projectJira(jiraSources, { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
    const preview = deliveryPreview.observe(projectId);
    return { sessionKind: "human", truncated: true, jira, projectPlans: [], requirementSets: [], planVersions: [], consultations: [],
      deferredSections: ["requirements", "plans", "outputs", "memory", "repository"],
      materialUpdates: attention.consultantUpdates, commandReceipts: attention.commandReceipts,
      consultantResponseFailures: attention.consultantResponseFailures, managerTurnFailures: attention.managerTurnFailures,
      outputFiles: [],
      deliveryPreview: { state: preview.state, sessionGeneration: preview.sessionGeneration,
        ...(preview.reasonCode === undefined ? {} : { reasonCode: preview.reasonCode }) },
      statusView: buildProjectStatusView(projectId, jira), subagentTurns: managerTurnProgress(projectId),
      ...managerEventSections({ projectId, team: project.team, events: page.events, attention, jira, jiraSources,
        reviewGroups: await reviewGroupsRead }) };
  };
  const consultantTasks = new ConsultantTaskService({
    workItems: interruptedWorkItems,
    projectJira: async (projectId) => {
      const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
      return projectJira(projectJiraSources(page.events), { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
    },
    digest: (value) =>
      createHash("sha256").update(value, "utf8").digest("hex"),
    uuid: (scope) => uuidv5(scope, uuidv5.URL),
    reviewRequired: async (state) => (await managerJiraCommands?.automatedWorkGroups({ tenantId: TENANT_ID, projectId: state.projectId }) ?? [])
      .some((group) => group.manualWorkItemIds.includes(state.id)),
    // ADR-300: a routine result merges before its Task closes (the merge service is created below).
    mergeResult: (state) => taskResultMerges.merge(state, { retryBlocked: false }),
    // ADR-344: the project's checks start on every submitted result.
    prepareResult: (state) => taskResultMerges.prepare(state),
    limits,
    // ADR-380: a Task that changed under a working subagent is a warning naming the changed fields, never a refusal.
    bindingDrift: (drift) => recordDiagnostic(options.diagnostics, { severity: "warning", code: "CONSULTANT_TASK_BINDING_DRIFT",
      subsystem: "runtime", stage: "taskAuthority", projectId: drift.projectId, workItemId: drift.workItemId, attemptId: drift.attemptId,
      outcome: "succeeded", counters: { boundVersion: drift.boundVersion, currentVersion: drift.currentVersion,
        ...Object.fromEntries(drift.fields.filter((field) => /^[a-z][A-Za-z0-9]{0,31}$/u.test(field)).map((field) => [field, 1])) } }),
  });
  const projectCorpusCanonicalSources = new ProjectCorpusProjectionSource({

    /** Build authorized canonical corpus sources, adding the larger Manager context only when projectContext is requested. */
    async load(projectId, authority, sourceKinds) {
      if (authority.tenantId !== TENANT_ID) throw new Error("PROJECT_CORPUS_AUTHORITY_CHANGED");
      if (sourceKinds !== undefined && !sourceKinds.includes("projectContext")) {
        const knowledge = await projectKnowledgeContext(projectId, true, authority.logicalAgentId);
        return { observedAt: now(), eventPosition: knowledge.jira.asOfPosition,
          memory: knowledge.projectMemory, requirementSets: knowledge.requirementSets,
          plans: knowledge.planVersions, jira: knowledge.jira };
      }
      const context = await managerProjectContext(projectId, true, authority.logicalAgentId);
      return {
        observedAt: now(),
        eventPosition: context.jira.asOfPosition,
        memory: context.projectMemory,
        requirementSets: context.requirementSets,
        plans: context.planVersions,
        jira: context.jira,
        context,
      };
    },
    digest: (value) =>
      `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`,
  });
  const projectCorpusSources = new CompositeProjectCorpusSource([
    projectCorpusCanonicalSources,
    new ProjectCorpusWorkspaceSource({
      attachments: projectInputAttachments,
      projectRepository: async (projectId, source) => source === undefined
        ? options.projectGit?.nativeRepository?.(projectId) : options.projectGit?.findingsRepository?.(projectId, source),
      limits,
      now,
      digest: (value) =>
        `sha256:${createHash("sha256").update(value).digest("hex")}`,
    }),
  ]);
  const projectCorpus = new ProjectCorpusService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    receiptIds: { nextId: () => `corpus-receipt:${randomUUID()}` },
    sources: projectCorpusSources,
    authorization: {

      /** Require project-local corpus references whose classification is present in the supplied reader authority. */
      async authorize(authority, reference) {
        return reference.locality === `project:${authority.projectId}` &&
          authority.classifications.includes(reference.classification);
      },
    },
    signer: {
      algorithm: "Ed25519",
      issuer: "orchestra-mode-a",
      keyId: contextSigningKeys.keyId,
      sign: (preimage) => sign(
        null,
        Buffer.from(preimage, "utf8"),
        contextSigningKeys.privateKey,
      ).toString("base64url"),
      verify: (preimage, signature) => verify(
        null,
        Buffer.from(preimage, "utf8"),
        contextSigningKeys.publicKey,
        Buffer.from(signature, "base64url"),
      ),
    },
    digest: (value) =>
      `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`,
  });

  /** Create the project room once or reconcile its members to the registered team. */
  const ensureProjectRoom = async (
    project: RegisteredProject,
  ): Promise<void> => {
    const projectId = project.id;
    const projectName = project.name;
    const projectRoomAuthority = {
      tenantId: TENANT_ID,
      projectId,
      actorId: SUBJECT_ID,
      actorKind: "human" as const,
      correlationId: `correlation:project-room-bootstrap:${projectId}`,
      classification: ["internal"],
    };
    const projectRoomId = projectRoomChannelId(TENANT_ID, projectId);
    const existing = await collaboration.readChannel(
      projectRoomId,
      projectRoomAuthority,
    );
    if (existing !== undefined) {
      const members = [...new Set([
        SUBJECT_ID,
        ...(project.team.manager === undefined
          ? [PROJECT_LEAD_ASSIGNMENT.logicalAgentId]
          : [project.team.manager.id]),
        ...project.team.consultants.map(({ id }) => id),
      ])].sort((left, right) => left.localeCompare(right, "en"));
      if (
        members.length !== existing.members.length ||
        members.some((memberId) => !existing.members.includes(memberId))
      ) {
        await collaboration.changeChannelMembers(
          {
            channelId: projectRoomId,
            expectedVersion: existing.version,
            members,
            idempotencyKey:
              `project-room-members:${projectId}:${project.revision}:` +
              safeDigest(JSON.stringify(members)),
          },
          {
            tenantId: TENANT_ID,
            projectId,
            actorId: SUBJECT_ID,
            actorKind: "human",
            correlationId:
              `correlation:project-room-members:${projectId}`,
            classification: ["internal"],
          },
        );
      }
      return;
    }
    await collaboration.firstChannelActivity(
      {
        workItemId: "project-room",
        initialMembers: [
          SUBJECT_ID,
          PROJECT_ROOM_BOOTSTRAP_ACTOR_ID,
          project.team.manager?.id ??
            PROJECT_LEAD_ASSIGNMENT.logicalAgentId,
          ...project.team.consultants.map(({ id }) => id),
        ],
        content: `${projectName} project room initialized.`,
        idempotencyKey: `project-room-bootstrap:${projectId}:v2`,
      },
      {
        ...projectRoomAuthority,
        actorId: PROJECT_ROOM_BOOTSTRAP_ACTOR_ID,
        actorKind: "agent",
      },
    );
  };
  const settledProjectDeletions = new Set<string>();
  const pendingProjectDeletions = new Map<string, Promise<void>>();

  /** Resume exact committed deletion cleanup once per tombstone, preserving retryability when cleanup fails. */
  const reconcileProjectDeletion = async (
    deletion: ProjectDeletionTombstone,
  ): Promise<void> => {
    const key = [
      deletion.projectId,
      deletion.projectRevision,
      deletion.auditHash,
    ].join("\0");
    if (settledProjectDeletions.has(key)) return;
    const pending = pendingProjectDeletions.get(key);
    if (pending !== undefined) {
      await pending;
      return;
    }

    const cleanup = (async () => {
      activatedProjects.delete(deletion.projectId);
      approvalState.delete(deletion.projectId);
      projectActiveSince.delete(deletion.projectId);
      requestedProjectActivations.delete(deletion.projectId);
      pendingProjectActivations.delete(deletion.projectId);
      projectActivationRuns.delete(deletion.projectId);
      await deliveryPreview.stop(deletion.projectId);
      await deliveryPreview.stopProjectTasks(deletion.projectId);
      await projectInputAttachments.deleteProject(deletion.projectId);
      await generatedChatImages.deleteProject(deletion.projectId);
      await projectReports.deleteProject(deletion.projectId);
      await projectEvidence.deleteProject(deletion.projectId);
      await designImageStore.deleteProject(deletion.projectId);
      await rm(join(options.dataRoot, "project-output", createHash("sha256").update(deletion.projectId).digest("hex")), { recursive: true, force: true });
      projections.deleteProject(TENANT_ID, deletion.projectId);
      await deleteProjectData?.(deletion.projectId);
      mcpProjects.forget(deletion.projectId);
      settledProjectDeletions.add(key);
    })();
    pendingProjectDeletions.set(key, cleanup);
    try {
      await cleanup;
    } finally {
      if (pendingProjectDeletions.get(key) === cleanup) {
        pendingProjectDeletions.delete(key);
      }
    }
  };

  /** Reconcile owned shells, deletion records and managed folders; project source contents are not inspected here. */
  const reconcileRegistry = async (
    current: NonNullable<
      Awaited<ReturnType<ProjectRegistryService["load"]>>
    >,
  ): Promise<void> => {
    await reconcileProjectShells(current, projections, SUBJECT_ID, now);
    for (const deletion of current.deletions) {
      await reconcileProjectDeletion(deletion);
    }
    for (const project of current.projects) {
      await Promise.all([
        ensureProjectOutput(project.id),
        projectInputAttachments.ensureProject(project.id),
        projectReports.ensureProject(project.id),
      ]);
      await ensureProjectRoom(project);
    }
  };
  await reconcileRegistry(registry);
  const staffing = new StaffingService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    grants: {

      /** Materialize local staffing grant identifiers from the committed generation and successor attempt. */
      async issueGrants(request) {
        return {
          grantIds: [`local:${request.grantGeneration}:${request.successorAttemptId}`],
          roleVersion: request.targetRoleVersion,
          issuedAt: now(),
        };
      },

      /** No external issuer is composed here; committed grant generations govern local revocation. */
      async revokeGrants() {
        // The committed grant generation is authoritative. Mode A has no separate
        // external credential issuer, so materialization is intentionally a no-op.
      },
    },
    activation: {

      /** Return the local staffing adapter’s fixed agreement observation; this callback does not independently inspect external runtimes. */
      async observeAgreement() {
        return {
          committedStaffingState: true,
          contextReceipt: true,
          grants: true,
          attemptLease: true,
          workflowBinding: true,
        };
      },
    },
  });
  const suggestions = new StaffingSuggestionService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (preimage) => createHash("sha256").update(preimage).digest("hex"),
    policyFor: async () => undefined,
  });
  // The newest non-receipt feed position. Read backwards from the tail rather than
  // forward over the whole project history: this runs on every Project Lead turn, and a
  // complete scan makes each turn slower for the life of the project (NFR-PERF-001).
  // Receipts cluster at the tail, so the first page almost always answers it.
  const contextInvalidationPosition = async (input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<string> => {
    let before: string | undefined;
    for (;;) {
      const page = await events.readProjectFeedTail({
        tenantId: input.tenantId,
        projectId: input.projectId,
        ...(before === undefined ? {} : { before }),
        limit: CONTEXT_INVALIDATION_TAIL_PAGE,
      });
      if (page.events.length === 0) return "0";
      for (let index = page.events.length - 1; index >= 0; index -= 1) {
        const event = page.events[index];
        if (event !== undefined && event.aggregate.type !== "context_receipt") {
          return event.projectFeed?.position ?? "0";
        }
      }
      const oldest = page.events[0]?.projectFeed?.position;
      // A page of pure receipts with no position to page below cannot be walked further.
      if (oldest === undefined || oldest === before) return "0";
      before = oldest;
    }
  };
  const contextReceipts = new ProjectLeadContextReceiptService({
    events,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
    digest: (preimage) =>
      createHash("sha256").update(preimage).digest("hex"),
    signer: {
      algorithm: "Ed25519",
      issuer: "orchestra-mode-a",
      keyId: contextSigningKeys.keyId,
      sign: (preimage) =>
        sign(
          null,
          Buffer.from(preimage, "utf8"),
          contextSigningKeys.privateKey,
        ).toString("base64url"),
    },
    verifier: {

      /** Verify the context receipt’s issuer, key identity and signature using the installed signing key. */
      verify(input) {
        return input.issuer === "orchestra-mode-a" && verifyContextSignature(input.keyId, input.preimage, input.signature);
      },
    },
    authorize: (candidate) => ({
      allowed: candidate.tenantId === TENANT_ID,
      reason: candidate.itemKind === "projectMemory"
        ? "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD"
        : "PROJECT_MEMBER",
      mayRevealExistence: false,
    }),
    score: (candidate) => candidate.itemKind === "turnContext" ? 2 : 1,
    countTokens: (canonicalItem) =>
      Math.max(1, Math.ceil(canonicalItem.length / 4)),
    render: (canonicalContext) => canonicalContext,
    currentInvalidationPosition: contextInvalidationPosition,
  });
  const projectLead = new ProjectLeadService({
    store: new EventStoreProjectLeadStore({
      events,
      cutovers: {

        /** Reject replacement until the same-transaction staffing cutover is composed. */
        async replaceAtStaffingCutover() {
          // Replacement is intentionally not exposed until the packaged staffing store
          // can participate in ADR-040's same-transaction authority cutover.
          throw new Error("PROJECT_LEAD_REPLACEMENT_NOT_COMPOSED");
        },
      },
    }),
    eligibility: {

      /** Resolve the registered Lead assignment and require exact assignment/responsibility generations and the local staffing policy. */
      async resolve(input) {
        const current = await projectRegistry.load(registryAuthority());
        const project = current?.projects.find(
          ({ id }) => id === input.projectId,
        );
        const assignment =
          project === undefined
            ? undefined
            : projectLeadAssignment(project);
        if (
          input.tenantId !== TENANT_ID ||
          assignment === undefined ||
          input.assignmentId !== assignment.assignmentId ||
          input.expectedAssignmentGeneration !==
            assignment.assignmentGeneration ||
          input.expectedResponsibilityGeneration !==
            assignment.responsibilityGeneration ||
          input.requiredResponsibility !== "projectLead" ||
          input.policyVersion !== "policy:local-development:v1"
        ) {
          return { status: "ineligible", reason: "GENERATION_CHANGED" };
        }
        return {
          status: "eligible",
          assignment,
          currentAttemptId: projectLeadAttemptId(project!),
        };
      },
    },
    contextReceipts,
    clock: { now },
    eventIds: { nextId: () => `event-${randomUUID()}` },
  });
  // This local staffing read model is a fixed roster for the built-in project; runtime team bindings come from the registry.
  const assignments: readonly RosterAssignment[] = [
    {
      subjectId: SUBJECT_ID,
      displayName: "You",
      scopeId: PROJECT_ID,
      roleVersion: "project-owner@1",
    },
    {
      subjectId: PROJECT_LEAD_ASSIGNMENT.logicalAgentId,
      displayName: "Project Lead",
      scopeId: PROJECT_ID,
      roleVersion: PROJECT_LEAD_ASSIGNMENT.roleVersion,
    },
    {
      subjectId: "agent:ux",
      displayName: "UX specialist",
      scopeId: PROJECT_ID,
      roleVersion: "ux-specialist@1",
    },
    {
      subjectId: "agent:developer",
      displayName: "Developer",
      scopeId: PROJECT_ID,
      roleVersion: "developer@1",
    },
    {
      subjectId: "agent:quality",
      displayName: "Quality engineer",
      scopeId: PROJECT_ID,
      roleVersion: "quality-engineer@1",
    },
    {
      subjectId: "agent:researcher",
      displayName: "Researcher",
      scopeId: PROJECT_ID,
      roleVersion: "researcher@1",
    },
    {
      subjectId: "agent:independent-reviewer",
      displayName: "Independent reviewer",
      scopeId: PROJECT_ID,
      roleVersion: "reviewer@1",
    },
    {
      subjectId: "agent:evidence-verifier",
      displayName: "Evidence verifier",
      scopeId: PROJECT_ID,
      roleVersion: "evidence-verifier@1",
    },
  ];
  const managerJiraCommands =
    workExecutor === undefined
      ? undefined
      : new ManagerJiraCommandService({
          workItems: interruptedWorkItems,
          projectWork: projectId => projectWorkStates(projectId),
          executor: workExecutor,
          hierarchyJournal: managerHierarchyJournal,
          now,
          digest: (value) =>
            createHash("sha256").update(value, "utf8").digest("hex"),
          uuid: (scope) => uuidv5(scope, uuidv5.URL),
          limits,
          ...(options.diagnostics === undefined
            ? {}
            : { diagnostics: options.diagnostics }),
        });
  // ADR-373: the break glass, shared by the Agent's restart_work and the human's Reset and retry.
  const restartPause = (milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds).unref?.(); });
  const taskTurnRunning = (projectId: string, workItemId: string) =>
    agentAttemptControls?.observeActiveAttempts(projectId).some(control => control.workItemId === workItemId) === true;
  const projectWorkStates = async (projectId: string) =>
    projectJiraSources((await readSnapshotEvents({ projectId, activityLimit: 1 })).events).map(item => item.state);
  const taskRestarts = managerJiraCommands === undefined ? undefined : new TaskRestartService({
    workItems: interruptedWorkItems, jira: managerJiraCommands, projectWork: projectWorkStates,
    interrupt: (projectId, workItemId, key) => interruptTaskTurns(projectId, workItemId, key),
    // The copy is filed only after the old Task's turns ended, so two subagents never share its checkout.
    running: taskTurnRunning, pause: restartPause,
    activate: (project, sourceId, activation) => queueManagerActivation({ project, sourceMessageId: sourceId, activation }),
    // ADR-374: the tombstone's pending failure, blocker and question notices are retired, so no wake-up points at it.
    retireNotices: async (projectId, workItemId) => {
      const pending = restartRetiredNotices(projectManagerAttention((await readSnapshotEvents({ projectId, activityLimit: 1 })).events), workItemId);
      for (const state of pending) await managerAttention.consume(state.sourceId, managerAttentionAuthority(projectId, state.sourceId));
      if (pending.length > 0) {
        await recordDiagnostic(options.diagnostics, { severity: "info", code: "TASK_RESTART_NOTICES_RETIRED", subsystem: "collaboration",
          stage: "taskRestart", projectId, workItemId, correlationId: `correlation:task-restart:${projectId}`, counters: { retired: pending.length } });
      }
      return pending.length;
    },
  });
  const managerAcceptedPlanCommands = managerJiraCommands === undefined
    ? undefined
    : new ManagerAcceptedPlanCommandService({
        plans: planVersionService,
        jira: managerJiraCommands,
      });
  const humanChatCommands = managerJiraCommands === undefined ? undefined : new HumanChatCommandService({
    jira: managerJiraCommands, consultations: consultationService,
    uuid: (scope) => uuidv5(scope, uuidv5.URL),
    digest: (scope) => createHash("sha256").update(scope, "utf8").digest("hex"),
  });
  const projectManagerIds = new Map<string, string>();
  const managerTurnOwner = new ManagerTurnOwner({ tenantId: TENANT_ID, now, attention: managerAttention,
    activityChanged: projectId => projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }),
    supportsConcurrentSessions: managerTurns?.supportsConcurrentSessions === true,
    paused: async projectId => {
      const project = (await loadRegistry()).projects.find(value => value.id === projectId);
      if (project?.team.manager !== undefined) projectManagerIds.set(projectId, project.team.manager.id);
      return project?.team.manager !== undefined && await executionControl.paused(projectId, project.team.manager.id);
    },
    cachedPaused: projectId => executionControl.cachedPaused(projectId, projectManagerIds.get(projectId) ?? ""),
    resumesPausedFailure: async (projectId, attentionSourceId) => {
      const project = (await loadRegistry()).projects.find(value => value.id === projectId);
      return project?.team.manager !== undefined && executionControl.resumesFailure(projectId, project.team.manager.id, attentionSourceId);
    },
    execute: input => runManagerDrivenTurn(input),
  });
  const humanAgentInputs = new HumanAgentInputOwner({ attention: managerAttention, queue: managerTurnOwner,
    supportsConcurrentSessions: managerTurns?.supportsConcurrentSessions === true,
    ...(agentAttemptControls === undefined ? {} : { controls: agentAttemptControls }), authority: managerAttentionAuthority });
  /** ADR-379: address a plain message to the Agent's running turn; a message with attachments takes the ordinary turn path. */
  const defaultAgentSteer = (projectId: string, agentId: string, attachments: boolean): import("@orchestra/schemas/wire").AgentInputIntent | undefined => {
    if (attachments) return undefined;
    const running = agentAttemptControls?.observeActiveAttempts(projectId)
      .find(control => control.agentId === agentId && control.workItemId === undefined && control.state === "running" &&
        (managerTurns?.supportsConcurrentSessions !== true || isHumanSessionIdentity(control.agentAttemptId)));
    return running === undefined ? undefined : { mode: "steer", agentId, agentAttemptId: running.agentAttemptId, expectedVersion: 1 };
  };

  /** Report elapsed time for the current Manager turn, clamped to one day; this is activity, not completion evidence. */
  const managerObservedActivity = (
    projectId: string,
  ): JsonObject | undefined => {
    const activity = managerTurnOwner.activity(projectId);
    if (activity === undefined) return undefined;
    const elapsedMs = Math.min(
      86_400_000,
      Math.max(0, Date.parse(now()) - Date.parse(activity.startedAt)),
    );
    return {
      stage: "preparingResponse",
      elapsedMs,
    };
  };

  /** Expose the active Manager turn as a provisional stream entry keyed to its source message. */
  const managerActivityProjection = (
    projectId: string,
    channelId: string,
  ): JsonObject[] => {
    const activity = managerTurnOwner.activity(projectId);
    if (activity === undefined) return [];
    const observed = managerObservedActivity(projectId)!;
    return [{
      provisionalId: managerActivityProvisionalId(activity.sourceMessageId),
      scopeGeneration: 1,
      channelId,
      kind: "providerDelta",
      summary: "Observed Project Manager runtime turn",
      sequence: activity.sequence,
      status: "streaming",
      observed,
    }];
  };

  /** Prefer an actively responding turn over readiness observations while retaining per-agent readiness details. */
  const managerCommunicationProjection = (
    projectId: string,
    pendingFailures?: readonly ManagerTurnFailure[],
  ): AgentActivityProjectionInput["managerCommunication"] => {
    const activity = managerTurnOwner.activity(projectId);
    const readiness = managerTurns?.observeReadiness?.(projectId);
    // ADR-373: a requested project whose start failed shows why, and when Orchestra tries again.
    const startFailure = projectActivationFailures.get(projectId);
    if (activity === undefined && startFailure !== undefined && activatedProjects.get(projectId) !== startFailure.revision) {
      return { ...(readiness ?? {}), state: "failed", observedAt: startFailure.failedAt,
        reasonCode: requiresProviderSignIn(startFailure.reasonCode) ? startFailure.reasonCode
          : readiness?.state === "failed" && readiness.reasonCode !== undefined ? readiness.reasonCode : startFailure.reasonCode,
        ...(startFailure.retryAt ? { retryAt: startFailure.retryAt } : {}) };
    }
    if (activity !== undefined) {
      return {
        state: "responding",
        observedAt: activity.startedAt,
        ...(activity.activity === undefined ? {} : { activity: activity.activity }),
        ...(readiness?.agents === undefined
          ? {}
          : { agents: readiness.agents.map((agent) => ({ ...agent })) }),
      };
    }
    // A ready chat session does not clear a sign-in hold on a background Manager turn.
    const login = pendingFailures?.findLast(isManagerSignInHold);
    if (login && readiness?.state !== "failed") {
      const hold = { state: "failed" as const, observedAt: login.failedAt, reasonCode: login.reasonCode };
      return { ...hold, ...(readiness?.agents === undefined ? {} : {
        agents: readiness.agents.map(agent => agent.role === "manager" ? { ...agent, ...hold } : agent),
      }) };
    }
    return readiness === undefined ? undefined : { ...readiness };
  };

  /** Append an attributed Manager reply or intent with a source-and-kind idempotency key. */
  const postManagerResponse = async (
    project: RegisteredProject,
    sourceMessageId: string,
    content: string,
    consultantResponses?: readonly ManagerConsultantResponse[],
    /** ADR-326: a note is the turn's reply shown as a work note in Activity rather than in chat. */
    messageKind: "intent" | "reply" | "note" = "reply",
    managerStatusAnswer?: ChannelManagerStatusAnswer,
    publication?: { readonly managerReplyDraft?: ManagerReplyReconciliation; readonly validateCurrent?: (channel: WorkItemChannel) => void },
  ): Promise<string> => {
    const manager = project.team.manager;
    if (manager === undefined) {
      throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    }
    const authority = {
      tenantId: TENANT_ID,
      projectId: project.id,
      actorId: manager.id,
      actorKind: "agent" as const,
      correlationId: `correlation:manager-turn:${sourceMessageId}`,
      classification: ["internal"],
      ...agentRuntimeAttribution(manager),
    };
    const messageId = await postChannelMessageWithRetry(
      collaboration,
      {
        channelId: projectRoomChannelId(TENANT_ID, project.id),
        content,
        ...(consultantResponses === undefined || consultantResponses.length === 0
          ? {}
          : { managerConsultantResponses: consultantResponses }),
        ...(messageKind !== "reply"
          ? {
              publicProcessNote: {
                kind: "managerIntent" as const,
                summary: content,
              },
            }
          : {}),
        ...(managerStatusAnswer === undefined
          ? {}
          : { managerStatusAnswer }),
        ...publication,
        // A note is still the turn's reply, so recovery finds it under the same key.
        idempotencyKey: `manager-turn:${sourceMessageId}:${messageKind === "note" ? "reply" : messageKind}`,
        missingChannelCode: "PROJECT_ROOM_MISSING",
      },
      authority,
    );
    projectionInvalidations.publish({
      tenantId: TENANT_ID,
      scope: { kind: "project", resourceId: project.id },
    });
    return messageId;
  };

  /** The completed draft owns delivery across shutdown; creating its attention never repeats project effects. */
  const ensureReplyReconciliation = async (project: RegisteredProject, reply: ManagerReplyReconciliation): Promise<void> => {
    const sourceId = managerReplyReconciliationSourceId(project.id, reply);
    const attention = await managerAttention.recordPending({ sourceId, sourceKind: "replyReconciliation",
      sessionKind: "human", replyReconciliation: reply }, managerAttentionAuthority(project.id, sourceId));
    if (attention.status === "pending") queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: sourceId,
      trigger: "replyReconciliation", sessionKind: "human", answersHuman: true, content: "" });
  };

  /** Fence public delivery against its prepared dialogue, including append version-conflict retries. */
  const publishManagerReply = async (input: {
    readonly project: RegisteredProject; readonly sourceMessageId: string; readonly content: string;
    readonly consultantResponses?: readonly ManagerConsultantResponse[]; readonly messageKind?: "reply" | "note";
    readonly statusAnswer?: ChannelManagerStatusAnswer | undefined; readonly fence?: { readonly afterConversationMessageId: string | undefined };
    readonly reconciliation?: ManagerReplyReconciliation;
    /** Recovered project effects predate this prepared context; their prose must be reconciled rather than stamped fresh. */
    readonly recovered?: boolean;
  }): Promise<string> => {
    const { project, sourceMessageId } = input;
    const authority = { tenantId: TENANT_ID, projectId: project.id, actorId: project.team.manager!.id,
      actorKind: "agent" as const, correlationId: `correlation:manager-turn:${sourceMessageId}`, classification: ["internal"] };
    try {
      const messageId = await postManagerResponse(project, sourceMessageId, input.content, input.consultantResponses,
        input.messageKind ?? "reply", input.statusAnswer, input.recovered !== true && input.fence === undefined ? undefined : { validateCurrent: channel => {
          if (input.recovered || latestConversationMessageId(channel.messages, project.team.manager!.id) !== input.fence!.afterConversationMessageId) throw new Error("MANAGER_REPLY_CONTEXT_CHANGED");
        } });
      // A crash may have saved the hidden checkpoint before its attention. Exact receipt reconciliation wins over freshness.
      const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), authority);
      const draft = channel?.messages.find(message => message.messageId === messageId)?.managerReplyDraft;
      if (draft !== undefined) await ensureReplyReconciliation(project, draft);
      return messageId;
    } catch (error) {
      if (safeReasonCode(error) !== "MANAGER_REPLY_CONTEXT_CHANGED") throw error;
    }
    const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), authority);
    if (channel === undefined) throw new Error("MANAGER_TURN_CHANNEL_MISSING");
    const afterHumanMessageId = latestHumanMessageId(channel.messages);
    const afterConversationMessageId = latestConversationMessageId(channel.messages, project.team.manager!.id);
    const reply: ManagerReplyReconciliation = {
      rootSourceMessageId: input.reconciliation?.rootSourceMessageId ?? sourceMessageId,
      resultMessageId: input.reconciliation?.resultMessageId ?? channelMessageIdForIdempotencyKey(`manager-turn:${sourceMessageId}:reply`),
      ...(afterHumanMessageId === undefined ? {} : { afterHumanMessageId }),
      ...(afterConversationMessageId === undefined ? {} : { afterConversationMessageId }),
    };
    // A distinct typed checkpoint preserves full prose and consultant routing without exposing stale instructions in chat.
    const messageId = await postManagerResponse(project, sourceMessageId, input.content, input.consultantResponses,
      "reply", input.statusAnswer, { managerReplyDraft: reply });
    await ensureReplyReconciliation(project, reply);
    await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_REPLY_RECONCILIATION_QUEUED",
      subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceMessageId });
    return messageId;
  };

  /** Construct Manager-authored work permissions and attribution for this source message. */
  const managerJiraAuthority = (
    project: RegisteredProject,
    sourceMessageId: string,
  ) => {
    const manager = project.team.manager;
    if (manager === undefined) {
      throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    }
    return {
      tenantId: TENANT_ID,
      workspaceId: `workspace:${project.id}`,
      projectId: project.id,
      classification: ["internal"],
      aclSnapshotId: "acl:manager-jira",
      retentionPolicyId: "retention:manager-jira",
      actor: {
        kind: "agent" as const,
        id: manager.id,
        agentAttemptId: `attempt:manager-turn:${sourceMessageId}`,
        executorId: "executor:manager-turn",
      },
      correlationId: `correlation:manager-jira:${sourceMessageId}`,
      permissions: [
        "workItem:write",
        "workItem:assign",
        "workItem:projectLeadClose",
      ],
    };
  };

  /** Reuse the project work scope while preserving human authorship and command correlation. */
  const humanJiraAuthority = (project: RegisteredProject, sourceId: string) => ({
    ...managerJiraAuthority(project, sourceId), actor: { kind: "user" as const, id: SUBJECT_ID },
    correlationId: `correlation:human-command:${sourceId}`,
  });

  /** Record a committed or rejected direct-command receipt as a passive Manager FYI. */
  const recordHumanCommandReceipt = async (project: RegisteredProject, sourceId: string,
    workItemId: string, status: "committed" | "rejected", reasonCode?: string, clientRef = "human-command") =>
    managerAttention.recordCommandReceipt({ sourceId, clientRef,
      action: "createTask", workItemId, status, expectedVersion: 0,
      ...(reasonCode === undefined ? {} : { reasonCode }),
      reason: status === "committed" ? "Human command recorded; Manager FYI only." : "Human command requires attention; Manager FYI only.",
      decisionAuthority: "human",
    }, { ...humanJiraAuthority(project, sourceId), actor: { kind: "user", id: SUBJECT_ID } });
  const humanSettlementRuns = new Map<string, Promise<void>>();

  /** Serialize human-directed settlement per project and release the queue entry after its current tail completes. */
  const settleHumanTask = (project: RegisteredProject, workItemId: string): Promise<void> => {

    const run = (humanSettlementRuns.get(project.id) ?? Promise.resolve()).catch(() => undefined).then(() => settleHumanTaskAndParents(project, workItemId));
    humanSettlementRuns.set(project.id, run);
    void run.finally(() => { if (humanSettlementRuns.get(project.id) === run) humanSettlementRuns.delete(project.id); }).catch(() => undefined);
    return run;
  };

  /** Settle an eligible human submission, then close only its original human-command parents whose children are all closed. */
  const settleHumanTaskAndParents = async (project: RegisteredProject, workItemId: string): Promise<void> => {
    const authority = humanJiraAuthority(project, workItemId);
    const state = await interruptedWorkItems.read(workItemId, authority);
    if (state?.executionContract?.humanDirection?.actorId !== SUBJECT_ID || !["VERIFYING", "CLOSED"].includes(state.lifecycle) || state.kind === "epic" || state.kind === "feature") return;
    const submission = state.submissions.at(-1);
    if (submission === undefined) return;
    if (state.lifecycle === "VERIFYING") {
    // ADR-300: the human's result merges into the project branch first. A blocked merge keeps
    // it submitted, and its Changes card shows why; a new submission tries again.
    // ADR-344: while the project's checks hold it, it stays submitted; their end settles it again.
    const merge = await taskResultMerges.merge(state, { retryBlocked: false });
    if (merge.status === "blocked" || merge.status === "waiting") return;
    const result = await interruptedWorkItems.completeHumanSubmission({ workItemId, expectedVersion: state.version,
      idempotencyKey: `human-settle:${submission.id}`, idempotencyFingerprint: `human-settle:${submission.id}:${SUBJECT_ID}`,
    }, { ...authority, workspaceId: state.workspaceId, aclSnapshotId: state.aclSnapshotId,
      retentionPolicyId: state.retentionPolicyId, classification: state.classification });
    if (!["appended", "deduplicated"].includes(result.append.status)) throw new Error("HUMAN_TASK_SETTLEMENT_CONFLICT");
    }
    // PM-134: a later human retry has its own decision reference. Parent closure
    // still uses the original command which created this Task and its parents.
    const created = await interruptedWorkItems.readAtVersion(workItemId, 1, authority);
    const parentDirection = created?.executionContract?.humanDirection;
    if (parentDirection?.actorId !== SUBJECT_ID || created?.parentId !== state.parentId ||
      created?.milestoneId !== state.milestoneId) return;
    for (const parentId of [state.parentId, state.milestoneId]) {
      if (parentId === undefined) continue;
      const parent = await interruptedWorkItems.read(parentId, authority);
      if (parent?.executionContract?.humanDirection?.actorId !== parentDirection.actorId ||
        parent.executionContract.humanDirection.sourceMessageId !== parentDirection.sourceMessageId || parent.lifecycle === "CLOSED") continue;

      const jira = (await managerProjectContext(project.id)).jira;
      const children = jira.items.filter((item) => item.parentId === parentId);
      if (children.length === 0 || children.some((item) => item.state !== "CLOSED")) continue;
      const closed = await interruptedWorkItems.projectLeadClose({ workItemId: parentId, expectedVersion: parent.version,
        idempotencyKey: `human-parent-close:${parentId}:${parent.version}`, idempotencyFingerprint: `human-parent-close:${parentId}:${parent.version}`,
        downstreamAcknowledged: true, reasonRef: `human-command:${parentDirection.sourceMessageId}`,
      }, { ...authority, workspaceId: parent.workspaceId, aclSnapshotId: parent.aclSnapshotId,
        retentionPolicyId: parent.retentionPolicyId, classification: parent.classification });
      if (!["appended", "deduplicated"].includes(closed.append.status)) throw new Error("HUMAN_PARENT_SETTLEMENT_CONFLICT");
    }
  };

  /** Resolve the referenced Task version and exact owner, validating any quoted report against that Task and author. */
  const humanTaskQuestionContext = async (project: RegisteredProject, message: ChannelMessage) => {
    const reference = message.humanCommand?.taskReference;
    if (reference === undefined) return undefined;
    const state = await interruptedWorkItems.readAtVersion(reference.workItemId, reference.expectedVersion, humanJiraAuthority(project, message.messageId));
    const agentId = message.humanCommand?.agentIds[0];
    const owner = state?.assignments.findLast(({ active }) => active)?.owner;
    if (state === undefined || state.projectId !== project.id || state.kind === "epic" || state.kind === "feature" ||
      owner?.kind !== "agent" || agentId === undefined || subagentProfileId(owner.id) !== subagentProfileId(agentId)) throw new Error("HUMAN_QUESTION_TASK_BINDING_INVALID");
    let sourceReport: { messageId: string; summary: string } | undefined;
    if (reference.sourceMessageId !== undefined) {

      const source = (await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: message.messageId, classification: ["internal"],
      }))?.messages.find(({ messageId }) => messageId === reference.sourceMessageId);
      if (source?.authorKind !== "agent" || source.authorId !== owner.id || source.tombstone !== undefined ||
        source.consultantUpdate?.workItemId !== state.id) throw new Error("HUMAN_QUESTION_TASK_BINDING_INVALID");
      sourceReport = { messageId: source.messageId, summary: source.consultantUpdate.summary };
    }
    return { workItemId: state.id, version: state.version, title: state.titleRef.replace(/^title:/u, ""), description: state.descriptionRef.replace(/^description:/u, ""),
      ...(state.submissions.at(-1) === undefined ? {} : { submission: state.submissions.at(-1)! }),
      ...(sourceReport === undefined ? {} : { sourceReport }) };
  };
  /** Derive a stable follow-up journal identity from the committed human source message. */
  const taskFollowupJournalId = (sourceId: string) => `human-task-reply:${uuidv5(sourceId, uuidv5.URL)}`;
  /** Persist the exact result, owner and repository context used to interpret a human follow-up; reuse the accepted envelope on replay. */
  const prepareHumanTaskFollowup = async (project: RegisteredProject, message: ChannelMessage): Promise<HumanTaskFollowupEnvelope> => {
    const authority = humanJiraAuthority(project, message.messageId);
    const prior = await managerHierarchyJournal.load(TENANT_ID, taskFollowupJournalId(message.messageId));
    if (prior !== undefined) return prior.command["envelope"] as unknown as HumanTaskFollowupEnvelope;
    const command = message.humanCommand;
    if (message.authorKind !== "human" || message.authorId !== SUBJECT_ID || command?.kind !== "followup" ||
      command.taskReference === undefined) throw new Error("HUMAN_TASK_FOLLOWUP_BINDING_INVALID");
    if (message.attachments?.length) throw new Error("HUMAN_TASK_FOLLOWUP_NEW_ATTACHMENTS_UNSUPPORTED");
    const reference = command.taskReference;
    const state = await interruptedWorkItems.read(reference.workItemId, authority);
    const owner = state?.assignments.findLast(({ active }) => active)?.owner;
    if (state === undefined || state.version !== reference.expectedVersion || owner?.kind !== "agent" || subagentProfileId(owner.id) !== subagentProfileId(command.agentIds[0]!) ||
      state.kind === "epic" || state.kind === "feature" || !["VERIFYING", "RESOLVED", "CLOSED"].includes(state.lifecycle)) {
      throw new Error("HUMAN_TASK_FOLLOWUP_BINDING_CHANGED");
    }
    await humanTaskQuestionContext(project, message);
    const submission = state.submissions.at(-1);
    if (reference.sourceMessageId !== undefined) {
      const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: message.messageId, classification: ["internal"],
      });
      const report = channel?.messages.find(({ messageId }) => messageId === reference.sourceMessageId)?.consultantUpdate;
      if (report?.kind === "submission" && report.submissionId !== submission?.id) throw new Error("HUMAN_TASK_FOLLOWUP_RESULT_CHANGED");
    }
    const artifactRefs = submission?.artifactRefs ?? [];
    const candidate = (await projectWorkspaces?.candidates(project.id, TENANT_ID))?.find((candidate) =>
      candidate.workItemId === state.id && candidate.agentId === owner.id && candidate.attemptId === submission?.submittedBy.agentAttemptId &&
      artifactRefs.includes(`artifact:git-candidate:${candidate.candidateId}`));
    const repository = await projectWorkspaces?.summary(project.id, TENANT_ID);
    const envelope: HumanTaskFollowupEnvelope = { projectId: project.id, projectRevision: project.revision, sourceMessageId: message.messageId,
      actorId: message.authorId, agentId: owner.id, workItemId: state.id, expectedVersion: state.version, instructions: command.description,
      ...(reference.sourceMessageId === undefined ? {} : { sourceReportId: reference.sourceMessageId }), artifactRefs,
      ...(candidate === undefined ? {} : { candidate: { candidateId: candidate.candidateId, commitSha: candidate.commitSha, branch: candidate.branch,
        accepted: ["RESOLVED", "CLOSED"].includes(state.lifecycle) && ["COMPLETED", "FIXED", "VERIFIED"].includes(state.resolutions.at(-1)?.code ?? "") } }),
      ...(repository === undefined ? {} : { repository: { repositoryId: repository.repositoryId, repositoryGeneration: repository.repositoryGeneration,
        headCommit: repository.headCommit, integrationRef: repository.integrationRef } }),
      githubConnected: (await projectGitHub.load({ tenantId: TENANT_ID, projectId: project.id })).status === "connected" };
    await managerHierarchyJournal.accept({ commandId: taskFollowupJournalId(message.messageId), sourceMessageId: message.messageId,
      commandFingerprint: createHash("sha256").update(JSON.stringify([command, message.authorId])).digest("hex"),
      command: JSON.parse(JSON.stringify({ commandKind: "humanTaskReply", actorId: SUBJECT_ID, envelope })) as JsonObject }, authority);
    return envelope;
  };
  /** Compile the recorded typed follow-up against historical Task state, recheck custody before effects and persist any rejection receipt. */
  const applyHumanTaskFollowup = async (project: RegisteredProject, sourceId: string, response?: ConsultationResponse, failure?: string): Promise<void> => {
    const commandId = taskFollowupJournalId(sourceId);
    const journal = await managerHierarchyJournal.load(TENANT_ID, commandId);
    if (journal === undefined || journal.status === "completed") return;
    const envelope = journal.command["envelope"] as unknown as HumanTaskFollowupEnvelope;
    const authority = humanJiraAuthority(project, sourceId);
    try {
      if (failure !== undefined) throw new Error(failure);
      if (envelope.actorId !== SUBJECT_ID || envelope.projectId !== project.id || envelope.sourceMessageId !== sourceId ||
        envelope.projectRevision !== project.revision || activatedProjects.get(project.id) !== project.revision ||
        // ADR-273: the human addresses the profile; the envelope binds the Task's exact subagent.
        response === undefined || subagentProfileId(response.participantId) !== subagentProfileId(envelope.agentId) ||
        response.taskFollowup === undefined) throw new Error("HUMAN_TASK_FOLLOWUP_BINDING_CHANGED");
      const state = await interruptedWorkItems.readAtVersion(envelope.workItemId, envelope.expectedVersion, authority);
      if (state === undefined) throw new Error("HUMAN_TASK_FOLLOWUP_BINDING_CHANGED");
      const compiled = compileHumanTaskFollowup(state, envelope, response.taskFollowup);
      // Historical state plus the durable typed response deterministically fixes every command.
      // Revalidate custody before the first effect; a committed successor is recovered normally.
      const current = await interruptedWorkItems.read(state.id, authority);
      if (compiled.git !== undefined && current?.executionContract?.humanDirection?.sourceMessageId !== sourceId) {
        if (projectWorkspaces === undefined) throw new Error("HUMAN_TASK_FOLLOWUP_RESULT_UNAVAILABLE");
        await projectWorkspaces.validateContract(project.id, compiled.git, TENANT_ID);
      }
      const receipts = await applyManagerJiraActions(project, sourceId, compiled.actions, "human", compiled.humanDirection);
      const rejected = receipts.find(({ status }) => status !== "committed");
      if (rejected !== undefined) throw new Error(rejected.reasonCode ?? "HUMAN_TASK_FOLLOWUP_REJECTED");
    } catch (error) {
      await recordHumanCommandReceipt(project, sourceId, envelope.workItemId, "rejected", safeReasonCode(error), "human-task-reply");
    }
    await managerHierarchyJournal.complete(commandId, authority);
  };

  const humanCommandOwner = new HumanCommandOwner({
    tenantId: TENANT_ID, subjectId: SUBJECT_ID, commands: humanChatCommands, attention: managerAttention,
    active: project => activatedProjects.get(project.id) === project.revision,
    validateQuestion: humanTaskQuestionContext, prepareFollowup: prepareHumanTaskFollowup,
    repository: async project => projectWorkspaces?.summary(project.id, TENANT_ID), authority: humanJiraAuthority,
    receipt: recordHumanCommandReceipt, reason: safeReasonCode,
    activateWork: (project, sourceMessageId, activation) => queueManagerActivation({ project, sourceMessageId, activation }),
    activateConsultation: (project, activation) => queueConsultationActivation(project, activation),
  });
  const dispatchHumanMessage = humanCommandOwner.dispatch.bind(humanCommandOwner);

  /** Construct requirement-write authority attributed to this project’s Manager turn. */
  const managerRequirementAuthority = (
    project: RegisteredProject,
    sourceMessageId: string,
  ) => {
    const manager = project.team.manager;
    if (manager === undefined) {
      throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    }
    return {
      tenantId: TENANT_ID,
      projectId: project.id,
      actor: {
        kind: "agent" as const,
        id: manager.id,
        agentAttemptId: `attempt:manager-turn:${sourceMessageId}`,
        executorId: "executor:manager-turn",
      },
      correlationId: `correlation:manager-requirements:${sourceMessageId}`,
      classification: ["internal"],
      retentionPolicyId: "retention:project-requirements",
      permissions: ["requirementSet:write"],
    };
  };

  /** Construct Plan-write authority attributed to this project’s Manager turn. */
  const managerPlanAuthority = (
    project: RegisteredProject,
    sourceMessageId: string,
  ) => {
    const manager = project.team.manager;
    if (manager === undefined) throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    return {
      tenantId: TENANT_ID,
      projectId: project.id,
      actor: {
        kind: "agent" as const,
        id: manager.id,
        agentAttemptId: `attempt:manager-turn:${sourceMessageId}`,
        executorId: "executor:manager-turn",
      },
      correlationId: `correlation:manager-plan:${sourceMessageId}`,
      classification: ["internal"],
      permissions: ["planVersion:write"],
    };
  };

  /** Construct consultation-write authority attributed to this project’s Manager turn. */
  const managerConsultationAuthority = (
    project: RegisteredProject,
    sourceMessageId: string,
  ) => {
    const manager = project.team.manager;
    if (manager === undefined) throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    return {
      tenantId: TENANT_ID,
      projectId: project.id,
      actor: {
        kind: "agent" as const,
        id: manager.id,
        agentAttemptId: `attempt:manager-turn:${sourceMessageId}`,
        executorId: "executor:manager-turn",
      },
      correlationId: `correlation:manager-consultation:${sourceMessageId}`,
      classification: ["internal"],
      permissions: ["consultation:write"],
    };
  };

  /** Attribute a consultation response to its exact participant and consultation attempt. */
  const consultationParticipantAuthority = (
    projectId: string,
    consultationId: string,
    participantId: string,
  ) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: {
      kind: "agent" as const,
      id: participantId,
      agentAttemptId: `attempt:consultation:${consultationId}:${participantId}`,
      executorId: "executor:consultation",
    },
    correlationId: `correlation:${consultationId}`,
    classification: ["internal"],
    permissions: ["consultation:respond"],
  });

  /** Give the consultation supervisor failure-recording authority without impersonating a participant. */
  const consultationFailureAuthority = (
    projectId: string,
    consultationId: string,
  ) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: {
      kind: "service" as const,
      id: "orchestra-consultation-supervisor",
      executorId: "executor:consultation",
    },
    correlationId: `correlation:${consultationId}`,
    classification: ["internal"],
    permissions: ["consultation:supervise"],
  });
  const consultationExecutionRuns = new Map<string, Promise<void>>();
  const consultationSettlementTails = new Map<string, Promise<void>>();

  /** Serialize each consultation’s outcomes, enforce cumulative usage bounds and durably publish completed responses or failures. */
  const settleConsultationParticipant = (
    project: RegisteredProject,
    activation: ManagerConsultationActivation,
    outcome:
      | { readonly kind: "response"; readonly result: Awaited<ReturnType<ConsultationExecutorPort["consult"]>> }
      | { readonly kind: "failure"; readonly reasonCode: string },
  ): Promise<void> => {
    const prior = consultationSettlementTails.get(activation.consultationId) ?? Promise.resolve();
    const settlement = prior.catch(() => undefined).then(async () => {
      const current = await consultationService.read(TENANT_ID, activation.consultationId);
      const replyJournal = await managerHierarchyJournal.load(TENANT_ID, taskFollowupJournalId(current.sourceMessageId));
      if (
        current.responses.some(({ participantId, round }) =>
          participantId === activation.participantId && round === activation.round) ||
        current.failures.some(({ participantId, round }) =>
          participantId === activation.participantId && (round ?? 1) === activation.round)
      ) return;
      const participantAuthority = consultationParticipantAuthority(
        project.id,
        activation.consultationId,
        activation.participantId,
      );
      const expectedVersion = current.version;
      const resultUsage = outcome.kind === "response"
        ? (outcome.result.inputTokens ?? 0) + (outcome.result.outputTokens ?? 0)
        : 0;
      const priorUsage = current.responses.reduce(
        (total, response) => total + (response.inputTokens ?? 0) + (response.outputTokens ?? 0),
        0,
      );
      const costMinor = outcome.kind === "response" ? outcome.result.costMinor ?? 0 : 0;
      const priorCostMinor = current.responses.reduce(
        (total, response) => total + (response.costMinor ?? 0),
        0,
      );
      const effectiveOutcome = outcome.kind === "response" && (replyJournal === undefined) !== (outcome.result.taskFollowup === undefined)
        ? { kind: "failure" as const, reasonCode: "HUMAN_TASK_FOLLOWUP_DECISION_INVALID" }
        : outcome.kind === "response" &&
        (priorUsage + resultUsage > current.specification.bounds.maxTokens ||
          priorCostMinor + costMinor > current.specification.bounds.maxCostMinor)
          ? { kind: "failure" as const, reasonCode: "CONSULTATION_USAGE_BOUND_EXCEEDED" }
          : outcome;
      const state = effectiveOutcome.kind === "response"
        ? await consultationService.recordResponse({
            consultationId: activation.consultationId,
            expectedVersion,
            response: {
              responseId: `consultation-response:${uuidv5(
                `${activation.consultationId}\0${activation.participantId}\0round:${activation.round}`,
                uuidv5.URL,
              )}`,
              participantId: activation.participantId,
              round: activation.round,
              ...effectiveOutcome.result,
              completedAt: now(),
            },
            idempotencyKey: `consultation-response:${uuidv5(
              `${activation.consultationId}\0${activation.participantId}\0round:${activation.round}`,
              uuidv5.URL,
            )}`,
            idempotencyFingerprint: createHash("sha256")
              .update(canonicalize(effectiveOutcome.result as unknown as CanonicalValue), "utf8")
              .digest("hex"),
          }, participantAuthority)
        : await consultationService.recordFailure({
            consultationId: activation.consultationId,
            expectedVersion,
            failure: {
              participantId: activation.participantId,
              round: activation.round,
              reasonCode: effectiveOutcome.reasonCode,
              failedAt: now(),
            },
            idempotencyKey: `consultation-failure:${uuidv5(
              `${activation.consultationId}\0${activation.participantId}\0round:${activation.round}`,
              uuidv5.URL,
            )}`,
            idempotencyFingerprint: createHash("sha256")
              .update(effectiveOutcome.reasonCode, "utf8")
              .digest("hex"),
          }, consultationFailureAuthority(project.id, activation.consultationId));
      const participant = resolveSubagent(project.team, activation.participantId);
      if (participant === undefined) throw new Error("CONSULTATION_PARTICIPANT_MISSING");
      const response = state.responses.find(
        ({ participantId, round }) =>
          participantId === activation.participantId && round === activation.round,
      );
      const failure = state.failures.find(
        ({ participantId, round }) =>
          participantId === activation.participantId && (round ?? 1) === activation.round,
      );
      if (replyJournal !== undefined) await applyHumanTaskFollowup(project, state.sourceMessageId, response, failure?.reasonCode);
      const planningStudio = state.specification.interactionMode === "planningStudio";
      if (planningStudio && state.status === "active") {
        if ((state.currentRound ?? 1) > activation.round) {
          for (const next of state.specification.participants) {
            queueConsultationActivation(project, {
              consultationId: state.id,
              participantId: next.logicalAgentId,
              round: state.currentRound ?? activation.round + 1,
            });
          }
        }
        return;
      }
      const content = response === undefined
        ? `Consultation response failed: ${failure?.reasonCode ?? "CONSULTATION_RUNTIME_FAILED"}`
        : planningStudio
          ? `Planning Studio ${state.status === "completed" ? "completed" : "requires a decision"} after round ${state.currentRound ?? activation.round}: ${state.specification.purpose}`
          : consultationResponseMessage(response);
      const messageId = await postChannelMessageWithRetry(
        collaboration,
        {
          channelId: projectRoomChannelId(TENANT_ID, project.id),
          content,
          consultantUpdate: {
            workItemId: activation.consultationId,
            kind: response === undefined ? "blocked" : "proposal",
            summary: response?.recommendation ?? failure?.reasonCode ?? "Consultation failed",
            artifactRefs: [],
            checkRefs: [],
            evidenceRefs: response === undefined
              ? []
              : [...response.findings, ...response.risks, ...response.openQuestions]
                  .flatMap(({ evidenceRefs }) => evidenceRefs),
            risks: response?.risks.map(({ statement }) => statement) ?? [],
          },
          idempotencyKey: `consultation-message:${activation.consultationId}:${activation.participantId}:${activation.round}`,
          missingChannelCode: "PROJECT_ROOM_MISSING",
        },
        {
          tenantId: TENANT_ID,
          projectId: project.id,
          actorId: participant.id,
          actorKind: "agent",
          correlationId: `correlation:${activation.consultationId}`,
          classification: ["internal"],
          ...agentRuntimeAttribution(participant),
        },
      );
      projectionInvalidations.publish({
        tenantId: TENANT_ID,
        scope: { kind: "project", resourceId: project.id },
      });
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "PROJECT_CHAT_CONSULTATION_RESULT_COMMITTED",
        subsystem: "collaboration",
        stage: "resultDelivery",
        projectId: project.id,
        channelId: projectRoomChannelId(TENANT_ID, project.id),
        workItemId: activation.consultationId,
        operationId: messageId,
        outcome: "succeeded",
      });
      const sourceChannel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
        correlationId: state.sourceMessageId, classification: ["internal"],
      });
      const directQuestion = sourceChannel?.messages.some((message) => message.authorKind === "human" &&
        (message.messageId === state.sourceMessageId && ["question", "followup"].includes(message.humanCommand?.kind ?? "") || message.humanDecisionRef === state.sourceMessageId));
      if (state.status !== "active" && !directQuestion) {
        await managerAttention.recordPending({
          sourceId: messageId,
          sourceKind: "consultantUpdate",
          consultantUpdate: {
            authorId: participant.id,
            workItemId: activation.consultationId,
            kind: state.status === "completed" ? "proposal" : "blocked",
            summary: state.status === "completed"
              ? "Bounded consultation completed"
              : "Bounded consultation requires a Project Lead decision",
            artifactRefs: [],
            checkRefs: [],
            evidenceRefs: state.responses.flatMap((entry) =>
              [...entry.findings, ...entry.risks, ...entry.openQuestions]
                .flatMap(({ evidenceRefs }) => evidenceRefs)
            ),
            risks: state.responses.flatMap((entry) =>
              entry.risks.map(({ statement }) => statement)
            ),
            committedAt: now(),
          },
        }, managerAttentionAuthority(project.id, messageId));
        queueManagerDrivenTurn?.({
          projectId: project.id,
          sourceMessageId: messageId,
          content,
          trigger: "consultantUpdate",
        });
      }
    });
    consultationSettlementTails.set(
      activation.consultationId,
      settlement.then(() => undefined, () => undefined),
    );
    return settlement;
  };

  /** Deduplicate the participant/round run, validate its binding and pass the remaining wall-time budget to the executor. */
  const queueConsultationActivation = (
    project: RegisteredProject,
    activation: ManagerConsultationActivation,
  ): void => {
    const key = `${activation.consultationId}\0${activation.participantId}\0${activation.round}`;
    if (consultationExecutionRuns.has(key)) return;

    const run = (async () => {
      const consultation = await consultationService.read(TENANT_ID, activation.consultationId);
      if (
        consultation.status !== "active" ||
        (consultation.currentRound ?? 1) !== activation.round ||
        consultation.responses.some(({ participantId, round }) =>
          participantId === activation.participantId && round === activation.round) ||
        consultation.failures.some(({ participantId, round }) =>
          participantId === activation.participantId && (round ?? 1) === activation.round)
      ) return;
      const participant = resolveSubagent(project.team, activation.participantId);
      const projectSnapshot = await readSnapshotEvents({
        projectId: project.id,
        activityLimit: 1,
      });
      const requirementVersion = projectRequirementSets(projectSnapshot.events)
        .flatMap(({ versions }) => versions).find(
        ({ id }) => id === consultation.specification.requirementSetVersionId,
      );

      const humanSource = (await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
        correlationId: consultation.sourceMessageId, classification: ["internal"],
      }))?.messages.find((message) => message.messageId === consultation.sourceMessageId && message.authorKind === "human" &&
        ["question", "followup"].includes(message.humanCommand?.kind ?? "") && message.humanCommand!.agentIds.some((id) => subagentProfileId(id) === subagentProfileId(activation.participantId)));
      if (participant === undefined || (requirementVersion === undefined && humanSource === undefined) || consultationExecutor === undefined) {
        await settleConsultationParticipant(project, activation, {
          kind: "failure",
          reasonCode: consultationExecutor === undefined
            ? "CONSULTATION_EXECUTOR_UNAVAILABLE"
            : "CONSULTATION_BINDING_INVALID",
        });
        return;
      }
      const elapsedMs = Math.max(
        0,
        Date.parse(now()) - Date.parse(consultation.createdAt),
      );
      const remainingWallTimeMs = consultation.specification.bounds.maxWallTimeMs - elapsedMs;
      if (remainingWallTimeMs <= 0) {
        await settleConsultationParticipant(project, activation, {
          kind: "failure",
          reasonCode: "CONSULTATION_WALL_TIME_BOUND_EXCEEDED",
        });
        return;
      }
      try {
        const followup = humanSource?.humanCommand?.kind === "followup" ? await prepareHumanTaskFollowup(project, humanSource) : undefined;
        const followupState = followup === undefined ? undefined : await interruptedWorkItems.readAtVersion(followup.workItemId, followup.expectedVersion, humanJiraAuthority(project, humanSource!.messageId));
        const result = await consultationExecutor.consult({
          tenantId: TENANT_ID,
          projectId: project.id,
          consultationId: activation.consultationId,
          contextReceiptId: consultation.contextReceiptId,
          participantId: participant.id,
          participantName: participant.name,
          participantRole: participant.role,
          round: activation.round,
          specification: {
            ...consultation.specification,
            bounds: {
              ...consultation.specification.bounds,
              maxWallTimeMs: remainingWallTimeMs,
            },
          },
          ...(requirementVersion === undefined ? {} : { requirementVersion }),
          ...(followup === undefined || followupState === undefined ? {} : { humanTaskFollowup: {
            envelope: followup, availableActions: humanTaskFollowupActions(followupState, followup),
          } }),
          ...(humanSource === undefined ? {} : { humanQuestion: {
            sourceMessageId: humanSource.messageId,
            ...(humanSource.humanCommand?.taskReference === undefined ? {} : { taskContext: (await humanTaskQuestionContext(project, humanSource))! }),
          } }),
          priorResponses: consultation.responses.filter(
            ({ round }) => round < activation.round,
          ),
        });
        await settleConsultationParticipant(project, activation, { kind: "response", result });
      } catch (error) {
        await settleConsultationParticipant(project, activation, {
          kind: "failure",
          reasonCode: consultationFailureReason(error),
        });
      }
    })();
    const tracked = run.catch(async (error: unknown) => {
      await recordDiagnostic(options.diagnostics, {
        severity: "error",
        code: "CONSULTATION_EXECUTION_FAILED",
        subsystem: "collaboration",
        stage: "executionDispatch",
        operationId: activation.consultationId,
        correlationId: `correlation:${activation.consultationId}`,
        projectId: project.id,
        reasonCode: safeReasonCode(error),
        retryable: true,
      });
    }).finally(() => {
      consultationExecutionRuns.delete(key);
    });
    consultationExecutionRuns.set(key, tracked);
  };
  const projectOutputFiles = new ProjectOutputFileReader(

    async (projectId, attemptId, output) =>
      output !== undefined ? (await projectOutputs?.read(TENANT_ID, projectId, output))?.root : attemptId === undefined
        ? workOutputRoot?.(projectId)
        : workWorkingOutputRoot?.(projectId, attemptId),
    limits,
  );
  // Review state is project-owned, never tied to the lifetime of an agent, renderer or checkout.
  const artifactReviews = projectOutputs === undefined || outputCustody === undefined ? undefined : new ArtifactReviewService({
    tenantId: TENANT_ID, events, clock: { now }, ids: { nextId: () => randomUUID() },
    outputs: projectOutputs, manifests: outputCustody,
    onOutputLimit: (projectId, workItemId, reasonCode) => recordDiagnostic(options.diagnostics, {
      severity: "warning", code: "ARTIFACT_OUTPUT_SYNC_SKIPPED", subsystem: "runtime", stage: "artifacts:register",
      projectId, workItemId, outcome: "degraded", reasonCode,
    }),
    manualReviewIds: async projectId => {
      if (!managerJiraCommands) throw new Error("ARTIFACT_REVIEW_SYNC_UNAVAILABLE");
      return new Set((await managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId }))
        .flatMap(group => group.manualWorkItemIds));
    },
    digest: value => createHash("sha256").update(value).digest("hex"),
    tasks: async projectId => (await readManagerTaskSources(projectId, false)).map(source => source.state),
    async readFile(projectId, root, source) {
      try {
        return await new ProjectOutputFileReader(() => root, limits).readReviewFile(projectId, source.path, source);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "ProjectOutputFileError") throw error;
        if (error.message === "OUTPUT_FILE_TOO_LARGE") reviewFailure(error.message, 413);
        if (error.message === "OUTPUT_FILE_FORMAT_UNSUPPORTED") reviewFailure(error.message, 415);
        if (error.message === "OUTPUT_FILE_CHANGED") reviewFailure(error.message, 409);
        reviewFailure("ARTIFACT_REVIEW_FILE_NOT_FOUND", 404);
      }
    },
  });
  /** Coalesce settlement and recovery. No workspace I/O, human decisions or blocking of the UI on startup. */
  const syncProjectAssets = async (projectId: string) => {
    if (!artifactReviews || closing) return;
    let changed = false;
    try {
      await artifactReviews.syncOutputs(projectId, () => { changed = true; });
    } catch (error) {
      await recordDiagnostic(options.diagnostics, { severity: "warning", code: "ARTIFACT_OUTPUT_SYNC_FAILED",
        subsystem: "runtime", stage: "artifacts:register", projectId, outcome: "failed", reasonCode: safeReasonCode(error) });
    } finally {
      if (changed) projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
    }
  };
  async function effectiveAssets<T extends import("../../application/index.js").ReviewedAssetSnapshot>(projectId: string, snapshot: T) {
    // Use the same journey read for private grants and Manager assignment routing.
    const verified = snapshot.assets.some(item => item.revisions.at(-1)?.verifiedOutput);
    const mode = verified || snapshot.assets.some(item => item.approvedRevision !== undefined) ? await readPhaseMode(projectId) : undefined;
    const library = verified ? availableReviewAssets(snapshot, mode,
      mode === "oneShot" ? await projectPlanCommands.read(TENANT_ID, projectId) : undefined) : snapshot;
    return { library, mode };
  }
  async function assertCurrentAssetUse(projectId: string, pins: readonly import("../../domain/index.js").ReviewedAssetBinding[]) {
    if (!pins.some(pin => pin.oneShot)) return;
    const { library: current } = await effectiveAssets(projectId, await readArtifactReviews(events, TENANT_ID, projectId));
    for (const pin of pins) {
      if (!pin.oneShot) continue;
      const asset = current.assets.find(item => item.id === pin.assetId);
      if (!asset || (asset.approvedRevision ?? asset.oneShotRevision) !== pin.revision) throw new Error("REVIEWED_ASSET_APPROVAL_REQUIRED");
    }
  }
  /** Rebuild bounded context from owned records for activation and continuation. */
  async function refreshTaskContext(
    task: import("../../ports/index.js").ManagedWorkTaskContext,
    agentId: string,
    followup?: string,
  ): Promise<import("../../ports/index.js").ManagedWorkTaskContext> {
    const projectContext = await managerProjectContext(task.scope.projectId, true, undefined, true);
    const continuity = compileManagerProjectContinuity(projectContext, limits,
      ({ code, counters }) => {
        void options.diagnostics?.record({ severity: "warning", code, counters,
          subsystem: "runtime", stage: "consultationInventory", projectId: task.scope.projectId }).catch(() => undefined);
      });
    const projectBaseline = compileConsultantProjectBaseline(continuity, task, agentId, followup, limits, projectContext.projectPlan);
    if (task.assignmentGeneration === undefined) throw new Error("MANAGER_JIRA_ASSIGNMENT_GENERATION_MISSING");
    const reviewDigests = compileTaskReviewDigests({
      tenantId: task.scope.tenantId, projectId: task.scope.projectId,
      recipientAgentId: agentId, authorizationGeneration: task.assignmentGeneration,
      findings: projectBaseline.jira.reviewFindings ?? [],
      digest: (preimage) => createHash("sha256").update(preimage, "utf8").digest("hex"),
    });
    const { findingsSources: _previousSources, reviewDigests: _previousDigests, profileRole: _previousRole, diagrams: _previousDiagrams, designs: _previousDesigns,
      visualDirection: _previousDirection, sceneBrief: _previousScene, takenOver: _previousTakeover,
      creativeRequirements: _previousTools, creativeKinds: _previousKinds, creativeFollowup: _previousFeedback,
      taskTools: _previousToolGuide, projectChecks: _previousChecks, engineering: _previousEngineering, research: _previousResearch, ...current } = task;
    // ADR-280: read the profile's current human-set instructions on every activation and retry.
    const project = (await loadRegistry()).projects.find(({ id }) => id === task.scope.projectId);
    const profile = resolveTeamAgent(project?.team ?? { consultants: [] }, agentId);
    const profileRole = profile?.roleInstructions === undefined ? undefined : { instructions: profile.roleInstructions };
    // ADR-319: a subagent whose first assignment follows another subagent's took the Task over and continues its work.
    const assignments = project === undefined ? [] : (await interruptedWorkItems.read(task.workItemId,
      humanJiraAuthority(project, `takeover:${task.workItemId}`)).catch(() => undefined))?.assignments ?? [];
    const joined = assignments.findIndex(({ owner }) => owner.kind === "agent" && owner.id === agentId);
    const takenOver = joined > 0 && assignments.slice(0, joined).some(({ owner }) => owner.kind === "agent");
    // ADR-315: the Task carries the outline of each diagram its words cite, at its latest revision; a cited diagram that does not exist adds nothing.
    const contract = task.executionContract ?? task.managerTask;
    const taskWords = [task.outcomeRef, ...(contract?.acceptanceCriteria ?? []), ...(contract?.evidenceRequirements ?? []),
      contract?.stopCondition ?? "", contract?.humanDirection?.followup?.instructions ?? "", followup ?? ""];
    const cited = citedDiagramNames(taskWords, limits);
    const diagrams = taskDiagramOutlines((await Promise.all(cited.map((name) => projectDiagrams.read(TENANT_ID, task.scope.projectId, name))))
      .filter(hasProjectDiagramDocument).map(projectDiagramView), limits);
    const designContext = taskProjectDesignContext(task, projectContext.projectDesigns ?? [], [...taskWords, task.managerTask?.summary ?? ""], limits);
    // ADR-420: and each file the human gave the project that its words cite as Artifacts/input:<id> joins its input attachments,
    // after the ones it names, so its subagent receives it as an assigned attachment. A cite of no Input adds nothing.
    const assignedInputs = current.managerTask?.inputAttachments ?? [];
    const citedInputIds = current.managerTask === undefined ? [] : citedProjectInputIds(taskWords, limits)
      .filter((id) => !assignedInputs.some(({ attachmentId }) => attachmentId === id));
    const projectInputs = citedInputIds.length === 0 ? [] : await projectInputsOf(task.scope.projectId);
    const citedInputs = citedInputIds.flatMap((id) => projectInputs.filter(({ attachmentId }) => attachmentId === id)
      .map(({ givenAt: _givenAt, ...reference }) => reference));
    // Snapshot project preferences with the owner's assignment so isolated helpers follow the same rules.
    // Output writers also receive guidance. Only Git submissions run the human's project commands.
    const mayWriteCode = (contract?.action ?? "work") === "work" && contract?.artifactPolicy !== "evidenceOnly";
    const checks = !contract?.git && !mayWriteCode ? undefined
      : (await projectChecks.settings(task.scope.projectId).catch(() => {
          void options.diagnostics?.record({ severity: "warning", code: "PROJECT_CHECK_SETTINGS_READ_FAILED",
            subsystem: "runtime", stage: "taskPreferences", projectId: task.scope.projectId,
            workItemId: task.workItemId }).catch(() => undefined);
          return undefined;
        }))?.settings;
    // Only a successful read of a legacy record implies defaults. Never infer permission to auto-format on read failure.
    const engineering = checks === undefined ? { ...DEFAULT_ENGINEERING_STANDARDS, enabled: false } : checks.engineering;
    // ADR-354: a research Task carries where its run stands, read from its journal at every activation.
    const researchSpecification = task.executionContract?.research;
    const research = researchSpecification === undefined ? undefined : researchTaskContext(researchSpecification,
      await researchRunService.read({ tenantId: TENANT_ID, projectId: task.scope.projectId, taskId: task.workItemId }).catch(() => undefined), now());
    // Only ordinary local readers use the sealed prerequisites. Resolve named records
    // directly, and keep their immutable identities on this attempt's bridge packet.
    const findingsSources: import("../../ports/index.js").FindingsSource[] = [];
    if (task.executionContract?.action === "work" && task.executionContract.artifactPolicy === "evidenceOnly" &&
        !task.executionContract.git && !task.executionContract.remoteExecution && !task.executionContract.reviewTask &&
        !task.executionContract.deliberation && task.dependencyWorkItemIds.length) {
      const items = new Map(projectContext.jira.items.map(item => [item.id, item]));
      const prefix = "artifact:git-candidate:";
      const selected = task.dependencyWorkItemIds.flatMap(workItemId => {
        const submission = items.get(workItemId)?.submissions.at(-1);
        const candidateId = submission?.artifactRefs.find(ref => ref.startsWith(prefix))?.slice(prefix.length);
        return candidateId ? [{ workItemId, candidateId, attemptId: submission?.workReport?.attemptId }] : [];
      });
      const candidates = selected.length ? await projectWorkspaces?.candidates(task.scope.projectId, TENANT_ID,
        { candidateIds: selected.map(entry => entry.candidateId) }) : [];
      for (const { workItemId, candidateId, attemptId } of selected) {
        const candidate = candidates?.find(entry => entry.candidateId === candidateId && entry.workItemId === workItemId &&
          (attemptId === undefined || entry.attemptId === attemptId));
        if (!candidate) throw new Error("PROJECT_GIT_CANDIDATE_UNAVAILABLE");
        findingsSources.push({ workItemId, candidateId, commitSha: candidate.commitSha });
      }
    }
    // A pinned revision remains the same asset across renames, handovers and short replies.
    // Rehydrate only for an assigned creative revision. Implementation references alone do
    // not turn ordinary code maintenance into an asset-authoring Task.
    const pins = contract?.reviewedAssets?.filter(pin => pin.purpose === "revision") ?? [];
    const subjects = pins.length && projectContext.creativeRequirements?.length
      ? projectCreativeSubjects(pins, (await readArtifactReviews(events, TENANT_ID, task.scope.projectId)).assets,
        projectContext.jira.items) : [];
    const creative = taskCreativeContext(current, projectContext.creativeRequirements ?? [], followup, subjects);
    const tools = await taskToolGuide({ ...current, ...creative }, () =>
      mcpSettings.load({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, correlationId: task.workItemId }), MCP_COMPONENTS, followup);
    return { ...current, projectBaseline,
      ...(findingsSources.length ? { findingsSources } : {}),
      ...(citedInputs.length === 0 || current.managerTask === undefined ? {} : {
        managerTask: { ...current.managerTask, inputAttachments: [...assignedInputs, ...citedInputs] } }),
      ...(reviewDigests.length === 0 ? {} : { reviewDigests: reviewDigests.map(({ delivery }) => delivery) }),
      ...(profileRole === undefined ? {} : { profileRole }),
      ...(diagrams.length === 0 ? {} : { diagrams }),
      ...designContext,
      ...(mayWriteCode && engineering ? { engineering } : {}),
      ...creative,
      ...(tools.length ? { taskTools: tools } : {}),
      ...(mayWriteCode && projectContext.sceneBrief ? { sceneBrief: true as const } : {}),
      ...(!contract?.git || checks === undefined || checks.commands.length === 0 ? {} : { projectChecks: {
        commands: checks.commands.map(({ name, command }) => ({ name, command })), holdMerge: checks.holdMerge } }),
      ...(research === undefined ? {} : { research }),
      ...(takenOver ? { takenOver } : {}) };
  }

  /**
   * ADR-293: the turn lock of the model server a profile uses when it runs on this machine or
   * the local network. Ollama's cloud models and remote endpoints run in parallel as before.
   */
  const localModelEndpoint = async (project: RegisteredProject, agentId: string): Promise<string | undefined> => {
    const binding = resolveTeamAgent(project.team, agentId);
    if (binding?.runtimeKind === "ollama-local") {
      const model = binding.configuredModel ?? "";
      return model.endsWith("-cloud") || model.endsWith(":cloud") ? undefined : localModelEndpointKey(OLLAMA_DEFAULT_BASE_URL);
    }
    if (binding?.runtimeKind !== "custom-api" || binding.providerProfileId === undefined || binding.configuredModel === undefined) return undefined;
    const custom = await providerAccounts.customModelBinding(binding.providerProfileId, binding.configuredModel,
      { tenantId: TENANT_ID, subjectId: SUBJECT_ID }).catch(() => undefined);
    return custom === undefined ? undefined : localModelEndpointKey(custom.baseUrl);
  };

  const providerWaits = new ProviderSessionWaits({
    now, waitUntil: waitForDeadline,
    changed: projectId => projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }),
    record: event => recordDiagnostic(options.diagnostics, event),
  });
  const taskActivationOwner = new TaskActivationOwner({
    providerWaits,
    reconcileRuntime: async (project, workItemId) => {
      await taskRecovery.queue(project, undefined, { workItemIds: new Set([workItemId]) });
    },
    paused: (projectId, agentId) => executionControl.paused(projectId, agentId),
    localModelEndpoint,
    tenantId: TENANT_ID, now, digest: value => createHash("sha256").update(value).digest("hex"),
    commands: managerJiraCommands, managedTaskActivations, slots: subagentTurnSlots, interruptedWorkItems, managerAttention,
    managerJiraAuthority, managerAttentionAuthority, refreshTaskContext, recordHumanCommandReceipt, safeReasonCode,
    project: async id => (await loadRegistry()).projects.find(project => project.id === id),
    active: project => !closing && activatedProjects.get(project.id) === project.revision,
    queueManagerTurn: input => queueManagerDrivenTurn?.(input), diagnostic: event => recordDiagnostic(options.diagnostics, event),
  });
  const queueManagerActivation = taskActivationOwner.queue.bind(taskActivationOwner);

  /** Require a continuation-capable executor and the addressed in-progress Task’s current owner, optionally checking its exact version. */
  const validateManagerConsultantResponse = async (input: {
    readonly project: RegisteredProject;
    readonly sourceMessageId: string;
    readonly response: ManagerConsultantResponse;
    readonly requireExpectedVersion?: boolean;
    readonly decisionAuthority?: "human";
  }): Promise<WorkItemState> => {
    if (workExecutor?.continue === undefined) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_EXECUTOR_UNAVAILABLE");
    }
    const current = await interruptedWorkItems.read(
      input.response.workItemId,
      managerJiraAuthority(input.project, input.sourceMessageId),
    );
    if (current === undefined) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_WORK_ITEM_NOT_FOUND");
    }
    if (
      input.requireExpectedVersion !== false &&
      current.version !== input.response.expectedVersion
    ) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_VERSION_CONFLICT");
    }
    if (current.lifecycle !== "IN_PROGRESS") {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_NOT_IN_PROGRESS");
    }
    const owner = current.assignments.findLast(({ active }) => active)?.owner;
    // ADR-273: a response may name the owning subagent or the profile it was spawned from.
    if (
      owner?.kind !== "agent" ||
      (owner.id !== input.response.agentId &&
        (isSubagentId(input.response.agentId) || subagentProfileId(owner.id) !== input.response.agentId))
    ) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_OWNER_CHANGED");
    }
    return current;
  };

  const consultantResponseOwner = new ConsultantResponseOwner({
    providerWaits,
    active: project => !closing && activatedProjects.get(project.id) === project.revision,
    reconcileRuntime: async (project, workItemId) => {
      await taskRecovery.queue(project, undefined, { workItemIds: new Set([workItemId]) });
    },
    paused: (projectId, agentId) => executionControl.paused(projectId, agentId),
    localModelEndpoint,
    tenantId: TENANT_ID, subjectId: SUBJECT_ID, workExecutor, slots: subagentTurnSlots, consultantResponseDeliveries,
    interruptedWorkItems, managerAttention, managerJiraAuthority, consultantResponseDeliveryAuthority,
    managerAttentionAuthority, validateManagerConsultantResponse, recordHumanCommandReceipt, safeReasonCode,
    queueManagerTurn: input => queueManagerDrivenTurn?.(input),
    diagnostic: event => recordDiagnostic(options.diagnostics, event),
  });
  const queueManagerConsultantResponse = consultantResponseOwner.queue.bind(consultantResponseOwner);

  /** Apply authored work commands sequentially with version/idempotency fences and per-command receipts; this batch is not one atomic transaction. */
  const applyManagerJiraActions = async (
    project: RegisteredProject,
    sourceMessageId: string,
    actions: readonly ManagerJiraAction[],
    decisionAuthority?: "human",
    taskFollowupDirection?: HumanTaskDirection,
    /** ADR-256: a human budget Continue keeps the Task's recorded completion policy and marks its assignment. */
    handoverOptions?: { readonly keepCompletionPolicy: true; readonly responsibilityAssignmentId: string; readonly deferUntilActive?: true },
  ): Promise<readonly ManagerCommandReceipt[]> => {
    const manager = project.team.manager;
    if (manager === undefined) {
      throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
    }
    const humanDirection = decisionAuthority === "human" && handoverOptions === undefined ? taskFollowupDirection ?? { actorId: SUBJECT_ID, sourceMessageId, commandKind: "task" as const, completion: "onValidatedSubmission" as const } : undefined;
    const managerActor = decisionAuthority === "human" ? { kind: "user", id: SUBJECT_ID } as const : {
      kind: "agent",
      id: manager.id,
      agentAttemptId: `attempt:manager-turn:${sourceMessageId}`,
      executorId: "executor:manager-turn",
    } as const;
    const receipts: ManagerCommandReceipt[] = [];
    // A native review handover depends on its preceding findings being committed.
    // Other authored batches retain their independent per-command behavior.
    const reviewRepairBatch = sourceMessageId.startsWith("manager-mcp:") && actions.length === 2 &&
      actions[0]?.action === "requestChanges" && actions[0].clientRef === "review-changes" &&
      actions[1]?.action === "handover" && actions[1].clientRef === "review-handover" &&
      actions[0].workItemId === actions[1].workItemId && actions[1].expectedVersion === actions[0].expectedVersion + 1;
    for (let action of actions) {
      if (decisionAuthority === "human" || sourceMessageId.startsWith("manager-mcp:")) {

        const priorReceipt = (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
          .find((receipt) => receipt.sourceId === sourceMessageId && receipt.clientRef === action.clientRef);
        if (priorReceipt !== undefined) { receipts.push(priorReceipt); if (priorReceipt.status === "rejected") break; continue; }
      }
      let currentVersion: number | undefined;
      let currentLifecycle: string | undefined;
      const correlationId =
        `correlation:manager-jira:${sourceMessageId}:${action.clientRef}`;
      try {
        if (
          (action.action === "handover" ||
            action.action === "assign" ||
            action.action === "start") &&
          !isTeamAgent(project.team, action.agentId)
        ) {
          throw new Error("MANAGER_JIRA_ACTION_AGENT_NOT_ROSTERED");
        }
        const readAuthority = decisionAuthority === "human" ? humanJiraAuthority(project, sourceMessageId) : managerJiraAuthority(project, sourceMessageId);
        const current = await interruptedWorkItems.read(
          action.workItemId,
          readAuthority,
        );
        if (current === undefined) {
          throw new Error("MANAGER_JIRA_ACTION_WORK_ITEM_NOT_FOUND");
        }
        // ADR-273: a profile ID keeps the Task's most recent subagent from that
        // profile, retaining its conversation; another profile spawns a new subagent.
        if ((action.action === "handover" || action.action === "assign" || action.action === "start") && !isSubagentId(action.agentId)) {
          const lastOwner = current.assignments.findLast(({ owner }) => owner.kind === "agent")?.owner.id;
          const agentId = lastOwner !== undefined && subagentProfileId(lastOwner) === action.agentId
            ? lastOwner : spawnSubagentId(action.agentId, "assignment", action.workItemId, sourceMessageId, action.clientRef);
          action = { ...action, agentId };
        }
        // PM-134 / ADR-185: creation provenance does not restrict the current
        // Project Lead's typed Task commands. Keep the real decision actor and
        // the recorded human completion policy through updates and handovers.
        // PM-134: recover an already committed mutation before rechecking its old version.
        // The immutable command journal binds this exact action; event receipts bind its effect.
        if (decisionAuthority === "human") {
          const startUuid = action.action === "start" ? uuidv5(JSON.stringify(["orchestra", "manager-start", TENANT_ID, project.id, current.id, sourceMessageId, action.clientRef]), uuidv5.URL) : undefined;
          const prior = await events.readIdempotencyReceipt({ tenantId: TENANT_ID, aggregateType: "workItem", aggregateId: current.id,
            idempotencyKey: startUuid === undefined ? `manager-jira:${sourceMessageId}:${action.clientRef}` : `manager-start:${startUuid}:start:${action.expectedVersion}`,
            idempotencyFingerprint: startUuid === undefined ? createHash("sha256").update(JSON.stringify(action)).digest("hex") : `${current.id}:start:${action.expectedVersion}:manager-command-v1` });
          if (prior.status === "idempotencyConflict") throw new Error("MANAGER_JIRA_ACTION_IDEMPOTENCY_CONFLICT");
          if (prior.status === "deduplicated") {
            const settled = prior.event.payload["state"] as unknown as WorkItemState;
            receipts.push(await managerAttention.recordCommandReceipt({ sourceId: sourceMessageId, decisionAuthority, clientRef: action.clientRef,
              action: action.action, workItemId: current.id, status: "committed", expectedVersion: action.expectedVersion,
              currentVersion: settled.version, currentLifecycle: settled.lifecycle, reason: action.reason },
              { tenantId: TENANT_ID, projectId: project.id, actor: managerActor, correlationId, classification: ["internal"] }));
            if ((action.action === "start" || action.action === "handover") && current.version === settled.version && managerJiraCommands !== undefined) {
              const activation = await managerJiraCommands.activationForHandover({ authority: readAuthority, tenantId: TENANT_ID, projectId: project.id,
                sourceMessageId, managerId: manager.id, state: settled, targetAgentId: action.agentId, taskAction: action.taskAction,
                kind: action.kind, acceptanceCriteria: action.acceptanceCriteria, evidenceRequirements: action.evidenceRequirements, stopCondition: action.stopCondition });
              if (activation !== undefined) queueManagerActivation({ project, sourceMessageId, activation });
            }
            continue;
          }
        }
        currentVersion = current.version;
        currentLifecycle = current.lifecycle;
        if (current.version !== action.expectedVersion) {
          throw new Error("MANAGER_JIRA_ACTION_VERSION_CONFLICT");
        }
        const authority = {
          ...readAuthority,
          workspaceId: current.workspaceId,
          classification: current.classification,
          aclSnapshotId: current.aclSnapshotId,
          retentionPolicyId: current.retentionPolicyId,
        };
        const idempotencyKey =
          `manager-jira:${sourceMessageId}:${action.clientRef}`;
        const idempotencyFingerprint = createHash("sha256")
          .update(JSON.stringify(action))
          .digest("hex");
        const base = {
          workItemId: action.workItemId,
          expectedVersion: action.expectedVersion,
          idempotencyKey,
          idempotencyFingerprint,
        };
        if (
          action.action === "reopen" &&
          (current.kind === "epic" || current.kind === "feature")
        ) {
          throw new Error("MANAGER_JIRA_CLOSED_PARENT_IMMUTABLE");
        }
        if (action.action === "start") {
          if (managerJiraCommands === undefined) {
            throw new Error("MANAGER_JIRA_EXECUTOR_UNAVAILABLE");
          }
          const started = await managerJiraCommands.startAssignedFeature({
            ...(humanDirection === undefined ? {} : { humanDirection }),
            tenantId: TENANT_ID,
            projectId: project.id,
            sourceMessageId,
            managerId: manager.id,
            state: current,
            action,
            authority,
          });
          await recordDiagnostic(options.diagnostics, {
            severity: "info",
            code: "MANAGER_JIRA_ACTION_COMMITTED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId: `${action.action}:${action.workItemId}`,
            correlationId,
          });
          receipts.push(await managerAttention.recordCommandReceipt(
            {
              sourceId: sourceMessageId,
              ...(decisionAuthority === undefined ? {} : { decisionAuthority }),
              clientRef: action.clientRef,
              action: action.action,
              workItemId: action.workItemId,
              status: "committed",
              expectedVersion: action.expectedVersion,
              currentVersion: started.state.version,
              reason: action.reason,
            },
            {
              tenantId: TENANT_ID,
              projectId: project.id,
              actor: managerActor,
              correlationId,
              classification: ["internal"],
            },
          ));
          queueManagerActivation({
            project,
            sourceMessageId,
            activation: started.activation,
          });
          continue;
        }
        if (action.action === "handover") {
          if (managerJiraCommands === undefined) {
            throw new Error("MANAGER_JIRA_EXECUTOR_UNAVAILABLE");
          }
          if (
            current.kind === "epic" ||
            current.kind === "feature" ||
            current.planTask === undefined ||
            (current.planTask.workKind !== undefined &&
              current.planTask.workKind !== action.kind)
          ) {
            throw new Error("MANAGER_JIRA_HANDOVER_NOT_DISPATCHABLE");
          }
        }
        const result = await (async () => {
          switch (action.action) {
            case "update":
              return interruptedWorkItems.update(
                {
                  ...base,
                  input: {
                    ...(action.title === undefined
                      ? {}
                      : { titleRef: `title:${action.title}` }),
                    ...(action.description === undefined
                      ? {}
                      : { descriptionRef: `description:${action.description}` }),
                    ...(action.priority === undefined
                      ? {}
                      : { priority: action.priority }),
                    ...(action.taskAction === undefined
                      ? {}
                      : {
                          executionContract: {
                    ...((humanDirection ?? current.executionContract?.humanDirection) === undefined ? {} : { humanDirection: humanDirection ?? current.executionContract!.humanDirection! }),
                            action: action.taskAction,
                            ...(current.executionContract?.designSkill === undefined ? {} : { designSkill: current.executionContract.designSkill }),
                            ...(current.executionContract?.helperProfileIds ? { helperProfileIds: [...current.executionContract.helperProfileIds] } : {}),
                            ...(current.executionContract?.reviewedAssets ? { reviewedAssets: structuredClone(current.executionContract.reviewedAssets) } : {}),
                            ...(action.artifactPolicy === undefined
                              ? {}
                              : { artifactPolicy: action.artifactPolicy }),
                            ...(action.previewOperationBudget === undefined
                              ? {}
                              : {
                                  previewOperationBudget:
                                    action.previewOperationBudget,
                                }),
                            ...(action.remoteExecution === undefined
                              ? {}
                              : {
                                  remoteExecution: structuredClone(
                                    action.remoteExecution,
                                  ),
                                }),
                            acceptanceCriteria: action.acceptanceCriteria!,
                            ...(action.git === undefined ? {} : { git: structuredClone(action.git) }),
                            ...(action.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(action.gitUpstreamRefresh) }),
                            ...(action.githubOperations === undefined ? {} : { githubOperations: structuredClone(action.githubOperations) }),
                            evidenceRequirements: action.evidenceRequirements!,
                            stopCondition: action.stopCondition!,
                            ...(current.executionContract?.reviewTask === undefined
                              ? {}
                              : {
                                  reviewTask: structuredClone(
                                    current.executionContract.reviewTask,
                                  ),
                                }),
                          },
                        }),
                  },
                },
                authority,
              );
            case "assign":
              return interruptedWorkItems.assign(
                {
                  ...base,
                  targetOwner: { kind: "agent", id: action.agentId },
                  responsibilityAssignmentId:
                    `responsibility:${action.workItemId}:${action.agentId}`,
                },
                authority,
              );
            case "handover":
              return interruptedWorkItems.handover(
                {
                  ...base,
                  targetOwner: { kind: "agent", id: action.agentId },
                  responsibilityAssignmentId: handoverOptions?.responsibilityAssignmentId ??
                    `responsibility:${action.workItemId}:${action.agentId}`,
                  ...(action.clearsTakeoverWait === true ? { clearsTakeoverWait: true as const } : {}),
                  executionContract: {
                    ...((humanDirection ?? current.executionContract?.humanDirection) === undefined ? {} : { humanDirection: humanDirection ?? current.executionContract!.humanDirection! }),
                    // PM-134: retrying a Task retains its selected room and
                    // evidence scope; a handover does not author another round.
                    ...(current.executionContract?.deliberation === undefined ? {} : {
                      deliberation: structuredClone(current.executionContract.deliberation),
                    }),
                    // ADR-354: a retried or resumed research run keeps its run.
                    ...(current.executionContract?.research === undefined ? {} : {
                      research: structuredClone(current.executionContract.research),
                    }),
                    action: action.taskAction,
                    ...(current.executionContract?.designSkill === undefined ? {} : { designSkill: current.executionContract.designSkill }),
                    ...(current.executionContract?.helperProfileIds ? { helperProfileIds: [...current.executionContract.helperProfileIds] } : {}),
                    ...(current.executionContract?.reviewedAssets ? { reviewedAssets: structuredClone(current.executionContract.reviewedAssets) } : {}),
                    ...(action.artifactPolicy === undefined
                      ? {}
                      : { artifactPolicy: action.artifactPolicy }),
                    ...(action.previewOperationBudget === undefined
                      ? {}
                      : {
                          previewOperationBudget:
                            action.previewOperationBudget,
                        }),
                    ...(action.remoteExecution === undefined
                      ? {}
                      : {
                          remoteExecution: structuredClone(
                            action.remoteExecution,
                          ),
                        }),
                    acceptanceCriteria: action.acceptanceCriteria,
                    ...(action.git === undefined ? {} : { git: structuredClone(action.git) }),
                    ...(action.gitUpstreamRefresh === undefined ? {} : { gitUpstreamRefresh: structuredClone(action.gitUpstreamRefresh) }),
                    ...(action.githubOperations === undefined ? {} : { githubOperations: structuredClone(action.githubOperations) }),
                    evidenceRequirements: action.evidenceRequirements,
                    stopCondition: action.stopCondition,
                    ...(current.executionContract?.reviewTask === undefined
                      ? {}
                      : {
                          reviewTask: structuredClone(
                            current.executionContract.reviewTask,
                          ),
                        }),
                  },
                },
                authority,
              );
            case "block":
              return interruptedWorkItems.setOverlay(
                {
                  ...base,
                  waitKind: action.waitKind,
                  attention: "BLOCKED",
                  reasonRef: `reason:${action.reason}`,
                },
                authority,
              );
            case "clearBlock":
              return interruptedWorkItems.setOverlay(
                { ...base, waitKind: "NONE", attention: "NORMAL" },
                authority,
              );
            // ADR-319: the takeover waits on the human's answer, recorded on the Task itself.
            case "requestTakeover":
              return interruptedWorkItems.setOverlay(
                { ...base, waitKind: "APPROVAL", attention: "NEEDS_INPUT", reasonRef: taskTakeoverReasonRef(action.profileId, action.reason) },
                authority,
              );
            case "link":
              return interruptedWorkItems.link(
                {
                  ...base,
                  relationship: {
                    kind: action.relationshipKind,
                    sourceId: action.workItemId,
                    targetId: action.targetWorkItemId,
                    hard: action.hard,
                  },
                },
                authority,
              );
            case "requestChanges":
              return interruptedWorkItems.requestChanges(
                { ...base, affectedCheckKeys: action.affectedCheckKeys },
                authority,
              );
            case "reopen":
              return interruptedWorkItems.reopen(
                {
                  ...base,
                  target: action.target,
                  reasonRef: `manager:${sourceMessageId}:${action.clientRef}`,
                },
                authority,
              );
            case "cancel":
              return interruptedWorkItems.cancel(
                { ...base, effectsReconciled: action.effectsReconciled },
                authority,
              );
            case "close":
              return interruptedWorkItems.projectLeadClose(
                {
                  ...base,
                  downstreamAcknowledged: action.downstreamAcknowledged,
                  reasonRef:
                    `manager:${sourceMessageId}:${action.clientRef}:${action.reason}`,
                },
                authority,
              );
          }
        })();
        if (
          result.append.status !== "appended" &&
          result.append.status !== "deduplicated"
        ) {
          throw new Error(
            result.append.status === "versionConflict"
              ? "MANAGER_JIRA_ACTION_VERSION_CONFLICT"
              : "MANAGER_JIRA_ACTION_IDEMPOTENCY_CONFLICT",
          );
        }
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "MANAGER_JIRA_ACTION_COMMITTED",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId: `${action.action}:${action.workItemId}`,
          correlationId,
        });
        const handoverActivation = action.action === "handover"
          ? await managerJiraCommands!.activationForHandover({
              authority,
              tenantId: TENANT_ID,
              projectId: project.id,
              sourceMessageId,
              managerId: manager.id,
              state: result.requestedState,
              targetAgentId: action.agentId,
              taskAction: action.taskAction,
              kind: action.kind,
              acceptanceCriteria: action.acceptanceCriteria,
              evidenceRequirements: action.evidenceRequirements,
              stopCondition: action.stopCondition,
            })
          : undefined;
        receipts.push(await managerAttention.recordCommandReceipt(
          {
            sourceId: sourceMessageId,
              ...(decisionAuthority === undefined ? {} : { decisionAuthority }),
            clientRef: action.clientRef,
            action: action.action,
            workItemId: action.workItemId,
            status: "committed",
            expectedVersion: action.expectedVersion,
            currentVersion: result.requestedState.version,
            currentLifecycle: result.requestedState.lifecycle,
            reason: action.reason,
          },
          {
            tenantId: TENANT_ID,
            projectId: project.id,
            actor: managerActor,
            correlationId,
            classification: ["internal"],
          },
        ));
        if (handoverActivation !== undefined && (handoverOptions?.deferUntilActive !== true ||
            !closing && activatedProjects.get(project.id) === project.revision)) {
          queueManagerActivation({
            project,
            sourceMessageId,
            activation: handoverActivation,
          });
        }
      } catch (error) {
        const reasonCode = safeReasonCode(error);
        receipts.push(await managerAttention.recordCommandReceipt(
          {
            sourceId: sourceMessageId,
              ...(decisionAuthority === undefined ? {} : { decisionAuthority }),
            clientRef: action.clientRef,
            action: action.action,
            workItemId: action.workItemId,
            status: "rejected",
            expectedVersion: action.expectedVersion,
            ...(currentVersion === undefined ? {} : { currentVersion }),
            ...(currentLifecycle === undefined
              ? {}
              : { currentLifecycle }),
            reasonCode,
            reason: action.reason,
          },
          {
            tenantId: TENANT_ID,
            projectId: project.id,
            actor: managerActor,
            correlationId,
            classification: ["internal"],
          },
        ));
        await recordDiagnostic(options.diagnostics, {
          severity: "warning",
          code: "MANAGER_JIRA_ACTION_REJECTED",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId: `${action.action}:${action.workItemId}`,
          correlationId,
          reasonCode,
          retryable: true,
          ...(currentVersion === undefined
            ? {}
            : { counters: { currentVersion } }),
        });
        if (reviewRepairBatch && action.action === "requestChanges") break;
      }
    }
    return receipts;
  };
  const humanProjectCommandRuns = new Map<string, Promise<unknown>>();

  /** Resolve a registered project only after authenticating the local human command principal. */
  const requireHumanCommandProject = async (input: { tenantId: string; subjectId: string; projectId: string }) => {
    if (input.tenantId !== TENANT_ID || input.subjectId !== SUBJECT_ID) {
      throw Object.assign(new Error("HUMAN_PROJECT_COMMAND_FORBIDDEN"), { statusCode: 403 });
    }

    const project = (await loadRegistry()).projects.find(({ id }) => id === input.projectId);
    if (project === undefined) throw Object.assign(new Error("PROJECT_NOT_FOUND"), { statusCode: 404 });
    return project;
  };

  /** Expose current command context and choose a default follow-up target only when the nontruncated Task list makes it unambiguous. */
  const humanProjectCommandContext = async (input: { tenantId: string; subjectId: string; projectId: string }) => {
    const project = await requireHumanCommandProject(input);
    const context = await managerProjectContext(project.id);
    return { projectId: project.id, projectRevision: project.revision, active: activatedProjects.get(project.id) === project.revision,
      followupTargetsComplete: !context.jira.truncated,
      // ADR-273: humans address a subagent profile; its targets are the Tasks of every subagent spawned from it.
      followupTargets: project.team.consultants.map(({ id: agentId }) => {
        const tasks = context.jira.items.filter((item) => item.level === "task" && ["IN_PROGRESS", "VERIFYING", "RESOLVED", "CLOSED"].includes(item.state) &&
          item.assignedTo?.kind === "agent" && subagentProfileId(item.assignedTo.id) === agentId).map((item) => ({
          workItemId: item.id, expectedVersion: item.version, key: item.key, title: item.title, mode: item.state === "IN_PROGRESS" ? "continue" : "reply" }));
        const current = tasks.filter(({ mode }) => mode === "continue");
        const unambiguous = current.length === 1 ? current[0] : tasks.length === 1 ? tasks[0] : undefined;
        return { agentId, tasks, ...(!context.jira.truncated && unambiguous !== undefined ? { defaultTaskId: unambiguous.workItemId } : {}) };
      }),
      team: project.team, jira: context.jira, requirementSets: context.requirementSets, plans: context.planVersions,
      consultations: context.consultations, projectOutputs: context.projectOutputs };
  };

  /** Journal the bounded typed human decision before effects, preserve per-action receipts on replay and coalesce concurrent submissions by command ID. */
  const submitHumanProjectCommand = async (input: { tenantId: string; subjectId: string; projectId: string;
    projectRevision: number; idempotencyKey: string; decision: unknown; replyToMessageId?: string }): Promise<unknown> => {
    const project = await requireHumanCommandProject(input);
    let decision: ManagerTurnDecision | HumanOperatorRetryDecision | HumanTaskRetryDecision;
    try {
      const serialized = JSON.stringify(input.decision);
      if (serialized.length > 256_000) throw new Error("oversized");
      decision = parseHumanTaskRetry(input.decision) ?? parseHumanOperatorRetry(input.decision) ?? parseManagerTurnDecision(serialized);
      if (decision.kind === "statusAnswer") throw new Error("status is observed through the project projection");
    } catch { throw Object.assign(new Error("HUMAN_PROJECT_COMMAND_INVALID"), { statusCode: 400 }); }
    // ADR-273: a human reply names the subagent profile; bind it to the Task's own subagent.
    if (decision.kind === "conversation" && decision.consultantResponses?.length) {
      const readAuthority = humanJiraAuthority(project, `human-reply-owner:${input.idempotencyKey}`);
      decision = { ...decision, consultantResponses: await Promise.all(decision.consultantResponses.map(async (response) => {
        if (isSubagentId(response.agentId)) return response;
        const owner = (await interruptedWorkItems.read(response.workItemId, readAuthority))?.assignments.findLast(({ active }) => active)?.owner;
        return owner?.kind === "agent" && subagentProfileId(owner.id) === response.agentId ? { ...response, agentId: owner.id } : response;
      })) };
    }
    const commandId = `human-command:${uuidv5(`${project.id}\0${input.idempotencyKey}`, uuidv5.URL)}`;
    const authority = humanJiraAuthority(project, commandId);
    const existing = await managerHierarchyJournal.load(TENANT_ID, commandId);
    // ADR-427: new standalone human assignments are retired; a saved exact command still reconciles its receipt.
    if (existing === undefined && decision.kind === "projectWork") {
      throw Object.assign(new Error("HUMAN_COMMAND_REMOVED"), { statusCode: 400, orchestraReasonCode: "HUMAN_COMMAND_REMOVED" });
    }
    // Freeze the authored handover in the command journal so a crash after the
    // Task event can recover its exact idempotency receipt without using new state.
    let operatorAction: ManagerJiraAction | undefined;
    if (decision.kind === "operatorRetry" || decision.kind === "taskRetry") {
      operatorAction = existing?.command["operatorAction"] as unknown as ManagerJiraAction | undefined;
      if (operatorAction === undefined) {
        try {
          const state = await interruptedWorkItems.read(decision.workItemId, authority);
          if (state?.projectId !== project.id) throw new Error("TASK_RETRY_NOT_CURRENT");
          operatorAction = decision.kind === "operatorRetry" ? humanOperatorRetryAction(state, decision)
            : humanTaskRetryAction(state, decision, await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration));
        } catch (error) {
          throw Object.assign(error instanceof Error ? error : new Error("TASK_OPERATOR_CONTINUATION_NOT_ADMITTED"),
            { statusCode: 409, orchestraReasonCode: decision.kind === "operatorRetry" ? "TASK_OPERATOR_CONTINUATION_NOT_ADMITTED" : "TASK_RETRY_NOT_CURRENT" });
        }
      }
    }
    const command = JSON.parse(JSON.stringify({ commandKind: decision.kind === "operatorRetry" ? "humanOperatorRetry" : decision.kind === "taskRetry" ? "humanTaskRetry" : "humanProjectDecision", projectId: project.id,
      projectRevision: input.projectRevision, idempotencyKey: input.idempotencyKey, actorId: SUBJECT_ID, decision, wireDecision: input.decision,
      ...(operatorAction === undefined ? {} : { operatorAction }),
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }) })) as JsonObject;
    const commandFingerprint = createHash("sha256").update(JSON.stringify(command)).digest("hex");
    if (existing !== undefined && existing.commandFingerprint !== commandFingerprint) {
      throw Object.assign(new Error("HUMAN_PROJECT_COMMAND_IDEMPOTENCY_CONFLICT"), { statusCode: 409 });
    }

    /** Return only receipts belonging to this accepted human command. */
    const result = async () => ({ commandId, receipts: (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
      .filter(({ sourceId }) => sourceId === commandId) });
    if (existing?.status === "completed") return existing.result ?? result();
    if (input.replyToMessageId !== undefined && existing === undefined) {
      const response = decision.kind === "conversation" && decision.consultantResponses?.length === 1 ? decision.consultantResponses[0] : undefined;
      const source = (await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: commandId, classification: ["internal"],
      }))?.messages.find(({ messageId }) => messageId === input.replyToMessageId);
      if (response === undefined || source?.authorKind !== "agent" || source.authorId !== response.agentId || source.tombstone !== undefined ||
        source.consultantUpdate?.workItemId !== response.workItemId) throw Object.assign(new Error("HUMAN_TASK_REPLY_SOURCE_INVALID"), { statusCode: 409 });
    }
    if (project.revision !== input.projectRevision || activatedProjects.get(project.id) !== project.revision) {
      throw Object.assign(new Error("HUMAN_PROJECT_COMMAND_PROJECT_NOT_CURRENT_OR_ACTIVE"), { statusCode: 409 });
    }
    const inFlight = humanProjectCommandRuns.get(commandId);
    if (inFlight !== undefined) return inFlight;

    const run = (async () => {
      await managerHierarchyJournal.accept({ commandId, sourceMessageId: commandId, commandFingerprint, command }, authority);
      const priorReceipts = await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id });

      /** Reuse a prior action receipt, otherwise execute once here and persist success or the actual rejection cause. */
      const record = async (clientRef: string, action: ManagerCommandReceipt["action"], workItemId: string,
        expectedVersion: number, execute: () => Promise<number | { currentVersion: number; targetId: string } | undefined>) => {
        const prior = priorReceipts.find((receipt) => receipt.sourceId === commandId && receipt.clientRef === clientRef);
        if (prior !== undefined) return prior.status === "committed";
        let receipt: Parameters<ManagerAttentionService["recordCommandReceipt"]>[0];
        try { const outcome = await execute(); const currentVersion = typeof outcome === "object" ? outcome.currentVersion : outcome; receipt = { sourceId: commandId, clientRef, action, workItemId: typeof outcome === "object" ? outcome.targetId : workItemId,
          expectedVersion, ...(currentVersion === undefined ? {} : { currentVersion }), status: "committed",
          reason: "Human project decision committed; Manager FYI only.", decisionAuthority: "human" }; }
        catch (error) { receipt = { sourceId: commandId, clientRef, action, workItemId, expectedVersion, status: "rejected",
          reasonCode: safeReasonCode(error), reason: "Human project decision requires attention; Manager FYI only.", decisionAuthority: "human" }; }
        await managerAttention.recordCommandReceipt(receipt, authority);
        return receipt.status === "committed";
      };
      const content = decision.kind === "conversation" ? decision.reply : decision.intent;
      const directFollowup = decision.kind === "conversation" && decision.consultantResponses?.length === 1 && !decision.memoryWrites?.length;
      /** Materialize the human decision in chat when it is not already represented by an addressed reply. */
      const postIntent = () => postChannelMessageWithRetry(collaboration, {
        channelId: projectRoomChannelId(TENANT_ID, project.id), content, humanDecisionRef: commandId,
        ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
        idempotencyKey: `${commandId}:intent`, missingChannelCode: "PROJECT_ROOM_MISSING",
      }, { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
        correlationId: authority.correlationId, classification: ["internal"] });
      // The addressed response below is the human's message for a direct reply.
      // The journal already retains intent across crashes; a second chat post is unnecessary.
      const sourceMessageId = directFollowup ? commandId : await postIntent();
      const humanDirection = { actorId: SUBJECT_ID, sourceMessageId: commandId, commandKind: "task" as const, completion: "onValidatedSubmission" as const };
      // Plans name subagent profiles; materialization spawns each Task's subagent (ADR-273).
      const eligibleAgentIds = new Set([project.team.manager?.id, ...project.team.consultants.map(({ id }) => id)].filter((id): id is string => id !== undefined));
      let succeeded = true;
      if (decision.kind === "operatorRetry" || decision.kind === "taskRetry") {
        const action = operatorAction!;
        const priorActionReceipt = priorReceipts.find(receipt => receipt.sourceId === commandId && receipt.clientRef === decision.clientRef);
        const prior = await events.readIdempotencyReceipt({ tenantId: TENANT_ID, aggregateType: "workItem", aggregateId: decision.workItemId,
          idempotencyKey: `manager-jira:${commandId}:${decision.clientRef}`,
          idempotencyFingerprint: createHash("sha256").update(JSON.stringify(action)).digest("hex") });
        if (priorActionReceipt !== undefined) succeeded = priorActionReceipt.status === "committed";
        if (priorActionReceipt === undefined && prior.status !== "deduplicated") {
          try {
            if (prior.status === "idempotencyConflict") throw new Error("MANAGER_JIRA_ACTION_IDEMPOTENCY_CONFLICT");
            const current = await interruptedWorkItems.read(decision.workItemId, authority);
            if (decision.kind === "operatorRetry") {
              humanOperatorRetryAction(current, decision);
              await prepareTaskRetry(project, current!, { commandId, clientRef: decision.clientRef });
            } else {
              const assertFailedAttempt = async () => {
                const latest = await interruptedWorkItems.read(decision.workItemId, authority);
                const observation = latest === undefined ? undefined : await managedTaskActivations.observation(TENANT_ID, project.id, latest.id, latest.assignmentGeneration);
                humanTaskRetryAction(latest, decision, observation);
                if (agentAttemptControls?.observeActiveAttempts(project.id).some(control => control.workItemId === decision.workItemId) ||
                    subagentTurnSlots.observe(project.id).queued.includes(decision.workItemId)) throw new Error("TASK_RETRY_NOT_CURRENT");
              };
              await assertFailedAttempt();
              await prepareTaskRetry(project, current!);
              await assertFailedAttempt();
            }
          } catch (error) {
            succeeded = await record(decision.clientRef, "handover", decision.workItemId, decision.expectedVersion, async () => { throw error; });
          }
        }
        if (succeeded) {
          const receipts = await applyManagerJiraActions(project, commandId, [action], "human", undefined,
            { keepCompletionPolicy: true, responsibilityAssignmentId: `responsibility:operator:${commandId}:${decision.clientRef}` });
          succeeded = receipts.every(({ status }) => status === "committed");
          // A crash may have persisted the handover receipt before queueing its
          // activation. Only the same still-current committed generation is eligible.
          if (priorActionReceipt?.status === "committed" && action.action === "handover" && managerJiraCommands && project.team.manager) {
            const current = await interruptedWorkItems.read(decision.workItemId, authority);
            if (current && current.version === priorActionReceipt.currentVersion) {
              const activation = await managerJiraCommands.activationForHandover({ authority, tenantId: TENANT_ID, projectId: project.id,
                sourceMessageId: commandId, managerId: project.team.manager.id, state: current, targetAgentId: action.agentId,
                taskAction: action.taskAction, kind: action.kind, acceptanceCriteria: action.acceptanceCriteria,
                evidenceRequirements: action.evidenceRequirements, stopCondition: action.stopCondition });
              if (activation !== undefined) queueManagerActivation({ project, sourceMessageId: commandId, activation });
            }
          }
        }
      } else if (decision.kind === "outputActions") {
        for (const action of decision.actions) {
          succeeded = await record(action.clientRef, "outputPromote", action.workItemId, action.expectedOutputVersion, async () => {
            if (projectOutputs === undefined) throw new Error("PROJECT_OUTPUT_STORE_UNAVAILABLE");
            return (await projectOutputs.promote({ tenantId: TENANT_ID, projectId: project.id, actor: authority.actor,
              correlationId: commandId, idempotencyKey: `${commandId}:${action.clientRef}`, command: action,
              assertCurrent: () => requireCurrentOutputAuthority(project) })).version;
          });
          if (!succeeded) break;
        }
      } else if (decision.kind === "jiraActions") {
        const receipts = await applyManagerJiraActions(project, commandId, decision.actions, "human");
        succeeded = receipts.every(({ status }) => status === "committed");
      } else if (decision.kind === "projectWork") {
        succeeded = await record("projectWork", "createTask", commandId, 0, async () => {
          if (managerJiraCommands === undefined || project.team.manager === undefined) throw new Error("HUMAN_COMMAND_EXECUTOR_UNAVAILABLE");
          if (decision.features.some(({ agentId }) => !isTeamAgent(project.team, agentId))) throw new Error("HUMAN_COMMAND_AGENT_NOT_ROSTERED");
          // ADR-273: each selected profile spawns this command's subagent.
          const spawned = { ...decision, features: decision.features.map(feature => isSubagentId(feature.agentId) ? feature
            : { ...feature, agentId: spawnSubagentId(feature.agentId, "human", commandId, feature.clientRef) }) };
          const work = await managerJiraCommands.persistPlan({ tenantId: TENANT_ID, projectId: project.id, sourceMessageId: commandId,
            managerId: project.team.manager.id, humanDirection, decision: spawned, authority, attachments: new Map() });
          for (const activation of work.activations) queueManagerActivation({ project, sourceMessageId: commandId, activation });
          const taskId = work.taskIds?.[0];
          const task = taskId === undefined ? undefined : await interruptedWorkItems.read(taskId, authority);
          return task === undefined ? undefined : { currentVersion: task.version, targetId: task.id };
        });
      } else if (decision.kind === "requirementActions") {
        const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), { tenantId: TENANT_ID,
          projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: commandId, classification: ["internal"] });
        for (const action of decision.actions) {
          succeeded = await record(action.clientRef, action.action === "create" ? "requirementCreate" : action.action === "revise" ? "requirementRevise" : action.action === "propose" ? "requirementPropose" : "requirementWithdraw",
            action.action === "create" ? `requirement-pending:${action.clientRef}` : action.requirementSetId, action.action === "create" ? 0 : action.expectedVersion, async () => {
              const values = await managerRequirementCommands.apply({ projectId: project.id, sourceMessageId,
                contextReceiptId: commandId, actions: [action], committedMessageIds: new Set((channel?.messages ?? []).map(({ messageId }) => messageId)),
                authority: { ...managerRequirementAuthority(project, commandId), actor: authority.actor } });
              return values[0] === undefined ? undefined : { currentVersion: values[0].currentVersion, targetId: values[0].requirementSetId };
            });
          if (!succeeded) break;
        }
        if (succeeded) await reconcileRequirementApprovals(project, false);
      } else if (decision.kind === "planActions") {
        for (const action of decision.actions) {
          succeeded = await record(action.clientRef, action.action === "materialize" ? "planMaterialize" : action.action === "propose" ? "planPropose" : "planRevise",
            action.action === "propose" ? `plan-pending:${action.clientRef}` : action.planId, action.action === "propose" ? 0 : action.expectedVersion, async () => {
              if (action.action === "materialize") {
                if (managerAcceptedPlanCommands === undefined || project.team.manager === undefined) throw new Error("HUMAN_COMMAND_EXECUTOR_UNAVAILABLE");
                const values = await managerAcceptedPlanCommands.apply({ projectId: project.id, sourceMessageId: commandId,
                  managerId: project.team.manager.id, humanDirection, reply: decision.reply, actions: [action], eligibleAgentIds, authority });
                for (const work of values) for (const activation of work.activations) queueManagerActivation({ project, sourceMessageId: commandId, activation });
                return action.expectedVersion;
              }
              const values = await managerPlanCommands.apply({ projectId: project.id, sourceMessageId,
                contextReceiptId: commandId, actions: [action], eligibleAgentIds, authority: { ...managerPlanAuthority(project, commandId), actor: authority.actor } });
              return values[0] === undefined ? undefined : { currentVersion: values[0].currentVersion, targetId: values[0].planId };
            });
          if (!succeeded) break;
        }
      } else if (decision.kind === "consultationActions") {
        const context = await managerProjectContext(project.id);
        for (const action of decision.actions) {
          succeeded = await record(action.clientRef, action.action === "startConsultation" ? "consultationStart" : "planningStudioStart", commandId, 0, async () => {
            const activations = await managerConsultationCommands.apply({ projectId: project.id, projectRevision: project.revision,
              sourceMessageId: commandId, contextReceiptId: commandId, actions: [action], consultants: project.team.consultants,
              requirementSets: context.requirementSets, createdAt: now(), authority: { ...managerConsultationAuthority(project, commandId), actor: authority.actor } });
            for (const activation of activations) queueConsultationActivation(project, activation);
            return 1;
          });
          if (!succeeded) break;
        }
      }
      if (succeeded) for (const write of decision.memoryWrites ?? []) {
        succeeded = await record(`memory:${write.key}`, "memoryWrite", write.key, write.expectedHeadVersion ?? 0, async () => {
          await collaboration.writeHumanMemory({ recordId: `memory:${createHash("sha256").update(`${project.id}\0${write.key}`).digest("hex").slice(0, 48)}`,
            agentKey: write.key, provenance: { sourceKind: "derived", sourceRef: sourceMessageId, attemptId: commandId,
              contextManifestId: commandId, derivedFrom: [sourceMessageId] }, content: write.content,
            ...(write.expectedHeadVersion === undefined ? {} : { expectedHeadVersion: write.expectedHeadVersion }), idempotencyKey: `${commandId}:memory:${write.key}`,
          }, { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: commandId, classification: ["internal"] });
          return undefined;
        });
        if (!succeeded) break;
      }
      if (succeeded && decision.kind !== "operatorRetry" && decision.kind !== "taskRetry") for (const response of decision.consultantResponses ?? []) {
        succeeded = await record(response.clientRef, "consultantResponse", response.workItemId, response.expectedVersion, async () => {
          await validateManagerConsultantResponse({ project, sourceMessageId: commandId, response, decisionAuthority: "human" });
          const messageId = await postChannelMessageWithRetry(collaboration, { channelId: projectRoomChannelId(TENANT_ID, project.id),
            content: decision.reply, humanDecisionRef: commandId, managerConsultantResponses: [response],
            ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
            idempotencyKey: `${commandId}:response:${response.clientRef}`, missingChannelCode: "PROJECT_ROOM_MISSING" },
          { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: commandId, classification: ["internal"] });
          queueManagerConsultantResponse({ project, sourceMessageId: commandId, responseMessageId: messageId, content: decision.reply, response, decisionAuthority: "human" });
          return response.expectedVersion;
        });
        if (!succeeded) break;
      }
      await record("decision", "humanDecision", commandId, input.projectRevision, async () => {
        if (!succeeded) throw new Error("HUMAN_PROJECT_COMMAND_ACTION_REJECTED");
        return project.revision;
      });
      if (directFollowup && !succeeded) await postIntent();
      const completedResult = await result();
      await managerHierarchyJournal.complete(commandId, authority, JSON.parse(JSON.stringify(completedResult)) as JsonObject);
      return completedResult;
    })();
    humanProjectCommandRuns.set(commandId, run);
    void run.finally(() => { if (humanProjectCommandRuns.get(commandId) === run) humanProjectCommandRuns.delete(commandId); }).catch(() => undefined);
    return run;
  };
  // Read the old command only to fence a merge Task that already exists. New clicks never author work.
  const legacyMergeCommandId = (projectId: string, candidateId: string) =>
    "human-command:" + uuidv5(projectId + "\0git-merge:" + candidateId, uuidv5.URL);
  // ADR-300: Orchestra merges finished results itself; no human click or agent Task starts a merge.
  const candidateMerges = new CandidateMergeService({
    tenantId: TENANT_ID, actor: { kind: "service", id: "orchestra-sidecar" }, events, now,
    createId: () => randomUUID(), digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    context: async (projectId, candidateId) => {
      const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
      if (project === undefined) throw Object.assign(new Error("PROJECT_NOT_FOUND"), { statusCode: 404 });
      if (projectWorkspaces === undefined || options.projectGit?.observeCandidateMerge === undefined ||
        options.projectGit.mergeCandidate === undefined) {
        throw Object.assign(new Error("PROJECT_GIT_MERGE_UNAVAILABLE"), { statusCode: 503, orchestraReasonCode: "PROJECT_GIT_MERGE_UNAVAILABLE" });
      }
      const candidate = await projectWorkspaces.readableCandidate(projectId, candidateId, TENANT_ID);
      const commandId = legacyMergeCommandId(projectId, candidateId);
      const authority = humanJiraAuthority(project, commandId);
      const source = await interruptedWorkItems.read(candidate.workItemId, authority);
      if (!source?.submissions.some(submission => submission.submittedBy.id === candidate.agentId &&
        submission.submittedBy.agentAttemptId === candidate.attemptId && submission.artifactRefs.includes("artifact:git-candidate:" + candidateId))) {
        throw Object.assign(new Error("PROJECT_GIT_CANDIDATE_NOT_SUBMITTED"), { statusCode: 409, orchestraReasonCode: "PROJECT_GIT_CANDIDATE_NOT_SUBMITTED" });
      }
      const observation = await options.projectGit.observeCandidateMerge(projectId, candidateId);
      const old = await managerHierarchyJournal.load(TENANT_ID, commandId);
      const receipts = old?.result?.["receipts"] as unknown as readonly ManagerCommandReceipt[] | undefined;
      const taskId = receipts?.find(receipt => receipt.clientRef === "projectWork" && receipt.status === "committed")?.workItemId;
      const task = taskId === undefined ? undefined : await interruptedWorkItems.read(taskId, authority);
      const legacyMergeActive = old !== undefined && (old.status !== "completed" ||
        task !== undefined && !["CLOSED", "RESOLVED", "CANCELLED"].includes(task.lifecycle));
      return { projectRevision: project.revision, candidate, ...observation, legacyMergeActive,
        ...(legacyMergeActive && taskId ? { legacyTaskId: taskId } : {}) };
    },
    merge: async (operation, validate) => options.projectGit!.mergeCandidate!(operation, validate),
  });
  // ADR-344: the Agent's acceptances kept while a result's checks run, by project and Task. ADR-373: a restart reads them
  // back from the durable command journal when the project starts.
  const pendingCheckAccepts = new Map<string, KeptCheckAcceptance>();
  // ADR-344: the human's checks run on each submitted result with changes and may hold its merge.
  const projectChecks = new ProjectCheckService({
    tenantId: TENANT_ID, events, now, createId: () => randomUUID(),
    digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    ...(options.projectChecks === undefined ? {} : { runner: options.projectChecks }),
    candidate: async (projectId, candidateId) => {
      if (projectWorkspaces === undefined) return undefined;
      const candidate = await projectWorkspaces.readableCandidate(projectId, candidateId, TENANT_ID);
      return { repositoryId: candidate.repositoryId, repositoryGeneration: candidate.repositoryGeneration,
        commitSha: candidate.commitSha, workItemId: candidate.workItemId };
    },
    settled: (projectId, workItemId) => { void settleAfterChecks(projectId, workItemId); },
  });
  // ADR-353: move a whole project between machines. Stores keyed by the hash of the project ID travel by relative path.
  const projectHash = (projectId: string) => createHash("sha256").update(projectId).digest("hex");
  const projectArchives = new ProjectArchiveService({
    tenantId: TENANT_ID, subjectId: SUBJECT_ID, events, usage: usageTelemetry,
    files: new LocalProjectArchiveFiles([
      { name: "inputs", directory: projectId => join(options.dataRoot, "project-inputs", projectHash(projectId)) },
      { name: "images", directory: projectId => join(options.dataRoot, "generated-chat-images", projectHash(projectId)) },
      { name: "reports", directory: projectId => join(options.dataRoot, "project-reports", projectHash(projectId)) },
      { name: "evidence", directory: projectId => join(options.dataRoot, "project-evidence", projectHash(projectId)) },
      // Output revisions are content-addressed; the selected revision travels in the project's events.
      { name: "output", directory: async projectId => join(await ensureProjectOutput(projectId), "revisions") },
      // Discovery expands short Task references through these indexes. Only verified revisions authorize reads.
      { name: "output-manifests", directory: async projectId => join(await ensureProjectOutput(projectId), "manifests") },
    ]),
    ...(options.projectGit === undefined ? {} : { git: options.projectGit }), signing: contextTrust, registry: projectRegistry, checks: projectChecks, github: projectGitHub,
    readiness: async (projectId) => {
      const blockers: ProjectArchiveBlocker[] = [];
      const attempts = agentAttemptControls?.observeActiveAttempts(projectId) ?? [];
      const working = attempts.filter(control => control.workItemId !== undefined).length;
      if (working > 0 || taskActivationOwner.busy(projectId) || consultantResponseOwner.busy(projectId) || humanCommandOwner.busy(projectId)) {
        blockers.push({ code: "PROJECT_ARCHIVE_WORK_RUNNING", ...(working > 0 ? { count: working } : {}) });
      }
      if (attempts.some(control => control.workItemId === undefined) || managerTurnOwner.busy(projectId)) {
        blockers.push({ code: "PROJECT_ARCHIVE_AGENT_TURN_RUNNING" });
      }
      const queued = (await managerHierarchyJournal.pending({ tenantId: TENANT_ID, projectId })).length;
      if (queued > 0) blockers.push({ code: "PROJECT_ARCHIVE_AGENT_COMMANDS_QUEUED", count: queued });
      const open = projectJiraSources((await readSnapshotEvents({ projectId, activityLimit: 1 })).events)
        .filter(item => !["CLOSED", "CANCELLED"].includes(item.state.lifecycle)).length;
      if (open > 0) blockers.push({ code: "PROJECT_ARCHIVE_TASKS_OPEN", count: open });
      const git = options.projectGit;
      if (git?.nativeRepository !== undefined && git.inspectWorkspace !== undefined && await git.readProject(projectId) !== undefined) {
        const folder = await git.nativeRepository(projectId).then(({ root }) => git.inspectWorkspace!(root, true, true)).catch(() => undefined);
        if (folder?.git === "dirty") blockers.push({ code: "PROJECT_ARCHIVE_UNCOMMITTED_CHANGES" });
        else if (folder?.git !== "clean") blockers.push({ code: "PROJECT_ARCHIVE_FOLDER_UNAVAILABLE" });
      }
      return blockers;
    },
    runnable: agent => providerAccounts.modelSelectionAllowed(agent.runtimeKind!, agent.configuredModel, { tenantId: TENANT_ID, subjectId: SUBJECT_ID }),
    root: join(options.dataRoot, "project-archives"), clock: { now }, ids: { nextId: () => randomUUID() },
  });
  const projectArchiveSelections = new LocalProjectArchiveSelections({ now, createId: () => randomUUID(),
    protectedRoots: [options.dataRoot, process.env["LOCALAPPDATA"], process.env["APPDATA"], process.env["SYSTEMROOT"]]
      .filter((root): root is string => root !== undefined) });
  // ADR-224: start-up touches only Orchestra-owned folders: an unfinished import's leftovers and stale staging.
  await projectArchives.recover(registryAuthority()).catch(async () => {
    await recordDiagnostic(options.diagnostics, { severity: "warning", code: "PROJECT_ARCHIVE_RECOVERY_FAILED", subsystem: "sidecar", stage: "projectArchive" });
  });
  // ADR-300: every path that closes a submitted result merges its changes first.
  const taskResultMerges = new TaskResultMergeService({
    candidate: async (projectId, candidateId) => projectWorkspaces === undefined || options.projectGit?.observeCandidateMerge === undefined ||
      options.projectGit.mergeCandidate === undefined ? undefined : projectWorkspaces.readableCandidate(projectId, candidateId, TENANT_ID),
    merges: candidateMerges,
    checks: projectChecks,
    ...(options.projectGit?.combinedCandidateTip === undefined || options.projectGit.prospectiveChanges === undefined || !managerJiraCommands ? {} : {
      combinedTip: options.projectGit.combinedCandidateTip.bind(options.projectGit),
      prospectiveChanges: options.projectGit.prospectiveChanges.bind(options.projectGit),
      featureWork: async (projectId: string) => {
        const [states, groups] = await Promise.all([projectWorkStates(projectId),
          managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId })]);
        const automatic = new Set(groups.flatMap(group => group.workItemIds.filter(id => !group.manualWorkItemIds.includes(id))));
        return { states, automatic };
      },
    }),
    ...(options.projectGit?.previewCandidateMerge === undefined ? {}
      : { preview: options.projectGit.previewCandidateMerge.bind(options.projectGit) }),
  });

  /** A successful close is bookkeeping, including an older pending notice restored at startup. */
  const settleCompletedManagerReceipt = async (projectId: string, receipt: ManagerCommandReceipt): Promise<boolean> => {
    if (receipt.decisionAuthority === "human" || receipt.status !== "committed" || receipt.action !== "close") return false;
    const attention = await managerAttention.read({ tenantId: TENANT_ID, projectId, sourceId: receipt.receiptId });
    if (attention !== undefined && attention.sourceKind !== "commandReceipt") return false;
    if (attention?.status === "pending") {
      await managerAttention.consume(receipt.receiptId, managerAttentionAuthority(projectId, receipt.receiptId));
      await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_COMPLETED_RECEIPT_ATTENTION_SUPPRESSED",
        subsystem: "collaboration", stage: "managerDecision", projectId, operationId: receipt.receiptId });
    }
    return true;
  };

  const mergeConflictFollowUp = "merge-conflict-follow-up";
  const isMergeConflictReceipt = (receipt: ManagerCommandReceipt): boolean =>
    receipt.action === "close" && receipt.status === "rejected" && receipt.reasonCode === "TASK_RESULT_MERGE_BLOCKED" &&
    receipt.reason.startsWith(`Task ${JSON.stringify(receipt.workItemId)} stays submitted: its changes did not merge (PROJECT_GIT_MERGE_CONFLICT).`);
  const isCurrentMergeConflict = async (project: RegisteredProject, receipt: ManagerCommandReceipt): Promise<boolean> => {
    const task = await interruptedWorkItems.read(receipt.workItemId, managerJiraAuthority(project, receipt.receiptId));
    return task?.lifecycle === "VERIFYING" && task.version === receipt.expectedVersion;
  };

  /** Create or reconcile attention only when a nonhuman command receipt still needs a Manager decision. */
  const queueCommittedManagerReceipt = async (
    projectId: string,
    receipt: ManagerCommandReceipt,
    stage: "managerDecision" | "reconciliation",
    observedJira?: ProjectJiraProjection,
  ): Promise<void> => {
    if (receipt.decisionAuthority === "human") return;
    if (await settleCompletedManagerReceipt(projectId, receipt)) return;

    const mergeConflict = isMergeConflictReceipt(receipt);
    if (mergeConflict) {
      if (observedJira !== undefined) {
        if (!observedJira.items.some(item => item.id === receipt.workItemId &&
          item.state === "VERIFYING" && item.version === receipt.expectedVersion)) return;
      } else {
        const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
        if (project?.team.manager === undefined || !await isCurrentMergeConflict(project, receipt)) return;
      }
    } else {
      const page = observedJira === undefined ? await readSnapshotEvents({ projectId, activityLimit: 1 }) : undefined;
      const jira = observedJira ?? projectJira(projectJiraSources(page!.events), {
        asOfPosition: page!.nextAfter ?? "0", asOf: now(), truncated: false,
      });
      if (!managerCommandReceiptNeedsDecision(receipt, jira)) return;
    }
    const attentionInput = {
      sourceId: receipt.receiptId,
      sourceKind: "commandReceipt" as const,
    };
    let attention = stage === "reconciliation"
      ? (await managerAttention.reconcilePending(
          attentionInput,
          managerAttentionAuthority(projectId, receipt.receiptId),
        )).state
      : await managerAttention.recordPending(
          attentionInput,
          managerAttentionAuthority(projectId, receipt.receiptId),
        );
    if (mergeConflict && attention.status === "consumed" && receipt.clientRef !== mergeConflictFollowUp) {
      const failures = await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId });
      if (failures.some(failure => failure.sourceMessageId === receipt.receiptId)) return;
      // A reply alone does not repair the submission. Give this exact version
      // one fresh wake-up, with a distinct receipt so old replies cannot consume it.
      const { receiptId, projectId: _project, committedAt: _committedAt, ...details } = receipt;
      receipt = await managerAttention.recordCommandReceipt({
        ...details, sourceId: receiptId, clientRef: mergeConflictFollowUp,
      }, managerAttentionAuthority(projectId, receiptId));
      attention = (await managerAttention.reconcilePending({
        sourceId: receipt.receiptId, sourceKind: "commandReceipt",
      }, managerAttentionAuthority(projectId, receipt.receiptId))).state;
    }
    if (attention.status !== "pending") return;
    await recordDiagnostic(options.diagnostics, {
      severity: "info",
      code: stage === "reconciliation"
        ? "MANAGER_JIRA_SETTLEMENT_ATTENTION_RECONCILED"
        : "MANAGER_JIRA_SETTLEMENT_ATTENTION_RECORDED",
      subsystem: "collaboration",
      stage,
      projectId,
      operationId: `${receipt.action}:${receipt.workItemId}`,
      correlationId: `correlation:manager-attention:${receipt.receiptId}`,
    });
    if (stage === "managerDecision") {
      queueManagerDrivenTurn?.({
        projectId,
        sourceMessageId: receipt.receiptId,
        content: mergeConflict ? receipt.reason : "",
        trigger: "commandReceipt",
        ...(mergeConflict ? { mergeConflict: true } : {}),
      });
    }
  };

  /** Reuse the current submission's conflict notice across automatic settlement and explicit acceptance. */
  const queueTaskMergeConflict = async (projectId: string, state: WorkItemState,
    merge: Extract<TaskResultMergeOutcome, { status: "blocked" }>): Promise<void> => {
    const sourceId = `managed-lifecycle:${state.id}:${state.version}`;
    const prior = (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId }))
      .find(receipt => isMergeConflictReceipt(receipt) && receipt.workItemId === state.id &&
        receipt.expectedVersion === state.version && receipt.clientRef !== mergeConflictFollowUp && receipt.decisionAuthority !== "human");
    const receipt = prior ?? await managerAttention.recordCommandReceipt({
      sourceId, clientRef: "merge-conflict", action: "close", workItemId: state.id,
      expectedVersion: state.version, currentVersion: state.version, currentLifecycle: "VERIFYING",
      status: "rejected", reasonCode: "TASK_RESULT_MERGE_BLOCKED", reason: managerMergeRepairGuidance(merge, state.id),
    }, managerAttentionAuthority(projectId, sourceId));
    await queueCommittedManagerReceipt(projectId, receipt, "managerDecision");
  };

  const managedSettlementRuns = new Map<string, Promise<ReadonlySet<string>>>();
  /** Serialize routine lifecycle reconciliation per project, recheck active revision and retain rejected lifecycle commands as durable attention. */
  const settleManagedTasks = (project: RegisteredProject, submittedWorkItemId?: string): Promise<ReadonlySet<string>> => {
    const run = (managedSettlementRuns.get(project.id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      if (managerJiraCommands === undefined || project.team.manager === undefined) return new Set<string>();
      const lifecycle = new ManagedTaskLifecycleService({
        workItems: interruptedWorkItems, jira: managerJiraCommands,
        refreshRanks: ranks => subagentTurnSlots.refreshStartRanks(project.id, ranks),
        validate: async () => {
          const current = (await loadRegistry()).projects.find(item => item.id === project.id);
          if (closing || current?.revision !== project.revision || activatedProjects.get(project.id) !== project.revision) throw new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
        },
        authority: sourceId => managerJiraAuthority(project, sourceId),
        activate: (sourceId, activation) => queueManagerActivation({ project, sourceMessageId: sourceId, activation }),
        activationState: async state => {
          const execution = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
          if (providerWaits.decision(project, state)) return "other";
          if (execution?.status === "failed") {
            // Only the user resumes a Task stopped for sign-in or a usage decision.
            if (executionHoldKind((execution["failure"] as ExecutionFailure | undefined)?.cause) ||
                providerWaits.resetAt(project, state)) return "other";
            // The process may have stopped after saving the failure but before attention.
            const receipt = await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id,
              sourceId: `reconciliation:${state.id}:${state.version}` });
            return receipt === undefined ? "notStarted" : "other";
          }
          if (execution) return execution.status === "retry" || execution.status === "pending" && execution.executionStarted === false ? "notStarted" : "other";
          return await workExecutor?.taskActivationState?.({ projectId: project.id,
            workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) === "notStarted" ? "notStarted" : "other";
        },
        ready: agentId => isTeamAgent(project.team, agentId),
        // ADR-291/356: while subagents do the work, a submitted shared-checkout result lets dependents start before review.
        dependencyReady: (dependency, dependent) => dependencySatisfied(project.team, dependency, dependent),
        batchReview: () => subagentsDoTheWork(project.team),
        waitsForReview: (state, read) => waitsForReview(project.team, state, read),
        // ADR-300: a settled result merges into the project branch before its Task closes.
        mergeResult: state => taskResultMerges.merge(state, { retryBlocked: false }),
        projectWork: async () => projectJiraSources((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events).map(item => item.state),
        failed: async (state, error) => {
          if (closing || activatedProjects.get(project.id) !== project.revision) return;
          // ADR-300: a result whose changes did not merge stays submitted; the Agent decides what next.
          const merge = error instanceof TaskResultMergeBlockedError ? error.outcome : undefined;
          if (merge?.reasonCode === "PROJECT_GIT_MERGE_CONFLICT") {
            await queueTaskMergeConflict(project.id, state, merge);
            return;
          }
          const sourceId = `managed-lifecycle:${state.id}:${state.version}`;
          const prior = (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
            .find(receipt => receipt.sourceId === sourceId && receipt.clientRef === "lifecycle");
          if (prior !== undefined) return;
          const current = await interruptedWorkItems.read(state.id, managerJiraAuthority(project, sourceId));
          // ADR-373: a Task whose dependency ended without completing can never start on its own.
          const endedDependencies = error instanceof TaskDependencyEndedError ? error.dependencyIds : undefined;
          const receipt = await managerAttention.recordCommandReceipt({ sourceId, clientRef: "lifecycle", action: state.lifecycle === "CLAIMED" ? "start" : "close",
            workItemId: state.id, expectedVersion: state.version, currentVersion: current?.version ?? state.version, currentLifecycle: current?.lifecycle ?? state.lifecycle,
            status: "rejected", reasonCode: merge !== undefined ? "TASK_RESULT_MERGE_BLOCKED" : endedDependencies !== undefined ? "TASK_DEPENDENCY_ENDED"
              : error instanceof TaskDependencyGitError ? error.reasonCode : "MANAGED_TASK_LIFECYCLE_FAILED",
            // ADR-431: retain exact conflict facts in the durable Agent receipt, never operational logs.
            reason: merge !== undefined ? managerMergeRepairGuidance(merge, state.id)
              : endedDependencies !== undefined ? taskDependencyEndedNotice(endedDependencies)
              : error instanceof Error ? error.message : "The routine lifecycle command failed." }, managerAttentionAuthority(project.id, sourceId));
          await managerAttention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, managerAttentionAuthority(project.id, sourceId));
          queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: receipt.receiptId, trigger: "commandReceipt", content: receipt.reason });
        },
        // ADR-283: a dependent Task starts from the completed work it depends on.
        dependencyGit: async (state, dependencies) => {
          const git = state.executionContract?.git;
          const repository = git === undefined ? undefined : await projectWorkspaces?.summary(project.id, TENANT_ID);
          if (git === undefined || repository === undefined || repository.headUnavailableReason !== undefined) return undefined;
          const candidateIds = [...new Set(dependencies.map(dependencyCandidateId).filter((id): id is string => id !== undefined))];
          return dependencyStartGit({ git, repository, dependencies,
            candidates: candidateIds.length ? await projectWorkspaces!.candidates(project.id, TENANT_ID, { candidateIds }) : [] });
        },
        // ADR-279: one join turn when the last Task of an Agent-authored request ends.
        requestSettled: async (group, tasks) => {
          const sourceId = `request-settled:${createHash("sha256").update(`${project.id}\0${group.sourceMessageId}`).digest("hex").slice(0, 32)}`;
          try {
          const request = projectJiraSources((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events)
            .find(source => source.state.id === tasks[0]?.id)?.request;
          const completed = tasks.filter(state => state.lifecycle === "CLOSED" &&
            ["COMPLETED", "FIXED", "VERIFIED"].includes(state.resolutions.at(-1)?.code ?? ""));
          const cancelled = tasks.filter(state => state.lifecycle === "CANCELLED");
          await managerAttention.recordPending({ sourceId, sourceKind: "requestSettled", requestSettlement: {
            sourceMessageId: group.sourceMessageId,
            ...(request === undefined ? {} : { requestId: request.requestId, title: request.title.slice(0, 160) }),
            completedWorkItemIds: completed.map(({ id }) => id),
            cancelledWorkItemIds: cancelled.map(({ id }) => id),
            otherWorkItemIds: tasks.filter(state => !completed.includes(state) && !cancelled.includes(state)).map(({ id }) => id),
            // ADR-385: a fix's end reports its outcome; it gets no review of its own.
            ...(request?.fixOf === undefined ? {} : { fixOf: request.fixOf }),
          } }, managerAttentionAuthority(project.id, sourceId));
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_REQUEST_JOIN_RECORDED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId,
            correlationId: `correlation:manager-attention:${sourceId}`, counters: { tasks: tasks.length } });
          queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: sourceId, content: "", trigger: "requestSettled" });
          } catch (error) {
            await recordDiagnostic(options.diagnostics, { severity: "error", code: "MANAGER_REQUEST_JOIN_FAILED",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId,
              correlationId: `correlation:manager-attention:${sourceId}`, reasonCode: safeReasonCode(error) });
            throw error;
          }
        },
        // ADR-326: a Task that finishes while its request still works wakes the Agent once to keep free subagents busy.
        taskSettled: async (group, finished, working) => {
          const finishedKey = finished.map(({ id, version }) => `${id}@${version}`).sort().join("\0");
          const sourceId = `task-settled:${createHash("sha256").update(`${project.id}\0${group.sourceMessageId}\0${finishedKey}`).digest("hex").slice(0, 32)}`;
          // ADR-398: queued Tasks take every slot these Tasks free, so no subagent is free for new work; the request's join still comes.
          if (subagentTurnSlots.fullWithout(project.id, new Set(finished.map(({ id }) => id)))) {
            await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_TASK_SETTLED_SKIPPED",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId,
              correlationId: `correlation:manager-attention:${sourceId}`, counters: { finished: finished.length, working: working.length,
                queued: subagentTurnSlots.observe(project.id).queued.length } });
            return;
          }
          try {
          const request = projectJiraSources((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events)
            .find(source => source.state.id === finished[0]?.id)?.request;
          await managerAttention.recordPending({ sourceId, sourceKind: "taskSettled", taskSettlement: {
            sourceMessageId: group.sourceMessageId,
            ...(request === undefined ? {} : { requestId: request.requestId, title: request.title.slice(0, 160) }),
            finishedWorkItemIds: finished.map(({ id }) => id),
          } }, managerAttentionAuthority(project.id, sourceId));
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_TASK_SETTLED_RECORDED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId,
            correlationId: `correlation:manager-attention:${sourceId}`, counters: { finished: finished.length, working: working.length } });
          queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: sourceId, content: "", trigger: "taskSettled" });
          } catch (error) {
            await recordDiagnostic(options.diagnostics, { severity: "error", code: "MANAGER_TASK_SETTLED_FAILED",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId,
              correlationId: `correlation:manager-attention:${sourceId}`, reasonCode: safeReasonCode(error) });
            throw error;
          }
        },
      });
      const settled = await lifecycle.reconcile(TENANT_ID, project.id, project.team.manager.id, submittedWorkItemId);
      if (submittedWorkItemId || settled.size) scheduleOneShotCheck(project);
      if (artifactReviews) void settlementQueue.queue(project.id, async () => {
        await syncProjectAssets(project.id);
        // Never launch a game on startup or reopen one the user stopped. A live managed
        // Preview follows submissions without inheriting the publishing attempt's lifetime.
        if (submittedWorkItemId && deliveryPreview.observe(project.id).state === "ready") {
          await deliveryPreview.refreshVerified(project.id);
        }
      }, "artifact-outputs");
      return settled;
    });
    managedSettlementRuns.set(project.id, run);
    void run.finally(() => { if (managedSettlementRuns.get(project.id) === run) managedSettlementRuns.delete(project.id); }).catch(() => undefined);
    return run;
  };
  // The MCP controller uses the same work services and recovery state as ordinary Manager decisions.
  /** Preserve positive execution-entry evidence; absent admission records consult exact runtime custody before an explicit retry. */
  const prepareTaskRetryState = async (project: RegisteredProject, state: WorkItemState,
    operatorCommand?: { readonly commandId: string; readonly clientRef: string }, targetAgentId?: string): Promise<void> => {
    if (closing) throw new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
    if (!workExecutor?.prepareRetry) throw new Error("TASK_RETRY_RUNTIME_UNAVAILABLE");
    const execution = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
    if (operatorCommand !== undefined && (execution?.["executionStarted"] !== true || execution["status"] !== "failed" ||
        typeof execution["finishedAt"] !== "string")) throw new Error("TASK_OPERATOR_CONTINUATION_NOT_ADMITTED");
    const operatorRetry = operatorCommand === undefined ? undefined : {
      ...operatorCommand, projectRevision: project.revision, activationObservationDigest: operatorAuthorityDigest(execution),
      assertCurrent: async () => {
        const currentProject = await requireHumanCommandProject({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, projectId: project.id });
        const current = await interruptedWorkItems.read(state.id, humanJiraAuthority(currentProject, operatorCommand.commandId));
        const currentExecution = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
        if (closing || currentProject.revision !== project.revision || activatedProjects.get(project.id) !== project.revision ||
            operatorAuthorityDigest(current) !== operatorAuthorityDigest(state) || operatorAuthorityDigest(currentExecution) !== operatorAuthorityDigest(execution)) {
          throw new Error("TASK_OPERATOR_CONTINUATION_AUTHORITY_CHANGED");
        }
      },
    };
    // IN_PROGRESS precedes admission. Missing journals do not prove execution;
    // a retained packet can still prove entry, and unavailable custody stays uncertain.
    const runtimeState = execution === undefined ? await workExecutor.taskActivationState?.({ projectId: project.id,
      workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) : undefined;
    await workExecutor.prepareRetry({ projectId: project.id, workItem: state,
      ...(targetAgentId === undefined ? {} : { targetAgentId }),
      ...(operatorRetry === undefined ? {} : { operatorRetry }),
      executionStarted: execution === undefined ? runtimeState !== "notStarted" : execution.executionStarted !== false });
  };
  /** Runtime admission is separate from recording a human takeover during project preparation (ADR-319). */
  const prepareTaskRetry = async (project: RegisteredProject, state: WorkItemState,
    operatorCommand?: { readonly commandId: string; readonly clientRef: string }, targetAgentId?: string): Promise<void> => {
    if (closing || activatedProjects.get(project.id) !== project.revision) throw new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
    await prepareTaskRetryState(project, state, operatorCommand, targetAgentId);
  };
  /**
   * ADR-256: the human's Continue for a Task paused at its token budget. The grant
   * is recorded first; a Task whose turn is still running simply keeps going, and
   * an idle in-progress agent Task is retried with its same owner, contract and
   * completion policy under the human's authority.
   */
  const continueTaskTokenBudget = async (input: {
    readonly projectId: string; readonly workItemId: string; readonly tokens: unknown;
    readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string;
  }): Promise<import("../../transport/index.js").TaskTokenBudgetContinueResult> => {
    const project = (await loadRegistry()).projects.find(item => item.id === input.projectId);
    if (project === undefined) throw Object.assign(new Error("TASK_TOKEN_BUDGET_NOT_FOUND"), { statusCode: 404 });
    const sourceId = `human-token-budget:${createHash("sha256").update(`${input.projectId}:${input.workItemId}:${input.idempotencyKey}`).digest("hex").slice(0, 32)}`;
    const state = await interruptedWorkItems.read(input.workItemId, humanJiraAuthority(project, sourceId));
    if (state === undefined || state.projectId !== project.id) throw Object.assign(new Error("TASK_TOKEN_BUDGET_NOT_FOUND"), { statusCode: 404 });
    const scope = { tenantId: TENANT_ID, projectId: project.id, taskId: state.id };
    const budget = await taskTokenBudget.grant(scope, { subjectId: input.subjectId, correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey, tokens: input.tokens });
    // The grant is durable even if continuation later fails preflight. Restore
    // ordinary recovery controls without requiring a second grant.
    if (!budget.reached) providerWaits.clearTaskBudget(project, state);
    const running = agentAttemptControls?.observeActiveAttempts(project.id).some(control => control.workItemId === state.id) === true;
    if (running) return { resume: "running" };
    const contract = state.executionContract;
    const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
    const priorReceipt = (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
      .find(receipt => receipt.sourceId === sourceId && receipt.clientRef === "token-budget-continue");
    if (priorReceipt !== undefined) {
      return { resume: priorReceipt.status === "committed" ? "resumed" : "notResumable",
        ...(priorReceipt.currentVersion === undefined ? {} : { workItemVersion: priorReceipt.currentVersion }) };
    }
    if (!contract || !state.planTask || owner?.kind !== "agent" || state.kind === "feature" || state.kind === "epic" ||
        state.lifecycle !== "IN_PROGRESS" || state.reconciliationRequired || state.waitKind !== "NONE" || budget.reached) {
      return { resume: "notResumable" };
    }
    await prepareTaskRetry(project, state).catch(error => {
      if (error instanceof Error && isTaskRetryPreflightRejection(error.message)) {
        throw Object.assign(error, { statusCode: 409, orchestraReasonCode: error.message });
      }
      throw error;
    });
    const receipts = await applyManagerJiraActions(project, sourceId, [{ ...contract, clientRef: "token-budget-continue", action: "handover",
      workItemId: state.id, expectedVersion: state.version, agentId: owner.id, kind: state.kind, taskAction: contract.action,
      reason: "The human continued this Task beyond its token budget." } as unknown as ManagerJiraAction], "human", undefined,
    { keepCompletionPolicy: true, responsibilityAssignmentId: taskTokenBudgetContinueAssignmentId(state.id, owner.id, sourceId) });
    const committed = receipts.find(receipt => receipt.status === "committed");
    return { resume: committed === undefined ? "notResumable" : "resumed",
      ...(committed?.currentVersion === undefined ? {} : { workItemVersion: committed.currentVersion }) };
  };
  /** Read current records of a single kind without replaying project history. */
  const readManagerHeads = (projectId: string, aggregateType: ManagerSnapshotType) =>
    readSnapshotEvents.readHeads(TENANT_ID, projectId, aggregateType);
  const readManagerTaskSources = async (projectId: string, needsRequests: boolean) => {
    const [tasks, requests] = await Promise.all([
      readManagerHeads(projectId, "workItem"),
      needsRequests ? readManagerHeads(projectId, "manager_hierarchy_command") : [],
    ]);
    return projectJiraSources([...tasks, ...requests]);
  };
  const readManagerTaskList = async (projectId: string, needsRequests: boolean) =>
    projectJira(await readManagerTaskSources(projectId, needsRequests), { asOfPosition: "0", asOf: now() });
  const readManagerWorkList = async (projectId: string, needsRequests: boolean) =>
    projectJiraWorkList(await readManagerTaskSources(projectId, needsRequests));
  /** Resolve only the selected detail. File inventories and Git candidates have separate readers. */
  const readManagerContextSection = async (project: RegisteredProject, section: ManagerContextSection): Promise<unknown> => {
    const projectId = project.id;
    if (section === "repository") return (await managerRepository(projectId)) ?? null;
    if (section === "outputs") {
      const preview = managerPreview(projectId);
      const [files, outputs] = await Promise.all([
        workOutputFiles?.(projectId) ?? [],
        projectOutputs === undefined ? undefined : readManagerWorkList(projectId, false).then(jira =>
          projectOutputs.context(TENANT_ID, projectId, jira.items.map(({ id }) => id))),
      ]);
      return { files, outputs, preview };
    }
    switch (section) {
      case "requirements": return projectRequirementSets(await readManagerHeads(projectId, "requirementSet"));
      case "plans": return projectPlanVersions(await readManagerHeads(projectId, "planVersion"));
      case "consultations": return projectConsultations(await readManagerHeads(projectId, "consultation")).map(managerVisibleConsultation);
      case "updates": return projectManagerAttention(await readManagerHeads(projectId, "manager_attention")).consultantUpdates;
      case "rooms":
      case "failures": {
        const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
        const attention = projectManagerAttention(page.events);
        const sources = projectJiraSources(page.events);
        const jira = projectJira(sources, { asOfPosition: page.nextAfter ?? "0", asOf: now() });
        if (section === "rooms") {
          const { chatrooms, technicalCollaboration } = managerRoomContext(project, page.events, jira, attention.consultantUpdates);
          return { rooms: chatrooms, collaboration: technicalCollaboration };
        }
        return managerFailureSection({
          ...await managerFailureFacts(projectId, attention),
          workActivationFailures: managerActivationFailures(project.team, jira, sources, attention),
        });
      }
    }
  };
  const managerMcpController = managerJiraCommands === undefined ? undefined : new ManagerMcpController({
    providerResetAt: (project, state) => providerWaits.resetAt(project, state),
    usageLimit: (project, state) => providerWaits.decision(project, state),
    unchargedGenerations: state => providerWaits.unchargedGenerations(state),
    repeatedRequestTooLarge: state => providerWaits.repeatedRequestTooLarge(state),
    digest: preimage => createHash("sha256").update(preimage).digest("hex"),
    limits,
    readWarning: async event => {
      await options.diagnostics?.record({ subsystem: "runtime", ...event }).catch(() => undefined);
    },
    project: async projectId => {
      const project = (await loadRegistry()).projects.find(item => item.id === projectId);
      if (project === undefined) throw new Error("PROJECT_REGISTRY_PROJECT_MISSING");
      return project;
    },
    overviewContext: (projectId, sessionKind) => sessionKind === "human" ? managerHumanContext(projectId) : managerProjectContext(projectId, false, undefined, true),
    taskList: projectId => readManagerTaskList(projectId, true),
    workList: projectId => readManagerWorkList(projectId, true),
    contextSection: readManagerContextSection,
    authority: managerJiraAuthority,
    delegationContext: async (projectId, needsRequests) => {
      const [repository, sources] = await Promise.all([
        projectWorkspaces?.taskBase(projectId, TENANT_ID),
        readManagerTaskSources(projectId, needsRequests),
      ]);
      // Reuse the same authoritative snapshot for plan admission and ownership.
      return { jira: projectJiraWorkList(sources), ...(repository === undefined ? {} : { projectRepository: repository,
        ...(needsRequests && { checkoutSources: sources }) }) };
    },
    workItems: interruptedWorkItems, jira: managerJiraCommands,
    execution: async state => {
      const activation = await managedTaskActivations.observation(TENANT_ID, state.projectId, state.id, state.assignmentGeneration);
      const runtime = await workExecutor?.taskExecutionObservation?.({ projectId: state.projectId,
        workItemId: state.id, assignmentGeneration: state.assignmentGeneration });
      return activation === undefined && runtime === undefined ? undefined : {
        ...activation, ...(runtime === undefined ? {} : { runtime }),
      };
    },
    checkout: state => workExecutor?.taskCheckoutObservation?.({ projectId: state.projectId, workItem: state }) ?? Promise.resolve(undefined),
    prepareRetry: (project, state, targetAgentId) => prepareTaskRetry(project, state, undefined, targetAgentId),
    repairReceipt: async (project, operationId, action) => {
      if (action === "runtime") {
        const proof = await workExecutor?.readTaskRuntimeRepair?.({ projectId: project.id, operationId });
        return proof === undefined ? undefined : { status: "repaired", ...proof };
      }
      const proof = await options.projectGit?.readTaskDependencyRepair?.({ projectId: project.id, operationId });
      return proof === undefined ? undefined : { ...proof };
    },
    repairWork: async (project, state, action, operationId, validate) => {
      const assertCurrent = async (): Promise<void> => {
        await validate();
        if (closing || activatedProjects.get(project.id) !== project.revision) {
          throw managerToolFailure("MANAGED_LIFECYCLE_PROJECT_INACTIVE", 409);
        }
      };
      await assertCurrent();
      if (!workExecutor?.repairTaskRuntime || !workExecutor.withTaskRepair) throw managerToolFailure("MANAGER_TOOL_REPAIR_UNAVAILABLE", 409);
      const repairExecutor = workExecutor;
      try {
        return await repairExecutor.withTaskRepair!({ projectId: project.id, workItemId: state.id, validate: assertCurrent }, async () => {
          const git = state.executionContract?.git;
          if (action === "dependencies") {
            if (!git || !projectWorkspaces || !options.projectGit?.repairTaskDependencies || !options.projectGit.readRetainedAttempt) {
              throw managerToolFailure("MANAGER_TOOL_REPAIR_UNAVAILABLE", 409);
            }
            await projectWorkspaces.validateContract(project.id, git, TENANT_ID);
          }
          const runtime = await repairExecutor.repairTaskRuntime!({ projectId: project.id, workItem: state, operationId, validate: assertCurrent });
          await assertCurrent();
          if (action === "runtime") return { status: "repaired", attemptId: runtime.attemptId };
          const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
          if (owner?.kind !== "agent") throw managerToolFailure("MANAGER_TOOL_TASK_OWNER_UNAVAILABLE", 409);
          const attempt = await options.projectGit!.readRetainedAttempt!({ projectId: project.id,
            workItemId: state.id, agentId: owner.id, git: git! });
          if (!attempt || attempt.attemptId !== runtime.attemptId) throw managerToolFailure("TASK_RECOVERY_AUTHORITY_CHANGED", 409);
          // A sibling can write the same actual checkout; the shared-checkout label alone is not custody.
          const validateCheckout = async (): Promise<void> => {
            await assertCurrent();
            const writer = await options.projectGit!.readWorkspaceWriter?.(project.id, state.id);
            if (!writer || writer.attemptId !== attempt.attemptId || writer.fence !== attempt.fence || writer.workspace !== attempt.workspace) {
              throw managerToolFailure("TASK_RECOVERY_AUTHORITY_CHANGED", 409);
            }
            for (const active of agentAttemptControls?.observeActiveAttempts(project.id) ?? []) {
              if (active.workItemId === undefined) continue;
              const sibling = active.workItemId === state.id ? writer
                : await options.projectGit!.readWorkspaceWriter?.(project.id, active.workItemId);
              if (!sibling || sibling.workspace === attempt.workspace) throw managerToolFailure("TASK_REPAIR_WORKSPACE_STILL_RUNNING", 409);
            }
          };
          await validateCheckout();
          return { ...await options.projectGit!.repairTaskDependencies!({ projectId: project.id, workItemId: state.id,
            agentId: owner.id, attemptId: attempt.attemptId, fence: attempt.fence, git: git!, operationId }, validateCheckout),
            attemptId: attempt.attemptId };
        });
      } catch (error) {
        const code = safeReasonCode(error);
        if (isTaskRepairPreflightRejection(code)) {
          throw managerToolFailure(code, 409, ["TASK_RETRY_ATTEMPT_STILL_RUNNING", "TASK_REPAIR_ATTEMPT_STILL_RUNNING", "TASK_REPAIR_WORKSPACE_STILL_RUNNING", "TASK_REPAIR_RUNTIME_RELEASE_IN_PROGRESS"].includes(code)
            ? "A turn still owns this Task or checkout. Nothing was restarted. Its outcome is delivered when it ends."
            : "Repair could not confirm exact retained runtime or checkout custody. Keep the Task and its files. Read get_work and investigate_failure for this refusal; do not recreate work or repeat an uncertain checkout update.");
        }
        throw error;
      }
    },
    // ADR-300: accept_work merges the result first; an explicit accept retries an earlier block.
    mergeResult: async (project, state) => {
      if (closing || activatedProjects.get(project.id) !== project.revision) {
        throw Object.assign(new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE"), { statusCode: 409, orchestraReasonCode: "MANAGED_LIFECYCLE_PROJECT_INACTIVE" });
      }
      let merge = await taskResultMerges.merge(state, { retryBlocked: true });
      // ADR-344: checks already running get a short wait, within the Agent's tool call.
      if (merge.status === "waiting" && await projectChecks.wait(project.id, merge.candidateId, ACCEPT_CHECK_WAIT_MS)) {
        merge = await taskResultMerges.merge(state, { retryBlocked: true, afterChecks: true });
      }
      if (merge.status === "blocked" && merge.reasonCode === "PROJECT_GIT_MERGE_CONFLICT") {
        const conflict = merge;
        void settlementQueue.queue(project.id, () => queueTaskMergeConflict(project.id, state, conflict));
      }
      return merge;
    },
    // ADR-344: the Agent accepted while the checks still ran; the acceptance completes when they pass.
    acceptAfterChecks: (project, sourceId, input) => {
      pendingCheckAccepts.set(`${project.id}\0${input.workItemId}`, { sourceId, ...input });
    },
    // ADR-382: a decision for a subagent whose turn still runs waits in its inbox and applies when the turn ends.
    queueBehindTurn: (project, decision) => {
      if (!subagentInbox.queue(decision)) return;
      void recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_DECISION_QUEUED_BEHIND_TURN", subsystem: "collaboration",
        stage: `subagentInbox:${decision.command}`, projectId: project.id, workItemId: decision.workItemId, operationId: decision.sourceId,
        outcome: "succeeded" });
    },
    // ADR-373: stopping a Task stops its running subagent turn too, as the takeover and the token budget do.
    interruptTask: (project, workItemId, key) => interruptTaskTurns(project.id, workItemId, `stop-work:${key}`),
    // ADR-373: a replacement filed with delegate_work(replaces) takes over the retired Task's waiting Tasks.
    moveWaits: (project, fromId, toId, key) => moveWaitingTasks({ workItems: interruptedWorkItems, projectWork: projectWorkStates },
      { projectId: project.id, fromId, toId, key, authority: managerJiraAuthority(project, key) }),
    // ADR-373: the Agent's break glass restarts a stuck Task as a fresh copy for a new subagent.
    restartTask: (project, state, input) => {
      if (taskRestarts === undefined || project.team.manager === undefined) throw managerToolFailure("MANAGER_JIRA_EXECUTOR_UNAVAILABLE", 409);
      return taskRestarts.restart({ project, state, managerId: project.team.manager.id, authority: managerJiraAuthority(project, input.sourceId), ...input });
    },
    activate: (project, sourceId, activation) => queueManagerActivation({ project, sourceMessageId: sourceId, activation }),
    actions: (project, sourceId, actions) => applyManagerJiraActions(project, sourceId, actions),
    plans: projectPlanCommands,
    readPhaseMode,
    async afterStageSubmission(project, submitted, stageId, sourceMessageId) {
      const review = projectPlanReviews(submitted).find(candidate => candidate.stageId === stageId);
      if (!review) return undefined;
      try {
        // An ordinary submission and a replay both reconcile the original, exact review.
        // submit_stage returns the updated plan to this turn. Only that exact review can
        // share its reply. Background sweeps and unrelated reviews still wake the Manager.
        if (await readPhaseMode(project.id) === "oneShot") {
          // A recovered command can outlive the submitting turn. Without a live recipient,
          // keep the normal decision message and wake rather than waiting for restart.
          const active = managerTurnOwner.activity(project.id, "project");
          await queueWaitSweep(project, true, active?.sourceMessageId === sourceMessageId ? {
            approvalId: review.approvalId, replyId: channelMessageIdForIdempotencyKey(`manager-turn:${sourceMessageId}:reply`),
          } : undefined);
        }
        const current = await projectPlanCommands.read(TENANT_ID, project.id);
        if (!current) return "pending";
        if (!projectPlanReviews(current).some(candidate => candidate.approvalId === review.approvalId)) return current;
        const waits = projectHumanWaits({ plan: current, items: [], questions: [], journeyMode: await readPhaseMode(project.id) });
        return waits.some(wait => wait.id === review.approvalId && wait.immediate) ? "continuing" : undefined;
      } catch (error) {
        // The submission is already committed. A transient read error must not prompt a duplicate submission.
        await recordDiagnostic(options.diagnostics, { code: "PHASE_CONTINUATION_PENDING", severity: "warning",
          subsystem: "collaboration", stage: "projectPlan:continue", projectId: project.id, outcome: "failed",
          reasonCode: projectPlanFailureCode(error) });
        return "pending";
      }
    },
    // ADR-315: the Agent draws diagrams and reads them.
    diagrams: projectDiagrams,
    // ADR-360: the Agent's design tools; ADR-389: subagents read and write designs through the bridge.
    designs: projectDesigns,
    reviewedAssets: async projectId => {
      // A Manager can ask for the files immediately on a settlement wake, before the background queue drains.
      await syncProjectAssets(projectId);
      const { library, mode } = await effectiveAssets(projectId, await readArtifactReviews(events, TENANT_ID, projectId));
      return { ...library, mode };
    },
    // ADR-420: the files the human gave the project, which a Task may cite by artifact path.
    projectInputIds: async (projectId) => new Set((await projectInputsOf(projectId)).map(({ attachmentId }) => attachmentId)),
    // ADR-311 traces: the Agent's plan commands and refused phase work, keyed by its turn.
    planTrace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "collaboration", ...event }),
    // ADR-374: a recovery step that repeats a model which failed the Task goes ahead; the warning names no model or content.
    recoveryWarning: ({ code, step, projectId, workItemId, correlationId }) => void recordDiagnostic(options.diagnostics, { severity: "warning", code,
      subsystem: "collaboration", stage: `managerRecovery:${step}`, projectId, workItemId, correlationId, outcome: "succeeded" }),
    receipts: async (projectId, sessionKind) => (await managerHierarchyJournal.projectCommands({ tenantId: TENANT_ID, projectId }))
      .filter(entry => entry.command["commandKind"] === "managerMcp" &&
        (entry.command["sessionKind"] ?? "project") === (sessionKind ?? "project"))
      .map(entry => ({ requestId: entry.command["requestId"], command: entry.command["command"],
        status: entry.result?.status ?? "pending", journalStatus: entry.status, result: entry.result })),
    respond: async (project, sourceId, content, response) => {
      const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID, projectId: project.id, actorId: project.team.manager!.id,
        actorKind: "agent", correlationId: sourceId, classification: ["internal"],
      });
      const priorId = createHash("sha256").update(`channel-message:manager-turn:${sourceId}:reply`).digest("hex");
      const prior = channel?.messages.find(message => message.messageId === priorId);
      if (prior === undefined) await validateManagerConsultantResponse({ project, sourceMessageId: sourceId, response });
      const messageId = prior?.messageId ?? await postManagerResponse(project, sourceId, content, [response]);
      queueManagerConsultantResponse({ project, sourceMessageId: sourceId, responseMessageId: messageId, content, response });
      return messageId;
    },
    // ADR-323: the Agent's question is its message in the conversation, posted once per request; the flyout asks it.
    ask: async (project, sourceId, question) => {
      const manager = project.team.manager!;
      const messageId = await postChannelMessageWithRetry(collaboration, {
        channelId: projectRoomChannelId(TENANT_ID, project.id), content: question.question,
        managerQuestion: { questionId: question.questionId, ...(question.choices === undefined ? {} : { choices: question.choices }) },
        idempotencyKey: `manager-question:${sourceId}`, missingChannelCode: "PROJECT_ROOM_MISSING",
      }, { tenantId: TENANT_ID, projectId: project.id, actorId: manager.id, actorKind: "agent",
        correlationId: `correlation:manager-question:${sourceId}`, classification: ["internal"], ...agentRuntimeAttribution(manager) });
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
      void recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_QUESTION_ASKED", subsystem: "collaboration",
        outcome: "succeeded", projectId: project.id, stage: "managerQuestion:ask", operationId: question.questionId,
        counters: { choices: question.choices?.length ?? 0 } });
      return messageId;
    },
  });
  /**
   * ADR-382: each subagent's inbox. The Agent's request_changes and retry_work made while the subagent's turn
   * ran apply when its queued and running turns ended, with Orchestra's authority for the Agent's journaled
   * command; one that cannot apply goes back to the Agent as a receipt.
   */
  const subagentInbox = new SubagentInbox<QueuedAgentDecision>({
    idle: (projectId, agentId) => workExecutor?.whenIdle?.({ projectId, agentId }) ?? Promise.resolve(),
    apply: async decision => {
      const project = (await loadRegistry()).projects.find(item => item.id === decision.projectId);
      const manager = project?.team.manager;
      if (project === undefined || manager === undefined || managerMcpController === undefined ||
          closing || activatedProjects.get(project.id) !== project.revision) throw new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
      const attemptId = `queued-decision:${decision.sourceId}`;
      const applied = await managerMcpController.applyQueuedDecision({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, projectId: project.id,
        actorId: manager.id, attemptId, sourceMessageId: decision.sourceMessageId, turnId: attemptId, correlationId: `correlation:${attemptId}`,
        classification: ["internal"],
        validate: async () => {
          if (closing || activatedProjects.get(project.id) !== project.revision) throw new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE");
        } }, { sourceMessageId: decision.sourceMessageId, attemptId, contextReceiptId: attemptId, contextReceiptHash: "", inputAttachments: [] },
      decision);
      if (applied === "applied") {
        void recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_QUEUED_DECISION_APPLIED", subsystem: "collaboration",
          stage: `subagentInbox:${decision.command}`, projectId: project.id, workItemId: decision.workItemId, operationId: decision.sourceId,
          outcome: "succeeded" });
        void settlementQueue.queue(project.id, async () => {
          const current = (await loadRegistry()).projects.find(item => item.id === project.id);
          if (current) await settleManagedTasks(current);
        }, "managedPass");
      }
      return applied;
    },
    failed: async (decision, error) => {
      // A shutdown, or a project that is starting another revision, leaves the decision in the command journal: every project
      // start reads the journal and applies the decisions still waiting.
      if (closing) return;
      const project = (await loadRegistry()).projects.find(item => item.id === decision.projectId);
      if (project === undefined || activatedProjects.get(project.id) !== project.revision) return;
      const reasonCode = safeReasonCode(error);
      const instruction = (error as { orchestraInstruction?: unknown }).orchestraInstruction;
      const state = await interruptedWorkItems.read(decision.workItemId, managerJiraAuthority(project, decision.sourceId)).catch(() => undefined);
      const receipt = await managerAttention.recordCommandReceipt({ sourceId: decision.sourceId, clientRef: "queued-decision",
        action: decision.command === "request_changes" ? "requestChanges" : "handover", workItemId: decision.workItemId, status: "rejected",
        expectedVersion: Number(decision.arguments["expectedVersion"]) || 1,
        ...(state === undefined ? {} : { currentVersion: state.version, currentLifecycle: state.lifecycle }), reasonCode,
        reason: `Your ${decision.command} waited for the subagent's turn to end and was not applied (${reasonCode}). `
          + (typeof instruction === "string" && instruction.trim() !== "" ? instruction : "Read get_work and decide again from the Task's current state.") },
      managerAttentionAuthority(project.id, decision.sourceId));
      await managerAttention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, managerAttentionAuthority(project.id, decision.sourceId));
      queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: receipt.receiptId, trigger: "commandReceipt", content: receipt.reason });
      await recordDiagnostic(options.diagnostics, { severity: "warning", code: "MANAGER_QUEUED_DECISION_REFUSED", subsystem: "collaboration",
        stage: `subagentInbox:${decision.command}`, projectId: project.id, workItemId: decision.workItemId, operationId: decision.sourceId,
        outcome: "refused", reasonCode });
    },
  });
  /** ADR-393: what a running human-session turn already loaded (its wake-ups' attention and the chat), for forward_to_project. */
  const humanTurnSnapshots = new Map<string, {
    readonly attention: ReadonlyMap<string, ManagerAttentionState>;
    readonly messages: ReadonlyMap<string, { readonly authorKind: string; readonly tombstone?: unknown }>;
  }>();
  const humanTurnSnapshotKey = (projectId: string, sourceMessageId: string) => `${projectId}\0${sourceMessageId}`;
  // Persist native MCP command identity/results; successful writes also reconcile the recorded routine completion policy.
  const managerMcp = new ManagerMcpService({ journal: managerHierarchyJournal,
    digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    execute: async (...args) => {
      const [authority, turn, command, values] = args;
      if (command === "forward_to_project") {
        assertManagerSessionCommand(command, authority.sessionKind);
        // ADR-393: the turn's own snapshot answers first; anything it does not hold is read afresh.
        const snapshot = humanTurnSnapshots.get(humanTurnSnapshotKey(authority.projectId, turn.sourceMessageId));
        const readAttention = async (sourceId: string) => snapshot?.attention.get(sourceId)
          ?? await managerAttention.read({ tenantId: TENANT_ID, projectId: authority.projectId, sourceId });
        let sourceMessageId = turn.sourceMessageId;
        const humanTurnSources = new Set<string>();
        // A human session's retry still forwards the original human message, never its failure notice.
        for (let depth = 0; depth < 8; depth++) {
          humanTurnSources.add(sourceMessageId);
          const source = await readAttention(sourceMessageId);
          if (source?.managerTurnFailure === undefined) break;
          sourceMessageId = source.managerTurnFailure.sourceMessageId;
        }
        if (values.messageId !== undefined) {
          const requested = managerToolText(values.messageId, "message_id", 128);
          if (requested !== sourceMessageId) {
            // Its delivery may have settled after the snapshot, so the steered message itself is always read afresh.
            const input = await managerAttention.read({ tenantId: TENANT_ID, projectId: authority.projectId, sourceId: requested });
            const parent = input?.parentTurnSourceId;
            const parentContinues = parent === undefined || humanTurnSources.has(parent) ? undefined
              : (await readAttention(parent))?.managerTurnFailure?.sourceMessageId;
            if (input?.sourceKind !== "humanMessage" || input.agentInput?.delivery !== "steered" ||
                input.agentInput.agentId !== authority.actorId || input.agentInput.state !== "delivered" ||
                input.agentInput.agentAttemptId !== turn.attemptId && !steeredInputBelongsToTurn(parent, humanTurnSources, () => parentContinues)) {
              throw managerToolFailure("MANAGER_HANDOFF_SOURCE_INVALID", 403);
            }
          }
          sourceMessageId = requested;
        }
        const source = snapshot?.messages.get(sourceMessageId) ?? (await collaboration.readChannel(projectRoomChannelId(TENANT_ID, authority.projectId), {
          tenantId: TENANT_ID, projectId: authority.projectId, actorId: authority.actorId, actorKind: "agent",
          correlationId: authority.correlationId, classification: ["internal"],
        }))?.messages.find(message => message.messageId === sourceMessageId);
        if (source?.authorKind !== "human" || source.tombstone !== undefined) throw managerToolFailure("MANAGER_HANDOFF_SOURCE_INVALID", 403);
        const summary = values.summary === undefined ? undefined : managerToolText(values.summary, "summary", 4096);
        const handoffId = `project-handoff:${createHash("sha256").update(JSON.stringify([authority.projectId, authority.actorId, sourceMessageId])).digest("hex")}`;
        await authority.validate();
        const existing = await managerAttention.read({ tenantId: TENANT_ID, projectId: authority.projectId, sourceId: handoffId });
        const attention = existing ?? await managerAttention.recordPending({ sourceId: handoffId, sourceKind: "projectHandoff",
          projectHandoff: { sourceMessageId, ...(summary === undefined ? {} : { summary }) } }, managerAttentionAuthority(authority.projectId, handoffId));
        if (attention.status === "pending") queueManagerDrivenTurn?.({ projectId: authority.projectId, sourceMessageId: handoffId,
          content: "", trigger: "projectHandoff", sessionKind: "project", answersHuman: true });
        return { status: attention.status === "consumed" ? "delivered" : "queued", sourceId: handoffId, sourceMessageId,
          instruction: "The request is saved for project coordination. This receipt does not mean the requested work has started or finished." };
      }
      if (managerMcpController === undefined) throw new Error("MANAGER_JIRA_EXECUTOR_UNAVAILABLE");
      const result = await managerMcpController.execute(...args);
      if (!isManagerMcpRead(args[2])) {
        const project = (await loadRegistry()).projects.find(item => item.id === args[0].projectId);
        // ADR-382: the pass runs on the project's settlement queue and the Agent's call returns without waiting for it. A pass
        // that has not started yet reads the current state when it runs, so a later command joins it.
        if (project) void settlementQueue.queue(project.id, async () => {
          const current = (await loadRegistry()).projects.find(item => item.id === project.id);
          if (current) await settleManagedTasks(current);
        }, "managedPass");
      }
      return result;
    },
  });
  /**
   * ADR-373: continue the Agent's stopped turn at its saved time. A failure settled meanwhile (by your Retry or a later turn)
   * suppresses it when it runs; a project that stopped running continues it from the saved time when it activates again.
   * Each project revision waits on its own: a team change restarts the project at a new revision, which continues the stopped
   * turn itself, while the wait the earlier revision started lapses.
   */
  const managerTurnContinuations = new Set<string>();
  const managerContextRefreshReason = "MANAGER_TEAM_CONTEXT_REFRESH";
  const scheduleManagerTurnContinuation = (project: RegisteredProject, failure: ManagerTurnFailure): void => {
    if (failure.continueAt === undefined) return;
    const key = `${project.id}\0${project.revision}\0${failure.attentionSourceId}`;
    if (closing || managerTurnContinuations.has(key)) return;
    managerTurnContinuations.add(key);
    projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
    void (options.managerTurnContinuationTiming?.waitUntil ?? waitForDeadline)(failure.continueAt).then(async ready => {
      if (!ready || closing) return;
      // ADR-377/378: the continuation of a turn the human waits on keeps their place; older failures name it only by their source.
      const source = await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id,
        sourceId: failure.sourceMessageId }).catch(() => undefined);
      const answersHuman = failure.answersHuman === true || source?.sourceKind === "humanMessage";
      const sessionKind = failure.sessionKind ?? wakeUpSessionKind(source);
      if (closing || activatedProjects.get(project.id) !== project.revision) return;
      queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: failure.attentionSourceId, content: "", trigger: "managerTurnFailure",
        sessionKind,
        ...(answersHuman ? { answersHuman } : {}) });
    }).catch(error => recordDiagnostic(options.diagnostics, { severity: "warning", code: "MANAGER_TURN_CONTINUATION_WAIT_FAILED",
      subsystem: "runtime", stage: "recovery", projectId: project.id, reasonCode: safeReasonCode(error), retryable: false }))
      .finally(() => {
        managerTurnContinuations.delete(key);
        projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
      });
  };
  /** Consume one addressed attention episode: recover committed effects, prepare bounded context, execute the Manager decision and durably record its outcome. */
  const runManagerDrivenTurn = async (
    input: QueuedManagerTurn,
  ): Promise<void> => {
    const current = await loadRegistry();
    const project = current.projects.find(({ id }) => id === input.projectId);
    if (project?.team.manager === undefined) return;
    const managerId = project.team.manager.id;
    /** Advance only the same Manager's wake-up after its captured execution revision is replaced. */
    const managerProjectAfterTeamSave = async (): Promise<RegisteredProject | undefined> => {
      const latest = (await loadRegistry()).projects.find(({ id }) => id === project.id);
      return latest !== undefined && latest.revision > project.revision && latest.team.manager?.id === managerId ? latest : undefined;
    };
    let sessionKind = managerTurns?.supportsConcurrentSessions === true ? managerTurnSessionKind(input) : "project" as const;
    let sourceConversationMessageId: string | undefined;
    let groupedAttentionSourceIds: readonly string[] = [];
    let reviewWorkItemIds: readonly string[] = [];
    let preparedReviewCoverage: import("../../application/manager-attention-service.js").ManagerReviewCoverage | undefined;
    let addressedManagerFailure: ManagerTurnFailure | undefined;
    // ADR-395: the subagents' questions and blockers this turn answers together; their messages travel in its conversation.
    let subagentUpdateIds: readonly string[] = [];
    const observedRecoveryReceiptIds: string[] = [];
    let groupedTrigger: "consultantUpdate" | "commandReceipt" | "taskSettled" = "consultantUpdate";
    let mergeConflictReceipt: ManagerCommandReceipt | undefined;
    let replyReconciliation: ManagerReplyReconciliation | undefined;

    /** Consume sibling and recovery attention first, leaving the causative source recoverable until the end. */
    const consumeTurnAttention = async (): Promise<void> => {
      // Keep the response's source pending until its observed sibling notifications
      // are consumed. Recovery can then find the durable response after a crash.
      for (const sourceId of new Set([...groupedAttentionSourceIds, ...observedRecoveryReceiptIds].filter((id) => id !== input.sourceMessageId))) {
        await managerAttention.consume(sourceId, managerAttentionAuthority(project.id, sourceId));
      }
      await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
      // A recovered committed response/plan is also a successful boundary. Clear
      // this source's old failure so Retry does not report it again after recovery.
      for (const failure of projectContext?.managerTurnFailures ?? []) {
        if (failure.sourceMessageId === input.sourceMessageId) await managerAttention.consume(
          failure.attentionSourceId, managerAttentionAuthority(project.id, failure.attentionSourceId));
      }
      if (mergeConflictReceipt !== undefined && mergeConflictReceipt.clientRef !== mergeConflictFollowUp) {
        await queueCommittedManagerReceipt(project.id, mergeConflictReceipt, "managerDecision").catch(error =>
          recordDiagnostic(options.diagnostics, { severity: "warning", code: "MANAGER_MERGE_CONFLICT_FOLLOWUP_FAILED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id,
            operationId: input.sourceMessageId, reasonCode: safeReasonCode(error) }));
      }
      // A failed review may have held an already-observed sibling whose queue entry then ended. Once this review
      // succeeds, deliver any exact remaining notices in its group again; the bounded overview may have omitted them.
      if (reviewWorkItemIds.length > 0) {
        for (const pending of await managerAttention.pending({ tenantId: TENANT_ID, projectId: project.id })) {
          if (pending.consultantUpdate?.kind === "submission" && reviewWorkItemIds.includes(pending.consultantUpdate.workItemId)) {
            queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: pending.sourceId, content: "", trigger: "consultantUpdate" });
          }
        }
      }
    };
    const operationId = `manager-turn:${input.sourceMessageId}`;
    const correlationId = `correlation:${operationId}`;
    let projectContext: ManagerProjectContext | undefined;
    let humanInputSourceId = input.sourceMessageId;
    // ADR-377: the human waits on this turn: their message or decision, or a continuation of a turn one woke.
    let answersHuman = turnAnswersHuman(input);
    try {
      const sourceAttention = await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id,
        sourceId: input.sourceMessageId });
      addressedManagerFailure = sourceAttention?.managerTurnFailure;
      const refreshingTeamContext = addressedManagerFailure?.reasonCode === managerContextRefreshReason;
      const activeRevision = activatedProjects.get(project.id);
      if (sourceAttention?.status === "pending" && activeRevision !== undefined && activeRevision < project.revision) {
        return; // Pending wake-ups are delivered again once the revised team activates.
      }
      if (refreshingTeamContext && activeRevision !== project.revision) {
        if (activeRevision !== undefined && activeRevision > project.revision) throw new Error(managerContextRefreshReason);
        return; // The saved continuation will be released by activation.
      }
      if ((input.trigger === "humanMessage" || input.trigger === "replyReconciliation") && sourceAttention?.status === "consumed") return;
      // ADR-373: Retry's turn for a stopped wake-up runs only while the wake-up still has a pending failure. An automatic
      // continuation queued meanwhile may have answered it; running it again would repeat the Agent's work as if it were new.
      if (input.trigger === "reconciliation" && sourceAttention?.status === "consumed" &&
          !(await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId: project.id }))
            .some(({ sourceMessageId }) => sourceMessageId === input.sourceMessageId)) {
        await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_SETTLED_WAKEUP_SUPPRESSED",
          subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId });
        return;
      }
      if (sourceAttention && await suppressRoutineProgressAttention(project.id, sourceAttention)) return;
      if (input.trigger === "reconciliation" && input.sourceMessageId.startsWith(ONE_SHOT_IDLE_PREFIX) &&
          sourceAttention?.status === "pending" && !(await idleOneShotSource(project, input.sourceMessageId))) {
        await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
        await recordDiagnostic(options.diagnostics, { severity: "info", code: "ONE_SHOT_IDLE_WAKE_SUPPRESSED",
          subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId });
        return;
      }
      const effectiveSource = input.trigger === "managerTurnFailure" && sourceAttention?.managerTurnFailure !== undefined
        ? await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id,
          sourceId: sourceAttention.managerTurnFailure.sourceMessageId }) : sourceAttention;
      // ADR-393: the turn runs in the session whose lane it was queued in; a turn queued without one takes its wake-up's record.
      if (managerTurns?.supportsConcurrentSessions === true) {
        sessionKind = input.sessionKind ?? sourceAttention?.managerTurnFailure?.sessionKind ?? wakeUpSessionKind(effectiveSource);
      }
      const handoff = effectiveSource?.projectHandoff;
      replyReconciliation = effectiveSource?.replyReconciliation;
      // Queue serialization may fall back to one lane; reply delivery still has human/read-only authority.
      if (replyReconciliation !== undefined) sessionKind = "human";
      if (handoff !== undefined) {
        sourceConversationMessageId = handoff.sourceMessageId;
        answersHuman = true;
      }
      if (input.trigger === "projectHandoff" && sourceAttention?.status !== "pending") return;
      if (effectiveSource?.sourceKind === "humanMessage") {
        humanInputSourceId = effectiveSource.sourceId;
        answersHuman = true;
      }
      if (input.trigger === "commandReceipt" && sourceAttention?.status === "consumed") return;
      // ADR-279: a request's join turn runs at most once.
      if (input.trigger === "requestSettled" && sourceAttention?.status !== "pending") return;
      // ADR-326: a finished Task's check-in runs at most once and covers every Task finished so far. Once
      // its request's join is recorded, the join turn reviews the whole request instead. ADR-356: so does the
      // batched review once nothing in the request still works.
      if (input.trigger === "taskSettled") {
        if (sourceAttention?.status !== "pending") return;
        const snapshot = projectManagerAttention((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events);
        const request = sourceAttention.taskSettlement?.sourceMessageId;
        if (snapshot.states.some(({ requestSettlement }) => requestSettlement !== undefined && requestSettlement.sourceMessageId === request) ||
            !await requestStillWorks(project, request)) {
          await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_TASK_SETTLED_JOINED", subsystem: "collaboration",
            stage: "managerDecision", projectId: project.id, operationId, correlationId });
          return;
        }
        groupedAttentionSourceIds = snapshot.pending.filter(({ sourceKind }) => sourceKind === "taskSettled").map(({ sourceId }) => sourceId);
        groupedTrigger = "taskSettled";
      }
      // ADR-290: in-session Agent merges are retired; a stored merge record never starts a turn.
      if (input.trigger === "agentMerge") return;
      if (effectiveSource?.sourceKind === "commandReceipt") {
        const page = await readSnapshotEvents({ projectId: project.id, activityLimit: 1 });
        const attention = projectManagerAttention(page.events);
        const receipt = attention.receiptHistory.find(({ receiptId }) => receiptId === effectiveSource.sourceId);
        if (receipt !== undefined && isMergeConflictReceipt(receipt)) {
          if (!await isCurrentMergeConflict(project, receipt)) {
            await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
            return;
          }
          mergeConflictReceipt = receipt;
        }
        const batch = managerCommandReceiptAttentionBatch(attention, effectiveSource);
        // An unresolved failed turn owns recovery. A queued sibling is not an
        // implicit retry, including after restart or after the correction limit.
        if (input.trigger === "commandReceipt" && batch?.failurePending) return;
        groupedAttentionSourceIds = batch?.sourceIds ?? [];
        groupedTrigger = "commandReceipt";
      }
      // ADR-395: subagents' questions and blockers share one turn. One an earlier turn already took ends here, before any model
      // call; the turn that runs takes every one still waiting.
      if (input.trigger === "consultantUpdate" && (effectiveSource?.consultantUpdate?.kind === "question" ||
          effectiveSource?.consultantUpdate?.kind === "blocked")) {
        if (effectiveSource.status === "consumed") {
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_ANSWERED_UPDATE_SUPPRESSED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId });
          return;
        }
        const batch = managerSubagentUpdateAttentionBatch(projectManagerAttention((await readSnapshotEvents({ projectId: project.id,
          activityLimit: 1 })).events), effectiveSource, project.team.manager.id);
        if (batch !== undefined) {
          subagentUpdateIds = batch;
          groupedAttentionSourceIds = batch;
          groupedTrigger = "consultantUpdate";
        }
      }
      if (effectiveSource?.consultantUpdate?.kind === "submission") {
        if (input.trigger === "consultantUpdate" && effectiveSource.status === "consumed") return;
        const page = await readSnapshotEvents({ projectId: project.id, activityLimit: 1 });
        const jira = projectJira(projectJiraSources(page.events), { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
        const attentionSnapshot = projectManagerAttention(page.events);
        const pending = attentionSnapshot.pending;
        // The failed wake-up retains its recovery budget. A queued sibling that the failed review already saw is
        // neither a new result nor an implicit retry, while legacy/unproven coverage keeps its ordinary delivery.
        if (input.trigger === "consultantUpdate" && managerReviewFailureAttentionOwner(attentionSnapshot, input.sourceMessageId) !== undefined) {
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_REVIEW_FAILURE_ATTENTION_HELD",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId });
          return;
        }
        const batch = chatroomSubmissionAttention(jira, effectiveSource, attentionSnapshot.states, now());
        if (batch !== undefined) {
          const deadlineKey = `${project.id}\0${batch.sessionId}`;
          if (input.trigger === "consultantUpdate") {
            // A failed synthesis keeps its ordinary explicit recovery route; an
            // early sibling submission must not turn into a service-selected retry.
            for (const attention of pending.filter((item) => item.managerTurnFailure !== undefined)) {
              const failed = attentionSnapshot.states.find((item) => item.sourceId === attention.managerTurnFailure!.sourceMessageId);
              if (failed?.consultantUpdate?.kind === "submission" && batch.taskIds.includes(failed.consultantUpdate.workItemId)) return;
            }
          }
          if (!batch.ready && input.trigger === "consultantUpdate") {
            if (!closing && !chatroomAttentionDeadlines.has(deadlineKey)) {
              // Recheck existing durable attention at its authored time bound. No
              // new Task, retry, participant choice or work-state transition occurs.
              const timer = setTimeout(() => {
                chatroomAttentionDeadlines.delete(deadlineKey);
                if (!closing && activatedProjects.get(project.id) === project.revision) {
                  queueManagerDrivenTurn?.({ ...input, trigger: "consultantUpdate" });
                }
              }, Math.max(1, Date.parse(batch.deadline) - Date.parse(now())));
              timer.unref();
              chatroomAttentionDeadlines.set(deadlineKey, timer);
            }
            return;
          }
          const timer = chatroomAttentionDeadlines.get(deadlineKey);
          if (timer !== undefined) clearTimeout(timer);
          chatroomAttentionDeadlines.delete(deadlineKey);
          groupedAttentionSourceIds = batch.sourceIds;
        } else if (subagentsDoTheWork(project.team) && managerJiraCommands !== undefined) {
          // ADR-291/356: the result that wakes the batched review answers its request's other submissions still queued.
          const workItemId = effectiveSource.consultantUpdate.workItemId;
          const review = (await managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId: project.id }))
            .find(group => group.managerId === project.team.manager!.id && group.manualWorkItemIds.includes(workItemId));
          if (review !== undefined) {
            reviewWorkItemIds = review.manualWorkItemIds;
            groupedAttentionSourceIds = pending.filter(({ consultantUpdate }) => consultantUpdate?.kind === "submission" &&
              review.manualWorkItemIds.includes(consultantUpdate.workItemId)).map(({ sourceId }) => sourceId);
          }
        }
      }
      // A request join is its review, including a continuation of that same durable wake-up. No Task-count inference.
      managerTurnOwner.started(input, effectiveSource?.sourceKind === "requestSettled" ? "reviewingCompletedWork" : undefined);
      if (input.trigger === "managerTurnFailure") {
        // PM-124/125: an earlier queued Lead turn may already have settled this
        // exact failure. Queue membership does not restore consumed authority.
        const attention = await managerAttention.read({
          tenantId: TENANT_ID,
          projectId: project.id,
          sourceId: input.sourceMessageId,
        });
        if (
          attention?.projectId === project.id &&
          attention.sourceId === input.sourceMessageId &&
          attention.sourceKind === "managerTurnFailure" &&
          attention.managerTurnFailure?.attentionSourceId === input.sourceMessageId &&
          attention.status === "consumed"
        ) {
          await recordDiagnostic(options.diagnostics, {
            severity: "info",
            code: "MANAGER_CONSUMED_FAILURE_ATTENTION_SUPPRESSED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId,
            correlationId,
          });
          return;
        }
      }
      if (managerTurns === undefined) {
        throw new Error("MANAGER_TURN_RUNTIME_UNAVAILABLE");
      }
      const authority = {
        tenantId: TENANT_ID,
        projectId: project.id,
        actorId: SUBJECT_ID,
        actorKind: "human" as const,
        correlationId,
        classification: ["internal"],
      };
      const channel = await collaboration.readChannel(
        projectRoomChannelId(TENANT_ID, project.id),
        authority,
      );
      if (channel === undefined) {
        throw new Error("MANAGER_TURN_CHANNEL_MISSING");
      }
      const preparedConversationMessageId = latestConversationMessageId(channel.messages, project.team.manager.id);
      const completedReply = replyReconciliation === undefined ? undefined : channel.messages.find(message =>
        message.messageId === replyReconciliation!.resultMessageId && message.authorId === project.team.manager!.id &&
        message.authorKind === "agent" && message.tombstone === undefined &&
        message.managerReplyDraft?.rootSourceMessageId === replyReconciliation!.rootSourceMessageId &&
        message.managerReplyDraft.resultMessageId === replyReconciliation!.resultMessageId);
      if (replyReconciliation !== undefined && (sessionKind !== "human" || completedReply?.body === undefined)) {
        throw new Error("MANAGER_REPLY_RECONCILIATION_SOURCE_INVALID");
      }
      const replyInput = replyReconciliation === undefined ? undefined : {
        rootSourceMessageId: replyReconciliation.rootSourceMessageId,
        resultMessageId: replyReconciliation.resultMessageId,
        draftReply: completedReply!.body!,
      };
      if (sourceAttention?.status === "pending" && input.trigger !== "managerTurnFailure") {
        const taskId = sourceAttention.workActivationFailure?.workItemId ??
          sourceAttention.consultantResponseFailure?.workItemId ??
          (sourceAttention.consultantUpdate?.kind === "blocked" ? sourceAttention.consultantUpdate.workItemId : undefined);
        const task = taskId === undefined ? undefined : await interruptedWorkItems.read(taskId, managerJiraAuthority(project, input.sourceMessageId));
        if (task) {
          const episode = managerSelfRecoveryEpisode({ attention: sourceAttention, project, task,
            humanSourceId: channel.messages.findLast(message => message.authorKind === "human")?.messageId });
          if (episode !== undefined) {
            // Observe only the exact authorized Task; observation failure is not progress.
            const observation = await workExecutor?.taskCheckoutObservation?.({ projectId: project.id, workItem: task,
              headOnly: true }).catch(() => undefined);
            const workspace = observation?.["workspace"] as JsonObject | undefined;
            const headCommit = typeof workspace?.["headCommit"] === "string" ? workspace["headCommit"] : undefined;
            const admission = await managerAttention.admitSelfRecovery(sourceAttention.sourceId, task.id,
              createHash("sha256").update(managerSelfRecoveryEpisode({ attention: sourceAttention, project, task, headCommit,
                humanSourceId: channel.messages.findLast(message => message.authorKind === "human")?.messageId })!).digest("hex"), managerAttentionAuthority(project.id, input.sourceMessageId));
            if (admission.automaticRecovery?.delivery === "held") {
              await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_SELF_RECOVERY_ATTENTION_HELD",
                subsystem: "collaboration", stage: "managerDecision", projectId: project.id, workItemId: task.id,
                operationId, correlationId, counters: { automaticWakeups: 2 } });
              return;
            }
          }
        }
      }
      if (groupedAttentionSourceIds.length > 0) {
        let committedSibling: string | undefined;
        for (const sourceId of groupedAttentionSourceIds) {
          if (sourceId === input.sourceMessageId || !channel.messages.some(message => message.authorId === project.team.manager!.id &&
              message.messageId === channelMessageIdForIdempotencyKey(`manager-turn:${sourceId}:reply`))) continue;
          // A prior review can settle this source only if its immutable coverage actually included it. Redirecting
          // a newer result to an older reply would otherwise leave that result pending without another queued turn.
          if (effectiveSource?.consultantUpdate?.kind === "submission" && !(await managerAttention.read({
            tenantId: TENANT_ID, projectId: project.id, sourceId }))?.reviewCoverage?.sources.some(item => item.sourceId === input.sourceMessageId)) continue;
          committedSibling = sourceId;
          break;
        }
        if (committedSibling !== undefined) {
          queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: committedSibling, content: "", trigger: groupedTrigger });
          return;
        }
      }
      const attentionStates = projectManagerAttention((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events).states;
      const attentionBySource = new Map(attentionStates.map(state => [state.sourceId, state]));
      const inputDeliveryStates = new Map(attentionStates.flatMap(state => state.agentInput === undefined ? [] : [[state.sourceId, state.agentInput] as const]));
      const causativeMessageIds = new Set([input.sourceMessageId,
        ...(effectiveSource === undefined ? [] : [effectiveSource.sourceId]),
        ...(sourceConversationMessageId === undefined ? [] : [sourceConversationMessageId]),
        ...subagentUpdateIds]);
      const steeredHumanMessageIds: string[] = [];
      if (sessionKind === "human") {
        const humanTurnSources = new Set<string>();
        let sourceId = input.sourceMessageId;
        for (let depth = 0; depth < 8; depth++) {
          humanTurnSources.add(sourceId); causativeMessageIds.add(sourceId);
          const prior = attentionBySource.get(sourceId)?.managerTurnFailure;
          if (prior === undefined) break;
          sourceId = prior.sourceMessageId;
        }
        for (const state of attentionStates) {
          if (state.sourceKind === "humanMessage" &&
              steeredInputBelongsToTurn(state.parentTurnSourceId, humanTurnSources, id => attentionBySource.get(id)?.managerTurnFailure?.sourceMessageId) &&
              state.agentInput?.agentId === project.team.manager.id && state.agentInput.state === "delivered" && state.agentInput.delivery === "steered") {
            causativeMessageIds.add(state.sourceId); steeredHumanMessageIds.push(state.sourceId);
          }
        }
      }
      const eligibleMessages = channel.messages
        .filter(message => message.managerReplyDraft === undefined && message.tombstone === undefined)
        .filter(message => {
          const delivery = inputDeliveryStates.get(message.messageId);
          if (delivery?.state === "cancelled") return false;
          const causative = causativeMessageIds.has(message.messageId);
          if (delivery?.state === "failed") return causative && delivery.delivery !== "steered";
          return delivery === undefined || delivery.state === "delivered" || causative;
        })
        .filter(
          (message) =>
            (message.body !== undefined ||
              (message.attachments?.length ?? 0) > 0) &&
            !isInternalProjectRoomAuthor(message.authorId) &&
            (
              message.authorKind === "human" ||
              (message.authorId === project.team.manager?.id &&
                message.publicProcessNote === undefined && message.tombstone === undefined && !message.managerConsultantResponses?.length) ||
              (
                message.consultantUpdate !== undefined &&
                message.consultantUpdate.kind !== "progress"
              )
            ),
        );
      // Both sessions need visible replies/checklists to interpret shorthand confirmations such as "1 and 3 are done".
      // Their persistent runtimes deduplicate message IDs. Hidden delivery checkpoints are never conversation facts.
      // Causative inputs cannot age out of a fresh continuation. They consume the ordinary history allowance first;
      // an active turn with more inputs keeps them for the existing context admission rather than silently dropping a request.
      const causativeHumanCount = sessionKind === "human"
        ? eligibleMessages.filter(message => message.authorKind === "human" && causativeMessageIds.has(message.messageId)).length : 0;
      const historyAllowance = Math.max(0, limits.value("agentConversationMessages") - causativeHumanCount);
      const recentHumanMessages = historyAllowance === 0 ? [] : eligibleMessages
        .filter(({ authorKind }) => authorKind === "human")
        .filter(({ messageId }) => sessionKind !== "human" || !causativeMessageIds.has(messageId)).slice(-historyAllowance);
      const selectedIds = new Set([
        ...recentHumanMessages.map(({ messageId }) => messageId),
        ...(historyAllowance === 0 ? [] : eligibleMessages.filter(message => message.authorId === project.team.manager?.id)
          .slice(-historyAllowance).map(({ messageId }) => messageId)),
        ...causativeMessageIds,
      ]);
      const selectedMessages = eligibleMessages.filter(({ messageId }) =>
        selectedIds.has(messageId)
      );
      const conversation = selectedMessages
        .map((message) => {
          // ADR-323: a reply names what it answers, such as the Agent's question, which this window leaves out.
          const original = message.replyToMessageId === undefined ? undefined : channel.messages.find(({ messageId, tombstone }) =>
            messageId === message.replyToMessageId && tombstone === undefined);
          return {
            messageId: message.messageId,
            authorId: message.authorId,
            authorKind: message.authorKind,
            content: message.body?.slice(0, 4_000) ?? "",
            ...(original?.body === undefined ? {} : { replyTo: { messageId: original.messageId, excerpt: original.body.slice(0, limits.value("replyExcerptCharacters")) } }),
            // ADR-360 step 2: what the human had in view in Design mode when they wrote.
            ...(message.design === undefined || message.tombstone !== undefined ? {} : { design: projectDesignFocusForAgent(message.design) }),
            // ADR-498: the running app's page the human had in the Preview, and the element they pointed at in it.
            ...(message.preview === undefined || message.tombstone !== undefined ? {} : { preview: projectPreviewFocusForAgent(message.preview) }),
            ...(message.attachments === undefined
              ? {}
              : { attachments: message.attachments }),
          };
        });
      const availableAttachments = conversation.flatMap(
        ({ attachments }) => attachments ?? [],
      ) as ProjectInputAttachmentReference[];
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "MANAGER_TURN_STARTED",
        subsystem: "collaboration",
        stage: "managerDecision",
        operationId,
        correlationId,
      });
      const recoveryFailures: { commandId: string; reasonCode: string }[] = [];
      const recoveredPlans =
        sessionKind === "human" ? [] : await managerJiraCommands?.reconcilePendingPlans({
          tenantId: TENANT_ID,
          projectId: project.id,
          authority: managerJiraAuthority(project, input.sourceMessageId),
          onFailure: async failure => {
            const reasonCode = safeReasonCode(failure.error);
            recoveryFailures.push({ commandId: failure.commandId, reasonCode });
            const receipt = await managerAttention.recordCommandReceipt({ sourceId: failure.commandId,
              clientRef: `recovery:${failure.version}:${reasonCode}`, action: "planMaterialize",
              workItemId: failure.commandId, expectedVersion: failure.version,
              status: "rejected", reasonCode, reason: reasonCode },
              managerAttentionAuthority(project.id, failure.sourceMessageId));
            await managerAttention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" },
              managerAttentionAuthority(project.id, receipt.receiptId));
            observedRecoveryReceiptIds.push(receipt.receiptId);
            await recordDiagnostic(options.diagnostics, { severity: "error", code: "MANAGER_PLAN_RECOVERY_FAILED",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id,
              operationId: failure.commandId, correlationId, reasonCode });
          },
        }) ?? [];
      // Prepare once, after recovery. Normal turns never scan output folders or repository candidates.
      projectContext = sessionKind === "human" ? await managerHumanContext(input.projectId)
        : await managerProjectContext(input.projectId, true, undefined, true);
      const interruptedTask = refreshingTeamContext ? effectiveSource?.workActivationFailure?.workItemId ??
        effectiveSource?.consultantResponseFailure?.workItemId ?? effectiveSource?.consultantUpdate?.workItemId ??
        mergeConflictReceipt?.workItemId : undefined;
      if (recoveryFailures.length > 0) projectContext = { ...projectContext, recoveryFailures };
      const recoveredCurrent = recoveredPlans.find(
        ({ sourceMessageId }) => sourceMessageId === input.sourceMessageId,
      );
      for (const recovered of recoveredPlans) {
        if (!recovered.sourceMessageId.startsWith("manager-mcp:")) await publishManagerReply({ project,
          sourceMessageId: recovered.sourceMessageId, content: recovered.reply, recovered: true,
          ...(managerTurns?.supportsConcurrentSessions !== true ? {} : { fence: { afterConversationMessageId: preparedConversationMessageId } }) });
        for (const activation of recovered.activations) {
          queueManagerActivation({
            project,
            sourceMessageId: recovered.sourceMessageId,
            activation,
          });
        }
      }
      if (recoveredCurrent !== undefined) {
        if (effectiveSource?.consultantUpdate?.kind === "submission") {
          groupedAttentionSourceIds = sourceAttention?.reviewCoverage?.sources.map(({ sourceId }) => sourceId) ?? [];
        }
        await consumeTurnAttention();
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "MANAGER_HIERARCHY_COMMAND_RECOVERED",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId,
          correlationId,
        });
        return;
      }
      const committedResponseMessageId = channelMessageIdForIdempotencyKey(
        `manager-turn:${input.sourceMessageId}:reply`,
      );
      const committedResponse = channel.messages.find(
        ({ messageId, authorId }) =>
          messageId === committedResponseMessageId &&
          authorId === project.team.manager?.id,
      );
      if (committedResponse !== undefined) {
        if (committedResponse.managerReplyDraft !== undefined) await ensureReplyReconciliation(project, committedResponse.managerReplyDraft);
        // ADR-447: today's pending siblings may include a newer result. Only the original prepared review's exact
        // coverage may be consumed while recovering its reply; older replies without coverage settle their source alone.
        if (effectiveSource?.consultantUpdate?.kind === "submission") {
          groupedAttentionSourceIds = sourceAttention?.reviewCoverage?.sources.map(({ sourceId }) => sourceId) ?? [];
        }
        for (
          const response of
            committedResponse.managerConsultantResponses ?? []
        ) {
          queueManagerConsultantResponse({
            project,
            sourceMessageId: input.sourceMessageId,
            responseMessageId: committedResponse.messageId,
            content: committedResponse.body ?? "",
            response,
          });
        }
        await consumeTurnAttention();
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "MANAGER_COMMITTED_RESPONSE_RECOVERED",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId,
          correlationId,
          counters: {
            consultantResponses:
              committedResponse.managerConsultantResponses?.length ?? 0,
          },
        });
        return;
      }
      const manager = project.team.manager;
      const assignment = projectLeadAssignment(project);
      if (manager === undefined || assignment === undefined) {
        throw new Error("PROJECT_RUNTIME_MANAGER_MISSING");
      }
      const turnQuery = conversation.findLast(message => causativeMessageIds.has(message.messageId) && message.authorId !== manager.id)?.content;
      const memoryQuery = turnQuery ?? conversation.findLast(message => message.authorKind === "human")?.content ?? "";
      // Give the actual trigger and its grouped notices priority over other pending work. Reuse this turn's typed snapshot.
      const wakeSources = sessionKind === "human" ? [] : [...new Set([effectiveSource?.sourceId ?? input.sourceMessageId,
        ...groupedAttentionSourceIds])].flatMap(id => {
        const notice = attentionBySource.get(id);
        return notice ? [notice] : [];
      });
      const overview = managerContextOverview(projectContext, { projectId: project.id, name: project.name,
        revision: project.revision, manager, consultants: project.team.consultants }, memoryQuery, limits, turnQuery ?? "",
        conversation.some(message => message.design !== undefined && causativeMessageIds.has(message.messageId)), wakeSources);
      // ADR-382/447: terminal ACK precedes settlement's attention append. A review may already show an exact sibling
      // result whose notification has not arrived. Reconcile only shown versions/latest submission IDs from committed
      // typed source messages, so its later delivery remains consumed instead of starting the same review again.
      const shownReviewItems = projectContext.jira.items.filter(item => reviewWorkItemIds.includes(item.id) &&
        overview.awaitingReview?.some(shown => shown.id === item.id && shown.version === item.version));
      const reviewSources: import("../../application/manager-attention-service.js").ManagerReviewCoverage["sources"][number][] = [];
      if (shownReviewItems.length > 0) {
        const reviewChannel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
          tenantId: TENANT_ID, projectId: project.id, actorId: manager.id, actorKind: "agent", correlationId, classification: ["internal"] });
        for (const item of shownReviewItems) {
          const submissionId = item.submissions.at(-1)?.id;
          const message = submissionId === undefined ? undefined : reviewChannel?.messages.findLast(candidate =>
            candidate.tombstone === undefined && candidate.consultantUpdate?.kind === "submission" &&
            candidate.consultantUpdate.workItemId === item.id && candidate.consultantUpdate.submissionId === submissionId);
          if (message?.consultantUpdate === undefined) continue;
          const update = message.consultantUpdate;
          await managerAttention.reconcilePending({ sourceId: message.messageId, sourceKind: "consultantUpdate", consultantUpdate: {
            authorId: message.authorId, workItemId: item.id, kind: "submission", summary: update.summary,
            artifactRefs: [...(update.artifactRefs ?? [])], checkRefs: [...(update.checkRefs ?? [])],
            evidenceRefs: [...(update.evidenceRefs ?? [])], risks: [...(update.risks ?? [])], committedAt: message.committedAt,
          } }, managerAttentionAuthority(project.id, message.messageId));
          reviewSources.push({ sourceId: message.messageId, workItemId: item.id, workItemVersion: item.version, submissionId: submissionId! });
        }
      }
      if (reviewWorkItemIds.length > 0) groupedAttentionSourceIds = reviewSources.map(({ sourceId }) => sourceId);
      // ADR-395: the subagents' questions and blockers this one turn answers, when it covers more than the one that woke it.
      const groupedUpdateIds = subagentUpdateIds.filter(id => conversation.some(message => message.messageId === id));
      const continuity = { ...overview,
        contextScope: "Current ledger overview. Files, Git candidates and full evidence are available on request; omitted data is not absent.",
        ...(refreshingTeamContext ? { contextRefresh: {
          sourceId: addressedManagerFailure!.sourceMessageId,
          ...(interruptedTask === undefined ? {} : { workItemId: interruptedTask }),
          ...(effectiveSource?.workActivationFailure === undefined ? {} : { previousFailure: effectiveSource.workActivationFailure.reasonCode }),
          instruction: "The team was saved during the previous turn. Continue the same request with current authority. If a Task is named, inspect that exact Task and continue its recovery from saved work. Check current state and command receipts before issuing a write. Use the original requestId to reconcile a command whose outcome is unknown.",
        } } : {}),
        ...(handoff === undefined ? {} : { humanRequest: handoff }),
        // ADR-397: the rule for answering them is a standing Agent instruction; the overview names the messages.
        ...(groupedUpdateIds.length < 2 ? {} : { subagentUpdates: { messageIds: groupedUpdateIds } }),
        ...(sessionKind !== "human" ? {} : {
          ...(steeredHumanMessageIds.length === 0 ? {} : { steeredHumanInputs: {
            messageIds: steeredHumanMessageIds.filter(id => conversation.some(message => message.messageId === id)),
            instruction: "These confirmed human messages joined this conversation's stopped or current turn. Their messageId and words are in CONVERSATION even outside recent chat. Answer them; for each request requiring project actions, use forward_to_project with its messageId and a stable requestId. Check receipts before repeating an uncertain command. This context grants no additional authority.",
          } }),
          projectActivity: managerTurnOwner.activity(project.id, "project") ?? null,
        }) };
      const contextContent = JSON.stringify({
        conversation,
        projectContext: continuity,
        ...(replyInput === undefined ? {} : { replyReconciliation: replyInput }),
      });
      const contextContentHash = createHash("sha256")
        .update(contextContent, "utf8")
        .digest("hex");
      const contextCandidates: readonly ContextCandidate[] = [{
        tenantId: TENANT_ID,
        projectId: project.id,
        recordId: `manager-turn-context:${input.sourceMessageId}`,
        version: 1,
        content: contextContent,
        contentHash: contextContentHash,
        provenanceRef: input.sourceMessageId,
        classification: "internal",
        epistemicState: "verified",
        freshness: now(),
        itemKind: "turnContext",
      }, ...bindProjectMemoryCandidates({ tenantId: TENANT_ID, projectId: project.id,
        memory: "knowledge" in continuity ? continuity.knowledge.memory : [] })];
      const invalidationPosition = await contextInvalidationPosition({
        tenantId: TENANT_ID,
        projectId: project.id,
      });
      // Sign the exact context and authority generations used by this turn before invoking its selected runtime.
      const preparedManagerContext = await contextReceipts.prepare(
        {
          query: {
            tenantId: TENANT_ID,
            projectId: project.id,
            runId: `project-manager:${project.id}`,
            workItemId: input.sourceMessageId,
            logicalAgentId: manager.id,
            attemptId: projectLeadAttemptId(project),
            turnId: input.sourceMessageId,
            purpose: "projectLeadManagerTurn",
            destination: manager.runtimeKind ?? "manager-runtime",
            operation: "managerTurnDecision",
            runFeedPosition: projectContext.jira.asOfPosition,
            assignmentVersion: assignment.assignmentGeneration,
            responsibilityVersion: assignment.responsibilityGeneration,
            grantVersion: assignment.grantGeneration,
            membershipVersion: channel.version,
            policyVersion: "policy:local-development:v1",
            destinationCapabilityVersion: "manager-turn-v1",
            compilerVersion: continuity.compilerVersion,
            rankingVersion: "context-ranking-v1",
            rendererVersion: "context-renderer-v1",
            tokenCounterVersion: "context-token-counter-v1",
            adapterVersion: "manager-turn-adapter-v1",
            invalidationPosition,
            currentInvalidationPosition: invalidationPosition,
            maxResults: contextCandidates.length,
            maxTokens: exactContextCandidateTokens(contextCandidates),
            createdAt: now(),
          },
          candidates: contextCandidates,
          turn: {
            bindingGeneration: project.revision,
            logicalAgentId: assignment.logicalAgentId,
            assignmentId: assignment.assignmentId,
            assignmentGeneration: assignment.assignmentGeneration,
            responsibilityAssignmentId:
              assignment.responsibilityAssignmentId,
            responsibilityGeneration: assignment.responsibilityGeneration,
            grantGeneration: assignment.grantGeneration,
            attemptId: projectLeadAttemptId(project),
          },
          idempotencyKey: `manager-context:${uuidv5(
            `${project.id}\0${input.sourceMessageId}\0${contextContentHash}`,
            uuidv5.URL,
          )}`,
        },
        {
          tenantId: TENANT_ID,
          projectId: project.id,
          actor: {
            kind: "agent",
            id: manager.id,
            agentAttemptId: projectLeadAttemptId(project),
            executorId: "executor:manager-turn",
          },
          correlationId,
          classification: ["internal"],
          permissions: ["projectLead:dispatch"],
        },
      );
      const managerRequest = {
        projectId: input.projectId,
        sourceMessageId: input.sourceMessageId,
        contextReceiptId: preparedManagerContext.turn.contextReceiptId,
        contextReceiptHash: preparedManagerContext.turn.contextReceiptHash,
        trigger: replyInput === undefined ? input.trigger : "replyReconciliation",
        sessionKind,
        ...(replyInput === undefined ? {} : { replyReconciliation: replyInput }),
        ...(sourceConversationMessageId === undefined ? {} : { sourceConversationMessageId }),
        ...(answersHuman ? { answersHuman } : {}),
        // ADR-379: a stopped wake-up that took the human's steered message continues its own work and answers them.
        // ADR-393: a forwarded request is the human's own request, not a steer into other work.
        ...(answersHuman && input.trigger !== "humanMessage" && effectiveSource?.sourceKind !== "humanMessage" &&
          effectiveSource?.projectHandoff === undefined && replyInput === undefined ? { humanSteered: true } : {}),
        conversation,
        projectContext,
        preparedMcpOverview: JSON.stringify(continuity),
      } as const;
      if (reviewWorkItemIds.length > 0 && effectiveSource?.consultantUpdate?.kind === "submission") {
        const shownCoverage = {
          contextReceiptId: preparedManagerContext.turn.contextReceiptId, contextReceiptHash: preparedManagerContext.turn.contextReceiptHash,
          sources: reviewSources,
        };
        const coverage = await managerAttention.recordReviewCoverage(input.sourceMessageId, shownCoverage,
          managerAttentionAuthority(project.id, input.sourceMessageId));
        if (coverage.status === "consumed" && input.trigger !== "reconciliation") return;
        preparedReviewCoverage = shownCoverage;
      }
      if (await managerProjectAfterTeamSave() !== undefined) throw new Error(managerContextRefreshReason);
      if (sourceConversationMessageId === undefined) await humanAgentInputs.dispatching(input.projectId, input.sourceMessageId);
      // ADR-393: while the human session's turn runs, forward_to_project reads what it already loaded.
      const snapshotKey = humanTurnSnapshotKey(input.projectId, input.sourceMessageId);
      const snapshot = sessionKind !== "human" ? undefined
        : { attention: attentionBySource, messages: new Map(channel.messages.map(message => [message.messageId, message] as const)) };
      if (snapshot !== undefined) humanTurnSnapshots.set(snapshotKey, snapshot);
      const decision = await managerTurns.decide(managerRequest, { onInputDelivered: (sourceId = input.sourceMessageId, delivery = "prompt", identity) => {
        // ADR-379: a human message steered into this turn makes its reply the human's answer, and its failure keeps their place.
        if (delivery === "steered") {
          answersHuman = true;
          managerTurnOwner.humanJoined(input.projectId, input.sourceMessageId);
        }
        return humanAgentInputs.delivered(input.projectId, sourceId, delivery, identity);
      } }).finally(() => { if (snapshot !== undefined && humanTurnSnapshots.get(snapshotKey) === snapshot) humanTurnSnapshots.delete(snapshotKey); });
      if (await managerProjectAfterTeamSave() !== undefined) throw new Error(managerContextRefreshReason);
      if (sourceConversationMessageId === undefined) await humanAgentInputs.delivered(input.projectId, humanInputSourceId);
      assertManagerDecisionResponseCompatibility(decision);
      if (sessionKind === "human" && (decision.kind !== "conversation" && decision.kind !== "statusAnswer"
          || (decision.memoryWrites?.length ?? 0) > 0 || (decision.consultantResponses?.length ?? 0) > 0)) {
        throw managerToolFailure("MANAGER_HUMAN_SESSION_READ_ONLY", 403);
      }
      const statusAnswer = decision.kind === "statusAnswer"
        ? resolveManagerStatusAnswer(decision, projectContext)
        : undefined;
      for (const response of decision.consultantResponses ?? []) {
        await validateManagerConsultantResponse({
          project,
          sourceMessageId: input.sourceMessageId,
          response,
        });
      }
      if (decision.kind !== "conversation" && decision.kind !== "statusAnswer") {
        const intentMessageId = channelMessageIdForIdempotencyKey(
          `manager-turn:${input.sourceMessageId}:intent`,
        );
        if (
          !channel.messages.some(
            ({ messageId, authorId }) =>
              messageId === intentMessageId &&
              authorId === project.team.manager?.id,
          )
        ) {
          await postManagerResponse(
            project,
            input.sourceMessageId,
            decision.intent,
            undefined,
            "intent",
          );
        }
      }
      const plan =
        decision.kind === "projectWork"
          ? await managerJiraCommands?.persistPlan({
              tenantId: TENANT_ID,
              projectId: project.id,
              sourceMessageId: input.sourceMessageId,
              managerId: project.team.manager.id,
              decision,
              authority: managerJiraAuthority(project, input.sourceMessageId),
              attachments: new Map(
                availableAttachments.map((attachment) => [
                  attachment.attachmentId,
                  attachment,
                ]),
              ),
            })
          : undefined;
      if (
        decision.kind === "projectWork" &&
        plan === undefined
      ) {
        throw new Error("MANAGER_JIRA_EXECUTOR_UNAVAILABLE");
      }
      const structuredCommandReceipts: ManagerCommandReceipt[] = [];

      /** Persist structured-action coordinates and retain the receipt for post-command attention decisions. */
      const recordStructuredCommandReceipt = async (receipt: {
        readonly clientRef: string;
        readonly action: ManagerCommandReceipt["action"];
        readonly targetId: string;
        readonly status?: "committed" | "rejected";
        readonly expectedVersion: number;
        readonly currentVersion?: number;
        readonly currentLifecycle?: string;
        readonly reasonCode?: string;
      }): Promise<void> => {
        structuredCommandReceipts.push(
          await managerAttention.recordCommandReceipt(
            {
              sourceId: input.sourceMessageId,
              clientRef: receipt.clientRef,
              action: receipt.action,
              workItemId: receipt.targetId,
              status: receipt.status ?? "committed",
              expectedVersion: receipt.expectedVersion,
              ...(receipt.currentVersion === undefined
                ? {}
                : { currentVersion: receipt.currentVersion }),
              ...(receipt.currentLifecycle === undefined
                ? {}
                : { currentLifecycle: receipt.currentLifecycle }),
              ...(receipt.reasonCode === undefined
                ? {}
                : { reasonCode: receipt.reasonCode }),
              reason: decision.kind === "conversation"
                ? decision.reply
                : decision.kind === "statusAnswer"
                  ? "SERVER_RENDERED_STATUS_ANSWER"
                  : decision.intent,
            },
            {
              tenantId: TENANT_ID,
              projectId: project.id,
              actor: {
                kind: "agent",
                id: manager.id,
                agentAttemptId:
                  `attempt:manager-turn:${input.sourceMessageId}`,
                executorId: "executor:manager-turn",
              },
              correlationId:
                `correlation:manager-command:${input.sourceMessageId}:${receipt.clientRef}`,
              classification: ["internal"],
            },
          ),
        );
      };
      if (decision.kind === "jiraActions") {
        const receipts = await applyManagerJiraActions(
          project,
          input.sourceMessageId,
          decision.actions,
        );
        const rejected = receipts.filter(({ status }) => status === "rejected");
        if (rejected.length > 0) {
          for (const receipt of rejected) {
            await managerAttention.recordPending(
              {
                sourceId: receipt.receiptId,
                sourceKind: "commandReceipt",
              },
              managerAttentionAuthority(project.id, receipt.receiptId),
            );
            queueManagerDrivenTurn?.({
              projectId: project.id,
              sourceMessageId: receipt.receiptId,
              content: "",
              trigger: "commandReceipt",
            });
          }
          await consumeTurnAttention();
          await recordDiagnostic(options.diagnostics, {
            severity: "warning",
            code: "MANAGER_JIRA_ACTIONS_REQUIRE_RECONCILIATION",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId,
            correlationId,
            counters: { rejected: rejected.length },
            retryable: true,
          });
          return;
        }
        for (const receipt of receipts) {
          await queueCommittedManagerReceipt(
            project.id,
            receipt,
            "managerDecision",
          );
        }
      }
      if (decision.kind === "outputActions") {
        for (const action of decision.actions) {
          try {
            if (projectOutputs === undefined) throw new Error("PROJECT_OUTPUT_STORE_UNAVAILABLE");
            const result = await projectOutputs.promote({ tenantId: TENANT_ID, projectId: project.id,
              projectLeadId: project.team.manager.id,
              actor: managerJiraAuthority(project, input.sourceMessageId).actor, correlationId,
              idempotencyKey: `manager-turn:${input.sourceMessageId}:${action.clientRef}`, command: action,
              assertCurrent: () => requireCurrentOutputAuthority(project) });
            await recordStructuredCommandReceipt({ clientRef: action.clientRef, action: "outputPromote", targetId: action.workItemId,
              expectedVersion: action.expectedOutputVersion, currentVersion: result.version });
          } catch (error) {
            await recordStructuredCommandReceipt({ clientRef: action.clientRef, action: "outputPromote", targetId: action.workItemId,
              expectedVersion: action.expectedOutputVersion, status: "rejected", reasonCode: safeReasonCode(error) });
            break;
          }
        }
      }
      if (decision.kind === "requirementActions") {
        for (const action of decision.actions) {
          try {
            const [result] = await managerRequirementCommands.apply({
              projectId: project.id,
              sourceMessageId: input.sourceMessageId,
              contextReceiptId: preparedManagerContext.turn.contextReceiptId,
              actions: [action],
              committedMessageIds: new Set(
                channel.messages.map(({ messageId }) => messageId),
              ),
              authority: managerRequirementAuthority(
                project,
                input.sourceMessageId,
              ),
            });
            if (result === undefined) {
              throw new Error("MANAGER_REQUIREMENT_RECEIPT_COORDINATES_MISSING");
            }
            await recordStructuredCommandReceipt({
              clientRef: result.clientRef,
              action: result.action === "create"
                ? "requirementCreate"
                : result.action === "revise"
                  ? "requirementRevise"
                  : result.action === "propose"
                    ? "requirementPropose"
                    : "requirementWithdraw",
              targetId: result.requirementSetId,
              expectedVersion: result.expectedVersion,
              currentVersion: result.currentVersion,
            });
          } catch (error) {
            const targetId = action.action === "create"
              ? `requirement-pending:${action.clientRef}`
              : action.requirementSetId;
            const current = action.action === "create"
              ? undefined
              : await requirementSetService.load(TENANT_ID, targetId)
                .catch(() => undefined);
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: action.action === "create"
                ? "requirementCreate"
                : action.action === "revise"
                  ? "requirementRevise"
                  : action.action === "propose"
                    ? "requirementPropose"
                    : "requirementWithdraw",
              targetId,
              status: "rejected",
              expectedVersion: action.action === "create"
                ? 0
                : action.expectedVersion,
              ...(current === undefined ? {} : { currentVersion: current.version }),
              reasonCode: safeReasonCode(error),
            });
            break;
          }
        }
        await reconcileRequirementApprovals(project, true).catch(async (error) => {
          await recordDiagnostic(options.diagnostics, {
            severity: "error",
            code: "REQUIREMENT_APPROVAL_RECONCILIATION_FAILED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId: input.sourceMessageId,
            correlationId,
            reasonCode: safeReasonCode(error),
            retryable: true,
          });
        });
      }
      if (decision.kind === "planActions") {
        const proposalActions = decision.actions.filter(
          (action): action is Exclude<
            ManagerPlanAction,
            { readonly action: "materialize" }
          > => action.action !== "materialize",
        );
        for (const action of proposalActions) {
          try {
            const [result] = await managerPlanCommands.apply({
              projectId: project.id,
              sourceMessageId: input.sourceMessageId,
              contextReceiptId: preparedManagerContext.turn.contextReceiptId,
              actions: [action],
              // ADR-290/356: while subagents do the work the Agent cannot name its own profile in the plans it authors.
              eligibleAgentIds: agentAssignableProfileIds(project.team),
              authority: managerPlanAuthority(project, input.sourceMessageId),
            });
            if (result === undefined) {
              throw new Error("MANAGER_PLAN_RECEIPT_COORDINATES_MISSING");
            }
            await recordStructuredCommandReceipt({
              clientRef: result.clientRef,
              action: result.action === "propose"
                ? "planPropose"
                : "planRevise",
              targetId: result.planId,
              expectedVersion: result.expectedVersion,
              currentVersion: result.currentVersion,
            });
          } catch (error) {
            const targetId = action.action === "propose"
              ? `plan-pending:${action.clientRef}`
              : action.planId;
            const current = action.action === "propose"
              ? undefined
              : await planVersionService.load(TENANT_ID, targetId)
                .catch(() => undefined);
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: action.action === "propose" ? "planPropose" : "planRevise",
              targetId,
              status: "rejected",
              expectedVersion: action.action === "propose"
                ? 0
                : action.expectedVersion,
              ...(current === undefined ? {} : { currentVersion: current.version }),
              reasonCode: safeReasonCode(error),
            });
            break;
          }
        }
      }
      const acceptedPlanResults: ManagerJiraPlanResult[] = [];
      if (decision.kind === "planActions") {
        for (const action of decision.actions) {
          if (action.action !== "materialize") continue;
          try {
            if (managerAcceptedPlanCommands === undefined) {
              throw new Error("MANAGER_JIRA_EXECUTOR_UNAVAILABLE");
            }
            const results = await managerAcceptedPlanCommands.apply({
              projectId: project.id,
              sourceMessageId: input.sourceMessageId,
              managerId: project.team.manager.id,
              reply: decision.reply,
              actions: [action],
              // ADR-290/356: while subagents do the work the Agent cannot name its own profile in the plans it authors.
              eligibleAgentIds: agentAssignableProfileIds(project.team),
              authority: managerJiraAuthority(project, input.sourceMessageId),
            });
            acceptedPlanResults.push(...results);
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: "planMaterialize",
              targetId: action.planId,
              expectedVersion: action.expectedVersion,
              currentVersion: action.expectedVersion,
            });
          } catch (error) {
            const current = await planVersionService.load(
              TENANT_ID,
              action.planId,
            ).catch(() => undefined);
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: "planMaterialize",
              targetId: action.planId,
              status: "rejected",
              expectedVersion: action.expectedVersion,
              ...(current === undefined ? {} : { currentVersion: current.version }),
              reasonCode: safeReasonCode(error),
            });
            break;
          }
        }
      }
      const consultationActivations: ManagerConsultationActivation[] = [];
      if (decision.kind === "consultationActions") {
        // Preflight the batch before a preceding one-shot action can commit.
        const retiredStudio = decision.actions.find(({ action }) => action === "startPlanningStudio");
        if (retiredStudio !== undefined) {
          await recordStructuredCommandReceipt({
            clientRef: retiredStudio.clientRef,
            action: "planningStudioStart",
            targetId: `consultation-pending:${retiredStudio.clientRef}`,
            status: "rejected",
            expectedVersion: 0,
            reasonCode: "MANAGER_PLANNING_STUDIO_RETIRED",
          });
        } else for (const action of decision.actions) {
          try {
            const activations = await managerConsultationCommands.apply({
              projectId: project.id,
              projectRevision: project.revision,
              sourceMessageId: input.sourceMessageId,
              contextReceiptId: preparedManagerContext.turn.contextReceiptId,
              actions: [action],
              consultants: project.team.consultants,
              requirementSets: projectContext.requirementSets,
              createdAt: now(),
              authority: managerConsultationAuthority(
                project,
                input.sourceMessageId,
              ),
            });
            const consultationId = activations[0]?.consultationId;
            if (consultationId === undefined) {
              throw new Error("MANAGER_CONSULTATION_RECEIPT_COORDINATES_MISSING");
            }
            consultationActivations.push(...activations);
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: action.action === "startConsultation"
                ? "consultationStart"
                : "planningStudioStart",
              targetId: consultationId,
              expectedVersion: 0,
              currentVersion: 1,
            });
          } catch (error) {
            await recordStructuredCommandReceipt({
              clientRef: action.clientRef,
              action: action.action === "startConsultation"
                ? "consultationStart"
                : "planningStudioStart",
              targetId: `consultation-pending:${action.clientRef}`,
              status: "rejected",
              expectedVersion: 0,
              reasonCode: safeReasonCode(error),
            });
            break;
          }
        }
      }
      // A legacy structured decision may arrive after the user switches the memory provider.
      // Its note has the built-in schema. Return a receipt instead of saving locally or translating the note into an external write.
      if (decision.memoryWrites?.length && await externalMemoryProvider(correlationId) !== undefined) {
        for (const write of decision.memoryWrites) {
          await recordStructuredCommandReceipt({ action: "memoryWrite", clientRef: `memory:${write.key}`, targetId: write.key,
            expectedVersion: write.expectedHeadVersion ?? 0, status: "rejected", reasonCode: "MCP_MEMORY_PROVIDER_SELECTED" });
        }
      }
      const rejectedStructuredReceipts = structuredCommandReceipts.filter(
        ({ status }) => status === "rejected",
      );
      if (rejectedStructuredReceipts.length > 0) {
        for (const receipt of structuredCommandReceipts) {
          await queueCommittedManagerReceipt(
            project.id,
            receipt,
            "managerDecision",
          );
        }
        await consumeTurnAttention();
        await recordDiagnostic(options.diagnostics, {
          severity: "warning",
          code: "MANAGER_STRUCTURED_ACTIONS_REQUIRE_RECONCILIATION",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId,
          correlationId,
          counters: { rejected: rejectedStructuredReceipts.length },
          retryable: true,
        });
        return;
      }
      for (const memoryWrite of decision.memoryWrites ?? []) {
        const recordId = `memory:${createHash("sha256")
          .update(`${project.id}\0${memoryWrite.key}`, "utf8")
          .digest("hex").slice(0, 48)}`;
        await collaboration.writeAgentMemory({
          recordId,
          agentKey: memoryWrite.key,
          provenance: {
            sourceKind: "derived",
            sourceRef: preparedManagerContext.turn.contextReceiptId,
            attemptId: projectLeadAttemptId(project),
            contextManifestId: preparedManagerContext.turn.contextReceiptId,
            derivedFrom: [input.sourceMessageId],
          },
          content: memoryWrite.content,
          ...(memoryWrite.expectedHeadVersion === undefined
            ? {}
            : { expectedHeadVersion: memoryWrite.expectedHeadVersion }),
          idempotencyKey: `manager-memory:${uuidv5(
            `${project.id}\0${input.sourceMessageId}\0${memoryWrite.key}\0${memoryWrite.content}\0${memoryWrite.expectedHeadVersion ?? 0}`,
            uuidv5.URL,
          )}`,
        }, {
          tenantId: TENANT_ID,
          projectId: project.id,
          actorId: manager.id,
          actorKind: "agent",
          correlationId: `correlation:manager-memory:${input.sourceMessageId}:${memoryWrite.key}`,
          classification: ["internal"],
          ...agentRuntimeAttribution(manager),
        });
      }
      // Recheck owners after preceding effects, then bind delivered replies to the resulting Task versions.
      const committedConsultantResponses = await Promise.all(
        (decision.consultantResponses ?? []).map(async (response) => {
          const currentWorkItem = await validateManagerConsultantResponse({
            project,
            sourceMessageId: input.sourceMessageId,
            response,
            requireExpectedVersion: false,
          });
          return {
            ...response,
            expectedVersion: currentWorkItem.version,
          };
        }),
      );
      const responseContent = statusAnswer === undefined
        ? managerResponseContent(project, decision)
        : renderManagerStatusAnswer(statusAnswer, projectContext.jira);
      // ADR-326: a finished Task's check-in is the Agent's work note in Activity; the human hears outcomes when the request ends.
      // ADR-379: a check-in that took the human's steered message answers them in chat.
      const workNote = effectiveSource?.sourceKind === "taskSettled" && !answersHuman && committedConsultantResponses.length === 0 &&
        statusAnswer === undefined && responseContent.trim().length > 0 && responseContent.length <= MAX_PUBLIC_PROCESS_NOTE_CHARS;
      // A reply-only pass can find that the human already heard everything. Consuming its exact attention is the receipt.
      if (replyInput !== undefined && decision.kind === "conversation" && responseContent.trim().length === 0) {
        await consumeTurnAttention();
        await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_REPLY_RECONCILIATION_SILENT",
          subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId });
        return;
      }
      const responseMessageId = await publishManagerReply({ project, sourceMessageId: input.sourceMessageId,
        content: responseContent, consultantResponses: committedConsultantResponses, messageKind: workNote ? "note" : "reply",
        ...(!workNote && (replyInput !== undefined || managerTurns.supportsConcurrentSessions === true && sessionKind === "project")
          ? { fence: { afterConversationMessageId: preparedConversationMessageId } } : {}),
        ...(replyReconciliation === undefined ? {} : { reconciliation: replyReconciliation }),
        statusAnswer: statusAnswer === undefined
          ? undefined
          : {
              contextReceiptId: preparedManagerContext.turn.contextReceiptId,
              contextReceiptHash: preparedManagerContext.turn.contextReceiptHash,
              statusView: statusAnswer.statusView,
              observedClaims: statusAnswer.observedClaims,
              ...(statusAnswer.forecast === undefined
                ? {}
                : { forecast: statusAnswer.forecast }),
            },
      });
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code:
          decision.kind === "conversation"
            ? "MANAGER_CONVERSATION_COMMITTED"
            : decision.kind === "statusAnswer"
              ? "MANAGER_STATUS_ANSWER_COMMITTED"
            : decision.kind === "jiraActions"
              ? "MANAGER_JIRA_ACTIONS_COMMITTED"
              : decision.kind === "outputActions"
                ? "MANAGER_OUTPUT_ACTIONS_COMMITTED"
              : decision.kind === "requirementActions"
                ? "MANAGER_REQUIREMENT_ACTIONS_COMMITTED"
                : decision.kind === "planActions"
                  ? "MANAGER_PLAN_ACTIONS_COMMITTED"
                : decision.kind === "consultationActions"
                    ? "MANAGER_CONSULTATION_ACTIONS_COMMITTED"
                    : "MANAGER_PROJECT_WORK_COMMITTED",
        subsystem: "collaboration",
        stage: "managerDecision",
        operationId,
        correlationId,
      });
      for (const activation of plan?.activations ?? []) {
        queueManagerActivation({
          project,
          sourceMessageId: input.sourceMessageId,
          activation,
        });
      }
      for (const result of acceptedPlanResults ?? []) {
        for (const activation of result.activations) {
          queueManagerActivation({
            project,
            sourceMessageId: input.sourceMessageId,
            activation,
          });
        }
      }
      for (const activation of consultationActivations) {
        queueConsultationActivation(project, activation);
      }
      for (const receipt of structuredCommandReceipts) {
        await queueCommittedManagerReceipt(
          project.id,
          receipt,
          "managerDecision",
        );
      }
      for (const response of committedConsultantResponses) {
        queueManagerConsultantResponse({
          project,
          sourceMessageId: input.sourceMessageId,
          responseMessageId,
          content: responseContent,
          response,
        });
      }
      await consumeTurnAttention();
      if (latestJourneyMode(channel.messages) === "oneShot") scheduleOneShotCheck(project, input.sourceMessageId);
      // Legacy Lead turns handle every observed failure in one conversation. Dual
      // sessions retire only the addressed source above: an unrelated successful
      // human reply must not drop another message or the coordinator's recovery.
      for (const failure of managerTurns.supportsConcurrentSessions === true ? [] : projectContext.managerTurnFailures) {
        if (failure.reasonCode === managerContextRefreshReason) continue;
        await managerAttention.consume(
          failure.attentionSourceId,
          managerAttentionAuthority(project.id, failure.attentionSourceId),
        );
      }
    } catch (error) {
      const reasonCode = safeReasonCode(error);
      const decisionFeedback = MANAGER_DECISION_FEEDBACK_CODES.has(reasonCode);
      const executionFailure: ExecutionFailure = executionFailureOf(error) ?? { version: 1, cause: reasonCode,
        stage: decisionFeedback ? "reporting" : "execution", effect: decisionFeedback ? "completed" : "uncertain",
        recovery: decisionFeedback || requiresProviderSignIn(reasonCode) ? "none" : "reconcile", identity: {} };
      // Failure attention must be durable before the human source is retired.
      // A failed replacement write leaves the original delivery recoverable.
      const settleFailedInput = () => (executionFailure.effect === "completed"
        ? humanAgentInputs.delivered(input.projectId, humanInputSourceId)
        : humanAgentInputs.failed(input.projectId, humanInputSourceId)).catch(() => undefined);
      // ADR-327: the human sets how many corrections an invalid decision gets (three by default).
      const correctionLimit = limits.value("agentDecisionCorrections");
      const correctableFailure =
        isManagerCorrectableFailureReasonCode(reasonCode);
      const currentFailure = input.trigger === "managerTurnFailure"
        ? projectContext?.managerTurnFailures.find(
            ({ attentionSourceId }) =>
              attentionSourceId === input.sourceMessageId,
          )
        : undefined;
      const addressedCorrectableFailure =
        correctableFailure &&
        (input.trigger !== "managerTurnFailure" || currentFailure !== undefined);
      // ADR-373: the pending failure this turn followed: the one that queued it or, for a Retry or a recovered wake-up,
      // the latest one of the same source. Its count of automatic continuations carries forward, so the cap holds.
      const priorFailure: ManagerTurnFailure | undefined = input.trigger === "managerTurnFailure"
        ? addressedManagerFailure ?? currentFailure ?? (await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id, sourceId: input.sourceMessageId })
          .catch(() => undefined))?.managerTurnFailure
        : (await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId: project.id }).catch(() => []))
          .filter(failure => failure.sourceMessageId === input.sourceMessageId).at(-1);
      // ADR-379: the failure of a wake-up the human waits on says so, so its correction, continuation or Retry answers them.
      const humanWaits: Pick<ManagerTurnFailure, "answersHuman" | "sessionKind"> = { sessionKind, ...(answersHuman || priorFailure?.answersHuman === true ? { answersHuman: true } : {}) };
      // A context/preflight failure may precede the next prepared disclosure. Keep that exact wake-up's retained
      // proof in its successor; only an actual newly prepared review replaces it.
      const retainedReviewCoverage = preparedReviewCoverage ?? priorFailure?.reviewCoverage;
      const failedReview = retainedReviewCoverage === undefined ? {} : { reviewCoverage: retainedReviewCoverage };
      // The stale bridge remains fenced. Continue the original wake-up after activation, with a fresh turn and journal receipts.
      const refreshedProject = /(?:MCP_OUTCOME_UNCERTAIN|USER_CANCELLED|AGENT_EXECUTION_(?:PAUSED|STOPPED))/u.test(reasonCode)
        ? undefined : await managerProjectAfterTeamSave().catch(() => undefined);
      if (refreshedProject !== undefined) {
        const sourceId = managerTurnFailureAttentionSourceId({ projectId: project.id,
          priorSourceId: priorFailure?.attentionSourceId ?? input.sourceMessageId,
          reasonCode: managerContextRefreshReason, correctionAttemptsUsed: priorFailure?.correctionAttemptsUsed ?? 0 });
        const failure: ManagerTurnFailure = {
          attentionSourceId: sourceId, sourceMessageId: priorFailure?.sourceMessageId ?? input.sourceMessageId,
          reasonCode: managerContextRefreshReason, failedAt: now(), continueAt: (options.managerTurnContinuationTiming?.now ?? now)(),
          ...humanWaits, ...failedReview,
          ...(priorFailure?.correctionAttemptsUsed === undefined ? {} : { correctionAttemptsUsed: priorFailure.correctionAttemptsUsed }),
          ...(priorFailure?.continuationAttemptsUsed === undefined ? {} : { continuationAttemptsUsed: priorFailure.continuationAttemptsUsed }),
          executionFailure: { version: 1, cause: managerContextRefreshReason, stage: "execution",
            effect: "uncertain", recovery: "reconcile", identity: {} },
        };
        const pending = await managerAttention.recordPending({ sourceId, sourceKind: "managerTurnFailure", managerTurnFailure: failure },
          managerAttentionAuthority(project.id, sourceId));
        // Activation picks up a saved continuation if it has yet to reach the new revision. Otherwise queue it here.
        const latest = (await loadRegistry()).projects.find(({ id }) => id === project.id);
        if (latest?.team.manager?.id === managerId && activatedProjects.get(project.id) === latest.revision &&
            pending.status === "pending" && pending.managerTurnFailure !== undefined) {
          scheduleManagerTurnContinuation(latest, pending.managerTurnFailure);
        }
        await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
        if (priorFailure !== undefined && priorFailure.attentionSourceId !== input.sourceMessageId) {
          await managerAttention.consume(priorFailure.attentionSourceId, managerAttentionAuthority(project.id, priorFailure.attentionSourceId));
        }
        await recordDiagnostic(options.diagnostics, { severity: "info", code: managerContextRefreshReason, subsystem: "collaboration",
          stage: "managerDecision", projectId: project.id, operationId, correlationId,
          counters: { previousRevision: project.revision, currentRevision: refreshedProject.revision } });
        return;
      }
      const continuationLimit = limits.value("agentTurnRetries");
      const continuationsUsed = priorFailure?.continuationAttemptsUsed ?? 0;
      /** ADR-373: when the wake-up may continue on its own, the next attempt and its time; otherwise the count so far. */
      const continuation = (eligible: boolean): Pick<ManagerTurnFailure, "continuationAttemptsUsed" | "continueAt"> => {
        if (!eligible || continuationsUsed >= continuationLimit) return continuationsUsed > 0 ? { continuationAttemptsUsed: continuationsUsed } : {};
        const attempt = continuationsUsed + 1;
        const at = Date.parse((options.managerTurnContinuationTiming?.now ?? now)()) + managerTurnContinuationDelayMs(attempt);
        return { continuationAttemptsUsed: attempt, continueAt: new Date(at).toISOString() };
      };
      if (addressedCorrectableFailure) {
        const correctionAttemptsUsed = currentFailure === undefined
          ? 0
          : Math.min(
              (currentFailure.correctionAttemptsUsed ?? 0) + 1,
              correctionLimit,
            );
        const causativeSourceMessageId =
          currentFailure?.sourceMessageId ?? input.sourceMessageId;
        const failureDetail = managerTurnDecisionFailureDetail(error);
        // ADR-373: a wake-up's next failure derives from its latest one, so a Retry that fails the same way is recorded too.
        const failureSourceId = managerTurnFailureAttentionSourceId({
          projectId: project.id,
          priorSourceId: priorFailure?.attentionSourceId ?? input.sourceMessageId,
          reasonCode,
          correctionAttemptsUsed,
          ...(failureDetail === undefined ? {} : { failureDetail }),
        });
        // ADR-373: once corrections run out, the same wake-up is decided afresh a little later while retries are left.
        const replay = continuation(correctionAttemptsUsed >= correctionLimit);
        try {
          const failure: ManagerTurnFailure = {
            attentionSourceId: failureSourceId,
            sourceMessageId: causativeSourceMessageId,
            reasonCode,
            ...(failureDetail === undefined ? {} : { failureDetail }),
            correctionAttemptsUsed,
            ...replay,
            ...humanWaits,
            ...failedReview,
            failedAt: now(),
            executionFailure: { ...executionFailure, budget: { owner: "reporting", attemptsUsed: correctionAttemptsUsed, maximumAttempts: correctionLimit } },
          };
          await managerAttention.recordPending(
            {
              sourceId: failureSourceId,
              sourceKind: "managerTurnFailure",
              managerTurnFailure: failure,
            },
            managerAttentionAuthority(project.id, failureSourceId),
          );
          await settleFailedInput();
          await managerAttention.consume(
            input.sourceMessageId,
            managerAttentionAuthority(project.id, input.sourceMessageId),
          );
          // ADR-373: only the latest failure of a wake-up stays pending, so an earlier one never continues after this one.
          if (priorFailure !== undefined && priorFailure.attentionSourceId !== input.sourceMessageId) {
            await managerAttention.consume(priorFailure.attentionSourceId, managerAttentionAuthority(project.id, priorFailure.attentionSourceId));
          }
          scheduleManagerTurnContinuation(project, failure);
          if (
            correctionAttemptsUsed <
            correctionLimit
          ) {
            const queued =
              queueManagerDrivenTurn?.({
                projectId: project.id,
                sourceMessageId: failureSourceId,
                content: "",
                trigger: "managerTurnFailure",
                sessionKind,
                ...(answersHuman ? { answersHuman } : {}),
              }) ?? false;
            await recordDiagnostic(options.diagnostics, {
              severity: "info",
              code: "MANAGER_TURN_FAILURE_ATTENTION_QUEUED",
              subsystem: "collaboration",
              stage: "managerDecision",
              projectId: project.id,
              operationId: failureSourceId,
              correlationId,
              reasonCode,
              retryable: false,
              counters: {
                queued: queued ? 1 : 0,
                correctionAttempt: correctionAttemptsUsed + 1,
                correctionLimit,
              },
            });
          } else {
            await recordDiagnostic(options.diagnostics, {
              severity: "error",
              code: "MANAGER_TURN_FAILURE_ATTENTION_DELIVERY_FAILED",
              subsystem: "collaboration",
              stage: "managerDecision",
              projectId: project.id,
              operationId: failureSourceId,
              correlationId,
              reasonCode,
              retryable: false,
              counters: {
                correctionAttemptsUsed,
                correctionLimit,
              },
            });
            if (replay.continueAt !== undefined) await recordDiagnostic(options.diagnostics, { severity: "warning",
              code: "MANAGER_TURN_CONTINUATION_SCHEDULED", subsystem: "collaboration", stage: "managerDecision", projectId: project.id,
              operationId: failureSourceId, correlationId, reasonCode, retryable: true,
              counters: { continuationAttempt: replay.continuationAttemptsUsed ?? 0, continuationLimit } });
          }
        } catch (attentionError) {
          await recordDiagnostic(options.diagnostics, {
            severity: "error",
            code: "MANAGER_TURN_FAILURE_ATTENTION_FAILED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId,
            correlationId,
            reasonCode: safeReasonCode(attentionError),
            retryable: true,
          });
        }
      } else if (isTransientManagerTurnFailure(executionFailure) && (input.trigger !== "managerTurnFailure" || priorFailure !== undefined)) {
        // ADR-373: a rate limit, a silent model or a lost connection stopped the turn. Its wake-up continues on its own
        // after a pause while retries are left, from current state and receipts; after that it waits for your Retry.
        const failureSourceId = managerTurnFailureAttentionSourceId({
          projectId: project.id,
          priorSourceId: priorFailure?.attentionSourceId ?? input.sourceMessageId,
          reasonCode,
          correctionAttemptsUsed: priorFailure?.correctionAttemptsUsed ?? 0,
        });
        const next = continuation(true);
        try {
          const failure: ManagerTurnFailure = {
            attentionSourceId: failureSourceId,
            sourceMessageId: priorFailure?.sourceMessageId ?? input.sourceMessageId,
            reasonCode,
            ...(priorFailure?.correctionAttemptsUsed === undefined ? {} : { correctionAttemptsUsed: priorFailure.correctionAttemptsUsed }),
            ...next,
            ...humanWaits,
            ...failedReview,
            failedAt: now(),
            executionFailure,
          };
          await managerAttention.recordPending({ sourceId: failureSourceId, sourceKind: "managerTurnFailure", managerTurnFailure: failure },
            managerAttentionAuthority(project.id, failureSourceId));
          await settleFailedInput();
          await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
          // Only the latest failure of a wake-up stays pending.
          if (priorFailure !== undefined && priorFailure.attentionSourceId !== input.sourceMessageId) {
            await managerAttention.consume(priorFailure.attentionSourceId, managerAttentionAuthority(project.id, priorFailure.attentionSourceId));
          }
          scheduleManagerTurnContinuation(project, failure);
          await recordDiagnostic(options.diagnostics, {
            severity: next.continueAt === undefined ? "error" : "warning",
            code: next.continueAt === undefined ? "MANAGER_TURN_CONTINUATIONS_EXHAUSTED" : "MANAGER_TURN_CONTINUATION_SCHEDULED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: failureSourceId, correlationId,
            reasonCode, retryable: next.continueAt !== undefined,
            counters: { continuationAttempt: next.continuationAttemptsUsed ?? 0, continuationLimit },
          });
        } catch (attentionError) {
          await recordDiagnostic(options.diagnostics, {
            severity: "error",
            code: "MANAGER_TURN_FAILURE_ATTENTION_FAILED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId,
            correlationId,
            reasonCode: safeReasonCode(attentionError),
            retryable: true,
          });
        }
      } else if (input.trigger === "managerTurnFailure") {
        if (priorFailure?.continueAt !== undefined) {
          // The scheduled slot was reserved before this turn. Return only that slot for a sign-in or size stop.
          // The new failure has no timer, so even an unspent slot cannot replay the turn at startup.
          const spent = preservesRetryAllowance(executionFailure.cause) ? Math.max(0, continuationsUsed - 1) : continuationsUsed;
          const failureSourceId = managerTurnFailureAttentionSourceId({ projectId: project.id, priorSourceId: priorFailure.attentionSourceId,
            reasonCode, correctionAttemptsUsed: priorFailure.correctionAttemptsUsed ?? 0 });
          try {
            await managerAttention.recordPending({ sourceId: failureSourceId, sourceKind: "managerTurnFailure", managerTurnFailure: {
              attentionSourceId: failureSourceId, sourceMessageId: priorFailure.sourceMessageId, reasonCode,
              ...(priorFailure.correctionAttemptsUsed === undefined ? {} : { correctionAttemptsUsed: priorFailure.correctionAttemptsUsed }),
              ...(spent > 0 ? { continuationAttemptsUsed: spent } : {}),
              ...humanWaits, ...failedReview, failedAt: now(), executionFailure,
            } }, managerAttentionAuthority(project.id, failureSourceId));
            await settleFailedInput();
            await managerAttention.consume(input.sourceMessageId, managerAttentionAuthority(project.id, input.sourceMessageId));
          } catch (attentionError) {
            await recordDiagnostic(options.diagnostics, { severity: "error", code: "MANAGER_TURN_FAILURE_ATTENTION_FAILED",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId, correlationId,
              reasonCode: safeReasonCode(attentionError), retryable: true });
          }
        } else {
          // This pending failure already owns recovery of the original source.
          await settleFailedInput();
        }
        await recordDiagnostic(options.diagnostics, {
          severity: "error",
          code: "MANAGER_TURN_FAILURE_ATTENTION_DELIVERY_FAILED",
          subsystem: "collaboration",
          stage: "managerDecision",
          projectId: project.id,
          operationId,
          correlationId,
          reasonCode,
          retryable: false,
          counters: {
            correctionAttemptsUsed:
              currentFailure?.correctionAttemptsUsed ?? 0,
            correctionLimit,
          },
        });
      } else {
        // ADR-373: a Retry of a stopped wake-up derives its failure from the wake-up's latest one, so a Retry that fails the same
        // way is recorded too, and keeps the count of automatic continuations, so the cap holds.
        const failureSourceId = managerTurnFailureAttentionSourceId({
          projectId: project.id,
          priorSourceId: priorFailure?.attentionSourceId ?? input.sourceMessageId,
          reasonCode,
          correctionAttemptsUsed: 0,
        });
        try {
          await managerAttention.recordPending(
            {
              sourceId: failureSourceId,
              sourceKind: "managerTurnFailure",
              managerTurnFailure: {
                attentionSourceId: failureSourceId,
                sourceMessageId: input.sourceMessageId,
                reasonCode,
                ...(priorFailure?.continuationAttemptsUsed === undefined ? {} : { continuationAttemptsUsed: priorFailure.continuationAttemptsUsed }),
                ...humanWaits,
                ...failedReview,
                failedAt: now(),
                executionFailure,
              },
            },
            managerAttentionAuthority(project.id, failureSourceId),
          );
          await settleFailedInput();
          await managerAttention.consume(
            input.sourceMessageId,
            managerAttentionAuthority(project.id, input.sourceMessageId),
          );
          // Only the latest failure of a wake-up stays pending, so a continuation the earlier one scheduled never runs after
          // your Retry stopped (or after it failed for a reason that does not pass with time).
          if (priorFailure !== undefined) {
            await managerAttention.consume(priorFailure.attentionSourceId, managerAttentionAuthority(project.id, priorFailure.attentionSourceId));
          }
        } catch (attentionError) {
          await recordDiagnostic(options.diagnostics, {
            severity: "error",
            code: "MANAGER_TURN_FAILURE_ATTENTION_FAILED",
            subsystem: "collaboration",
            stage: "managerDecision",
            projectId: project.id,
            operationId,
            correlationId,
            reasonCode: safeReasonCode(attentionError),
            retryable: true,
          });
        }
      }
      await recordDiagnostic(options.diagnostics, {
        severity: "error",
        code: "MANAGER_TURN_FAILED",
        subsystem: "collaboration",
        stage: "managerDecision",
        operationId,
        correlationId,
        reasonCode,
        retryable: executionFailureRetryable(executionFailure),
      });
    } finally {
      managerTurnOwner.finished(input);
    }
  };
  queueManagerDrivenTurn = input => managerTurnOwner.queue(input);

  /** Consume progress and eligible already-settled automatic submissions without waking the Manager; preserve human-directed and review work. */
  const suppressRoutineProgressAttention = async (
    projectId: string,
    attention: ManagerAttentionState,
  ): Promise<boolean> => {
    if (attention.sourceKind === "commandReceipt") {
      const receipt = await managerAttention.readCommandReceipt({ tenantId: TENANT_ID, projectId, receiptId: attention.sourceId });
      return receipt !== undefined && await settleCompletedManagerReceipt(projectId, receipt);
    }
    const update = attention.consultantUpdate;
    if (attention.sourceKind !== "consultantUpdate") return false;
    if (update?.kind !== "progress") {
      if (update?.kind !== "submission" || managerJiraCommands === undefined) return false;
      const project = (await loadRegistry()).projects.find(value => value.id === projectId);
      if (project?.team.manager === undefined) return false;
      const groups = await managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId });
      // ADR-291/356: while subagents do the work, the Agent reviews a request's results together. A result
      // waiting for review stays quiet while other Tasks of its request still work; the last wakes it.
      const reviewGroup = subagentsDoTheWork(project.team) ? groups.find(group => group.managerId === project.team.manager!.id &&
        group.manualWorkItemIds.includes(update.workItemId)) : undefined;
      if (reviewGroup !== undefined) {
        const authority = managerJiraAuthority(project, attention.sourceId);
        const states = (await Promise.all(reviewGroup.workItemIds.map(id => interruptedWorkItems.read(id, authority))))
          .filter((state): state is WorkItemState => state !== undefined);
        const read = (workItemId: string) => states.find(({ id }) => id === workItemId);
        const result = read(update.workItemId);
        // ADR-356: a result some Task cannot start without wakes the review at once; a Task waiting for one is not working.
        const holdsUp = result !== undefined && states.some(state => waitsForReview(project.team, state, id => id === result.id ? result : undefined));
        const working = !holdsUp && states.some(state => state.id !== update.workItemId && state.kind !== "epic" && state.kind !== "feature" &&
          !["VERIFYING", "RESOLVED", "CLOSED", "CANCELLED"].includes(state.lifecycle) && !waitsForReview(project.team, state, read));
        if (!working) return false;
      } else if (!groups.some(group => group.managerId === project.team.manager!.id && group.workItemIds.includes(update.workItemId) &&
          !group.manualWorkItemIds.includes(update.workItemId))) return false;
      if (reviewGroup === undefined) {
        const state = await interruptedWorkItems.read(update.workItemId, managerJiraAuthority(project, attention.sourceId));
        if (state?.lifecycle !== "CLOSED" || state.resolutions.at(-1)?.code !== "COMPLETED" ||
            state.executionContract?.humanDirection || state.executionContract?.reviewTask) return false;
      }
    }
    await managerAttention.consume(
      attention.sourceId,
      managerAttentionAuthority(projectId, attention.sourceId),
    );
    await recordDiagnostic(options.diagnostics, {
      severity: "info",
      code: update?.kind === "progress" ? "MANAGER_PROGRESS_ATTENTION_SUPPRESSED" : "MANAGED_SUBMISSION_ATTENTION_SETTLED",
      subsystem: "collaboration",
      stage: "managerDecision",
      projectId,
      operationId: attention.sourceId,
      correlationId: `correlation:manager-attention:${attention.sourceId}`,
    });
    return true;
  };

  /**
   * ADR-326/356: whether a Task of the request still works. Closed and stopped Tasks have ended, and while subagents
   * do the work a result waiting for the Agent's batched review has stopped working, as the settlement pass counts it,
   * as has a Task that cannot start until such a result is accepted.
   */
  const requestStillWorks = async (project: RegisteredProject, sourceMessageId: string | undefined): Promise<boolean> => {
    if (sourceMessageId === undefined || managerJiraCommands === undefined) return true;
    const group = (await managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId: project.id }))
      .find(candidate => candidate.sourceMessageId === sourceMessageId);
    if (group === undefined) return true;
    const authority = managerJiraAuthority(project, sourceMessageId);
    const batchReview = subagentsDoTheWork(project.team);
    const states = (await Promise.all(group.workItemIds.map(id => interruptedWorkItems.read(id, authority))))
      .filter((state): state is WorkItemState => state !== undefined);
    const read = (workItemId: string) => states.find(({ id }) => id === workItemId);
    return states.some(state => state.kind !== "epic" && state.kind !== "feature" &&
      state.lifecycle !== "CLOSED" && state.lifecycle !== "CANCELLED" &&
      !(batchReview && state.lifecycle === "VERIFYING" && group.manualWorkItemIds.includes(state.id)) &&
      !waitsForReview(project.team, state, read));
  };

  /** Ask the turn owner to recover eligible pending Manager failures under its existing policy. */
  const queueManagerFailureRecovery = (project: RegisteredProject): Promise<number> => managerTurnOwner.recover(project.id);

  type ManagerRetryResult = { retried: number; status: "completed" | "failed" | "nothingToRetry"; reasonCode?: string; failure?: ExecutionFailure };
  const managerRetryRuns = new Map<string, Promise<ManagerRetryResult>>();
  type ResetInput = Parameters<NonNullable<import("../../transport/index.js").ProjectRegistryRouteDependencies["resetProject"]>>[1];
  /**
   * ADR-373: the human's Reset and retry. It stops the Agent's running turn, restarts each stuck Task (or the
   * Tasks the human names) as a fresh copy for a new subagent, and wakes the Agent with a note of what was
   * reset. The human's own authority restarts the Tasks; Orchestra chooses nothing beyond what counts as
   * stuck.
   */
  const performProjectReset = async (projectId: string, input: ResetInput):
    Promise<ProjectResetResult> => {
    const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
    if (project === undefined) throw new Error("PROJECT_REGISTRY_SCOPE_MISSING");
    const manager = project.team.manager;
    if (taskRestarts === undefined || manager === undefined || managerJiraCommands === undefined) {
      throw Object.assign(new Error("PROJECT_RESET_UNAVAILABLE"), { statusCode: 409, orchestraReasonCode: "PROJECT_RESET_UNAVAILABLE" });
    }
    const resetId = `project-reset:${createHash("sha256").update(`${projectId}\0${input.idempotencyKey}`).digest("hex").slice(0, 32)}`;
    // Resume after login or quota recovery keeps the exact assignment's saved work. Never
    // enter the reset path below that stops turns or creates a replacement.
    if (input.providerRetry) {
      const { expectedVersion, expectedAgentId } = input.providerRetry;
      const workItemId = input.workItemIds![0]!;
      const sourceId = `human-provider-retry:${resetId}`;
      const clientRef = "provider-retry";
      const result = (reasonCode?: string): ProjectResetResult => ({
        status: "reset", interruptedAgentTurns: 0, agentRecovery: false,
        restarted: reasonCode ? [] : [{ workItemId, replacementId: workItemId }], failed: reasonCode ? [{ workItemId, reasonCode }] : [],
      });
      const prior = (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId }))
        .find(entry => entry.sourceId === sourceId && entry.clientRef === clientRef);
      if (prior) return result(prior.workItemId === workItemId && prior.expectedVersion === expectedVersion && prior.status === "committed"
        ? undefined : "TASK_RETRY_NOT_CURRENT");
      const current = async () => {
        const state = await interruptedWorkItems.read(workItemId, humanJiraAuthority(project, sourceId));
        const owner = state?.assignments.findLast(a => a.active)?.owner;
        const decision = state && providerWaits.decision(project, state);
        return state?.projectId === projectId && state.version === expectedVersion && owner?.kind === "agent" &&
          owner.id === expectedAgentId && (decision?.signInRequired || decision?.usageLimit === "provider") &&
          !taskTurnRunning(projectId, workItemId) && !subagentTurnSlots.observe(projectId).queued.includes(workItemId) &&
          !taskActivationOwner.active(projectId, workItemId, expectedVersion) ? state : undefined;
      };
      const state = await current();
      const contract = state?.executionContract;
      if (!state || !contract || contract.remoteExecution) return result("TASK_RETRY_NOT_CURRENT");
      try { await prepareTaskRetry(project, state); }
      catch (error) { return result(safeReasonCode(error)); }
      if (!await current()) return result("TASK_RETRY_NOT_CURRENT");
      const signIn = providerWaits.decision(project, state)?.signInRequired;
      const [receipt] = await applyManagerJiraActions(project, sourceId, [{ ...contract, clientRef, action: "handover",
        workItemId, expectedVersion, agentId: expectedAgentId, kind: state.kind, taskAction: contract.action,
        reason: signIn
          ? "The human requested continuation with the current owner after signing in."
          : "The human requested a retry with the current owner after a provider usage limit." } as unknown as ManagerJiraAction],
      "human", undefined, { keepCompletionPolicy: true, responsibilityAssignmentId: signIn
        ? `responsibility:sign-in:${sourceId}` : `responsibility:${sourceId}` });
      return result(receipt?.status === "committed" ? undefined : receipt?.reasonCode ?? "TASK_RETRY_NOT_CURRENT");
    }
    const humanAuthority = { tenantId: TENANT_ID, projectId, actorId: SUBJECT_ID, actorKind: "human" as const,
      correlationId: `correlation:${resetId}`, classification: ["internal"] };
    const roomId = projectRoomChannelId(TENANT_ID, projectId);
    const noteKey = `project-reset:${resetId}`;
    // The note is the reset's last write. Once it is in the chat, the same request repeated (a retried click) stops and restarts
    // nothing, so it can never interrupt the turn its own note started.
    const finished = (await collaboration.readChannel(roomId, humanAuthority))?.messages
      .some(({ messageId }) => messageId === channelMessageIdForIdempotencyKey(noteKey)) === true;
    const states = projectJiraSources((await readSnapshotEvents({ projectId, activityLimit: 1 })).events).map(({ state }) => state);
    const read = (workItemId: string) => states.find(({ id }) => id === workItemId);
    const items = (await managerProjectContext(projectId)).jira.items;
    const title = (workItemId: string) => items.find(({ id }) => id === workItemId)?.title ?? read(workItemId)?.key ?? workItemId;
    // The Tasks this request already restarted, read back from the durable journal: a repeat reports them, and a run that stopped
    // before its note continues with the rest, never restarting a Task or a copy twice.
    const earlier = (await managerHierarchyJournal.completed({ tenantId: TENANT_ID, projectId }))
      .filter(({ sourceMessageId }) => sourceMessageId.startsWith(`${resetId}:`)).flatMap(({ sourceMessageId, completedStepIds }) => {
        const replacementId = completedStepIds.find(step => step.startsWith("work-item:"))?.slice("work-item:".length);
        const workItemId = sourceMessageId.slice(resetId.length + 1);
        return replacementId === undefined ? [] : [{ workItemId, replacementId, title: title(workItemId) }];
      });
    const handled = new Set(earlier.flatMap(({ workItemId, replacementId }) => [workItemId, replacementId]));
    const named = input.workItemIds === undefined ? undefined : new Set(input.workItemIds);
    // A named Task must be one of this project's; otherwise nothing is stopped or restarted.
    if (named !== undefined && [...named].some(workItemId => read(workItemId)?.projectId !== projectId)) {
      throw Object.assign(new Error("PROJECT_RESET_TASK_NOT_FOUND"), { statusCode: 404, orchestraReasonCode: "PROJECT_RESET_TASK_NOT_FOUND" });
    }
    // A whole-project reset stops the Agent's turn first, so the note below starts a fresh turn rather than waiting on a stuck one.
    // Only its first run stops it; restarting named Tasks leaves the Agent's turn alone.
    const agentTurns = finished || earlier.length > 0 || named !== undefined ? [] : agentAttemptControls?.observeActiveAttempts(projectId)
      .filter(control => control.workItemId === undefined && control.agentId === manager.id && control.state === "running") ?? [];
    for (const control of agentTurns) {
      await agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId, agentId: control.agentId, agentAttemptId: control.agentAttemptId,
        expectedVersion: 1, idempotencyKey: `reset-${createHash("sha256").update(`${resetId}\0${control.agentAttemptId}`).digest("hex").slice(0, 32)}` })
        .catch(() => undefined);
    }
    const targets = finished ? [] : states.filter(state => state.projectId === projectId && !handled.has(state.id) &&
      (named === undefined ? !providerWaits.decision(project, state) && TaskRestartService.stuck(state, read) : named.has(state.id)));
    // Every target's turn is asked to stop at once and waited for once, so a reset of many Tasks waits one bound, not one each.
    // A Task whose turn still runs after it is refused by its restart (TASK_RESTART_TURN_STOPPING) and named in the note.
    await Promise.all(targets.map(state => interruptTaskTurns(projectId, state.id, `reset-stop:${resetId}`)));
    for (let poll = 0; poll < TASK_RESTART_STOP_POLLS && targets.some(state => taskTurnRunning(projectId, state.id)); poll++) {
      await restartPause(TASK_RESTART_STOP_POLL_MS);
    }
    const groups = await managerJiraCommands.automatedWorkGroups({ tenantId: TENANT_ID, projectId });
    const restarted: { readonly workItemId: string; readonly replacementId: string; readonly title: string }[] = [...earlier];
    const failed: { readonly workItemId: string; readonly reasonCode: string; readonly title: string }[] = [];
    for (const target of targets) {
      // Each Task is read again before its restart: an earlier restart in this reset may have moved its dependency to a copy,
      // so a whole-project reset leaves a Task that is no longer stuck as it is.
      const authority = humanJiraAuthority(project, `${resetId}:${target.id}`);
      const state = await interruptedWorkItems.read(target.id, authority);
      if (state === undefined) {
        failed.push({ workItemId: target.id, title: title(target.id), reasonCode: "TASK_RESTART_NOT_FOUND" });
        continue;
      }
      if (named === undefined) {
        const dependencies = new Map(await Promise.all(state.links.filter(link => link.kind === "depends_on" && link.hard)
          .map(async link => [link.targetId, await interruptedWorkItems.read(link.targetId, authority)] as const)));
        if (providerWaits.decision(project, state) || !TaskRestartService.stuck(state, workItemId => dependencies.get(workItemId))) continue;
      }
      const owner = state.assignments.findLast(assignment => assignment.owner.kind === "agent")?.owner;
      const refusal = TaskRestartService.refusal(state);
      if (refusal !== undefined || owner === undefined) {
        failed.push({ workItemId: state.id, title: title(state.id), reasonCode: refusal ?? "TASK_RESTART_OWNER_MISSING" });
        continue;
      }
      const request = items.find(({ id }) => id === state.id)?.request;
      const sourceId = `${resetId}:${state.id}`;
      try {
        const result = await taskRestarts.restart({ project, state, sourceId, managerId: manager.id, authority: humanJiraAuthority(project, sourceId),
          profileId: subagentProfileId(owner.id), reason: "The human reset the project's stuck work.",
          ...(request?.stageId === undefined ? {} : { stageId: request.stageId }),
          ...(request?.stageId === undefined || request.planTaskId === undefined ? {} : { planTaskId: request.planTaskId }),
          // ADR-385: the copy keeps the old Task's recorded review policy, and a fix's copy is still that request's fix.
          ...(request?.fixOf === undefined ? {} : { fixOf: request.fixOf }),
          manualReview: groups.some(group => group.manualWorkItemIds.includes(state.id)) || state.kind === "approval" });
        restarted.push({ workItemId: state.id, replacementId: result.replacementId, title: title(state.id) });
      } catch (error) {
        failed.push({ workItemId: state.id, title: title(state.id), reasonCode: safeReasonCode(error) });
      }
    }
    // Restarting the state machine includes the Agent, as the human's Retry does: its runtime is made ready, a project whose start
    // failed starts, and its stopped wake-ups continue from current state and receipts. It runs beside the note, so a slow start
    // never holds the reply; a named Task's restart leaves the Agent alone.
    const agentRecovery = !finished && named === undefined;
    if (agentRecovery) {
      void retryManagerFailures(projectId).then(result => recordDiagnostic(options.diagnostics, {
        severity: result.status === "failed" ? "warning" : "info", code: "PROJECT_RESET_AGENT_RECOVERED", subsystem: "collaboration",
        stage: "projectReset", projectId, operationId: resetId, correlationId: `correlation:${resetId}`,
        outcome: result.status === "failed" ? "failed" : "succeeded", ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }),
        counters: { retried: result.retried } })).catch(() => undefined);
    }
    // The human's chat records the reset, and the note wakes the Agent to carry on from the current state. A finished reset's
    // note stays as it was.
    restarted.sort((left, right) => left.workItemId.localeCompare(right.workItemId));
    failed.sort((left, right) => left.workItemId.localeCompare(right.workItemId));
    const text = projectResetNote(restarted, failed);
    const messageId = finished ? channelMessageIdForIdempotencyKey(noteKey)
      : await postChannelMessageWithRetry(collaboration, { channelId: roomId, content: text, idempotencyKey: noteKey,
        missingChannelCode: "PROJECT_ROOM_MISSING" }, humanAuthority);
    // Waking the Agent is idempotent, so a repeat after a crash between the note and its wake-up still wakes it once.
    const pending = (await recordHumanDecision(projectId, messageId)).state.status === "pending";
    if (pending && activatedProjects.get(projectId) === project.revision) wakeForHumanDecision(projectId, messageId, text);
    await recordDiagnostic(options.diagnostics, { severity: failed.length === 0 ? "info" : "warning", code: "PROJECT_RESET_FINISHED",
      subsystem: "collaboration", stage: "projectReset", projectId, operationId: resetId, correlationId: `correlation:${resetId}`,
      outcome: failed.length === 0 ? "succeeded" : "failed",
      counters: { restarted: restarted.length, failed: failed.length, interruptedAgentTurns: agentTurns.length, agentRecovery: agentRecovery ? 1 : 0 } });
    return { status: "reset", restarted: restarted.map(({ workItemId, replacementId }) => ({ workItemId, replacementId })),
      failed: failed.map(({ workItemId, reasonCode }) => ({ workItemId, reasonCode })), interruptedAgentTurns: agentTurns.length, agentRecovery, messageId };
  };
  const projectResetRuns = new Map<string, { readonly idempotencyKey: string; readonly run: Promise<ProjectResetResult> }>();
  /** Resets of one project run one after another, so two never restart the same Task; the same request sent again joins its run. */
  const resetProject = (projectId: string, input: ResetInput): Promise<ProjectResetResult> => {
    const latest = projectResetRuns.get(projectId);
    if (latest?.idempotencyKey === input.idempotencyKey) return latest.run;
    const run = (latest?.run.catch(() => undefined) ?? Promise.resolve()).then(() => performProjectReset(projectId, input));
    const entry = { idempotencyKey: input.idempotencyKey, run };
    projectResetRuns.set(projectId, entry);
    void run.finally(() => { if (projectResetRuns.get(projectId) === entry) projectResetRuns.delete(projectId); }).catch(() => undefined);
    return run;
  };

  /** Coalesce explicit Manager retries per project until the current retry finishes. */
  const retryManagerFailures = (projectId: string): Promise<ManagerRetryResult> => {
    const existing = managerRetryRuns.get(projectId);
    if (existing !== undefined) return existing;
    const run = performManagerRetry(projectId).finally(() => { managerRetryRuns.delete(projectId); });
    managerRetryRuns.set(projectId, run);
    return run;
  };
  /**
   * Warm the human conversation. ADR-393: a failure of the runtime, model or provider both sessions share blocks
   * activation, so ADR-373's timed start retry applies; with two sessions only the human conversation's own failure is a
   * warning that leaves project coordination running. Legacy single-session ports retain their readiness gate.
   */
  const prepareManagerCommunication = async (projectId: string, notReadyReason: string): Promise<void> => {
    const concurrent = managerTurns?.supportsConcurrentSessions === true;
    const humanSessionFailed = (error: unknown) => recordDiagnostic(options.diagnostics, { severity: "warning", code: "MANAGER_HUMAN_PREPARATION_FAILED",
      subsystem: "runtime", stage: "rosterPreparation", projectId, reasonCode: safeReasonCode(error), outcome: "failed", retryable: true });
    try {
      await managerTurns?.prepare?.(projectId);
    } catch (error) {
      if (!concurrent || !(error instanceof ManagerSessionPreparationError)) throw error;
      await humanSessionFailed(error);
      return;
    }
    const readiness = managerTurns?.observeReadiness?.(projectId);
    if (readiness === undefined || readiness.state === "ready") return;
    // Two sessions: this readiness describes the human conversation, preparation has already rejected every shared
    // failure, and a human turn opening its conversation reads as starting, not failed.
    if (!concurrent) throw new Error(readiness.reasonCode ?? notReadyReason);
    if (readiness.state === "failed") await humanSessionFailed(new Error(readiness.reasonCode ?? notReadyReason));
  };

  /** Prepare the selected runtime without catalog refresh, fence project revision and report the remaining durable failure after explicit recovery. */
  const performManagerRetry = async (projectId: string): Promise<ManagerRetryResult> => {
    const current = await loadRegistry();
    const project = current.projects.find(({ id }) => id === projectId);
    if (project === undefined) throw new Error("PROJECT_REGISTRY_SCOPE_MISSING");
    const managerRuntimeKind = project.team.manager?.runtimeKind;
    try {
      if (managerRuntimeKind !== undefined && options.codingAgentReadiness !== undefined) {
        const readiness = options.codingAgentReadiness;
        // An explicit retry joins selected runtime startup; it never refreshes the catalog.
        if (readiness.ensureReady !== undefined) await readiness.ensureReady(managerRuntimeKind);
        else {
          const state = readiness.snapshot().find(value => value.runtimeKind === managerRuntimeKind)?.state;
          if (state !== "available") return { retried: 0, status: "failed",
            reasonCode: state === "loginRequired" ? "PROJECT_RUNTIME_NOT_AUTHENTICATED" : "PROJECT_MANAGER_RUNTIME_NOT_READY" };
        }
      }
      const latest = (await loadRegistry()).projects.find(value => value.id === projectId);
      if (latest?.revision !== project.revision) throw new Error("PROJECT_RUNTIME_TEAM_CHANGED");
      // The UI becomes ready before activation releases retained inputs.
      // Explicit retry must join that release before taking its queue snapshot.
      if (activatedProjects.get(projectId) !== project.revision || projectActivationRuns.has(projectId)) {
        // Retry is an explicit request to start this project. Restore that
        // authority before Manager preparation so its MCP catalog capability
        // can resolve the project after a sidecar restart, then wait for the
        // exact activation run instead of racing recovery against preparation.
        await activateProject(projectId, { managerFailureAfterTeamChange: true });
        await projectActivationRuns.get(projectId);
        if (activatedProjects.get(projectId) !== project.revision) {
          throw new Error(
            managerTurns?.observeReadiness?.(projectId)?.reasonCode ??
              "PROJECT_MANAGER_RUNTIME_NOT_READY",
          );
        }
      } else if (managerTurns?.prepare !== undefined && project.team.manager !== undefined) {
        await prepareManagerCommunication(projectId, "PROJECT_MANAGER_RUNTIME_NOT_READY");
      }
      // A healthy connection cannot settle earlier uncertain actions. Keep those
      // records for reconciliation without reporting them as this retry's result.
      // A new failure, even on the same source, has its own attention ID.
      const scope = { tenantId: TENANT_ID, projectId };
      const retained = new Set((await managerAttention.pendingManagerTurnFailures(scope))
        .filter(failure => failure.executionFailure?.recovery === "reconcile" && !isTransientManagerTurnFailure(failure.executionFailure))
        .map(failure => failure.attentionSourceId));
      const retried = await managerTurnOwner.recover(project.id, true);
      const remaining = (await managerAttention.pendingManagerTurnFailures(scope))
        .filter(failure => !retained.has(failure.attentionSourceId));
      const currentReadiness = managerTurns?.observeReadiness?.(projectId);
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "MANAGER_FAILURE_EXPLICIT_RETRY_FINISHED",
        subsystem: "collaboration",
        stage: "managerRecovery",
        projectId,
        operationId: `manager-retry:${projectId}`,
        counters: { retried, pendingAttention: remaining.length, retainedReconciliations: retained.size },
      });
      if (currentReadiness?.state === "failed" && requiresProviderSignIn(currentReadiness.reasonCode)) {
        return { retried, status: "failed", reasonCode: currentReadiness.reasonCode! };
      }
      return remaining.length > 0
        ? { retried, status: "failed", reasonCode: remaining[0]!.reasonCode,
          ...(remaining[0]!.executionFailure === undefined ? {} : { failure: remaining[0]!.executionFailure }) }
        : { retried, status: retried > 0 ? "completed" : "nothingToRetry" };
    } catch (error) {
      return { retried: 0, status: "failed", reasonCode: safeReasonCode(error),
        ...(executionFailureOf(error) === undefined ? {} : { failure: executionFailureOf(error)! }) };
    }
  };

  // A successful connector login is distinct from a generic readiness refresh. The
  // provider can already be available while a conversation still holds an auth failure.
  const signInRecoveries = new Set<Promise<void>>();
  const scheduleManagerSignInRecovery = (runtimeKind: import("../../ports/index.js").AgentSignInRuntimeKind,
    account?: import("../../ports/index.js").AgentSignInAccount): void => {
    if (closing) return;
    const failed = (error: unknown, projectId?: string) => recordDiagnostic(options.diagnostics, {
      severity: "warning", code: "MANAGER_SIGN_IN_RECOVERY_FAILED", subsystem: "runtime", stage: "managerSignIn",
      ...(projectId === undefined ? {} : { projectId }), reasonCode: safeReasonCode(error), outcome: "failed",
    });
    const run = loadRegistry().then(async ({ projects }) => {
      await Promise.all(projects.map(async project => {
        const { id, revision } = project;
        const manager = project.team.manager;
        if (closing || !manager || requestedProjectActivations.get(id) !== revision ||
            !ManagerRuntimeReadinessTransitions.matchesSignIn(manager, runtimeKind, account)) return;
        let rechecking = false;
        try {
          if (await executionControl.paused(id, manager.id)) return;
          const holds = (await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId: id }))
            .filter(isManagerSignInHold);
          const start = projectActivationFailures.get(id);
          const blockedStart = start?.revision === revision && requiresProviderSignIn(start.reasonCode);
          const readiness = managerTurns?.observeReadiness?.(id);
          if (!blockedStart && !holds.length && !requiresProviderSignIn(readiness?.reasonCode)) return;
          rechecking = true;

          // A sign-in success must still pass admission for this exact Manager. Do not
          // wait on idle subagents or release a failed session based on a catalog alone.
          await projectActivationRuns.get(id);
          if (closing || requestedProjectActivations.get(id) !== revision) return;
          // The connector can finish before credentials are usable. A port without
          // Manager preparation must still supply a positive local readiness check.
          if (!managerTurns?.prepare) {
            const provider = options.codingAgentReadiness;
            if (provider?.ensureReady) await provider.ensureReady(runtimeKind);
            else if (!provider?.snapshot().some(route => route.runtimeKind === runtimeKind &&
                (route.executionBackendId ?? ACP_RUNTIME_BACKEND_ID) === ACP_RUNTIME_BACKEND_ID && route.state === "available")) {
              throw new Error("PROJECT_RUNTIME_NOT_AUTHENTICATED");
            }
          }
          if (activatedProjects.get(id) !== revision) {
            if (!blockedStart) return;
            await activateProject(id);
            await projectActivationRuns.get(id);
          } else {
            await managerTurns?.prepare?.(id);
          }
          const observed = managerTurns?.observeReadiness?.(id);
          if (observed && observed.state !== "ready") throw new Error(observed.reasonCode ?? "PROJECT_MANAGER_RUNTIME_NOT_READY");
          if (closing || activatedProjects.get(id) !== revision || await executionControl.paused(id, manager.id) ||
              (await loadRegistry()).projects.find(p => p.id === id)?.revision !== revision) return;
          const retried = holds.length === 0 ? 0 : await managerTurnOwner.recover(id, false,
            new Set(holds.map(failure => failure.attentionSourceId)));
          await recordDiagnostic(options.diagnostics, { severity: "info", code: "MANAGER_SIGN_IN_RECHECKED",
            subsystem: "runtime", stage: "managerSignIn", projectId: id, counters: { pendingAttention: holds.length, retried } });
        } catch (error) {
          await failed(error, id);
        } finally {
          if (rechecking && !closing) projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: id } });
        }
      }));
    }).catch(error => failed(error)).finally(() => { signInRecoveries.delete(run); });
    signInRecoveries.add(run);
  };

  /** Finish requested preparation and release eligible saved attention for newly ready runtimes, avoiding duplicate source/failure delivery. */
  const recoverManagerAttentionForReadyRuntimes = async (
    routes: readonly ReadyRuntimeRoute[],
  ): Promise<void> => {
    const current = await projectRegistry.load(registryAuthority());
    if (current === undefined) throw new Error("PROJECT_REGISTRY_MISSING");
    for (const project of current.projects) {
      if (requestedProjectActivations.has(project.id) && activatedProjects.get(project.id) !== project.revision &&
          // An unrelated provider waking must not poll the signed-out Manager.
          (requiresProviderSignIn(projectActivationFailures.get(project.id)?.reasonCode)
            ? [project.team.manager] : [project.team.manager, ...project.team.consultants]).some((agent) =>
              agent !== undefined && ManagerRuntimeReadinessTransitions.matches(routes, agent))) {
        await activateProject(project.id, { managerFailureAfterTeamChange: true });
        continue;
      }
      if (activatedProjects.get(project.id) !== project.revision) continue;
      // A provider can become ready after its initial roster probe already failed.
      // Recheck only admission failures; a provider observation cannot clear an ended
      // Task's backend/configuration failure or invent another model turn.
      const waitingAgents = new Set(managerTurns?.observeReadiness?.(project.id)?.agents
        ?.filter(agent => agent.state === "starting" || agent.state === "failed" &&
          (agent.reasonCode === "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE" ||
            agent.reasonCode === "PROJECT_RUNTIME_STARTUP_TIMEOUT" ||
            agent.reasonCode === "PROJECT_RUNTIME_STARTING"))
        .map(agent => agent.agentId));
      const recoveredProfiles = project.team.consultants.filter(agent => waitingAgents.has(agent.id) &&
        ManagerRuntimeReadinessTransitions.matches(routes, agent));
      if (recoveredProfiles.length > 0) {
        await managerTurns?.prepare?.(project.id, recoveredProfiles.map(agent => agent.id));
      }
      const manager = project.team.manager;
      if (
        manager?.runtimeKind === undefined ||
        !ManagerRuntimeReadinessTransitions.matches(routes, manager)
      ) {
        continue;
      }
      let requeued = await queueManagerFailureRecovery(project);
      const pending = await managerAttention.pending({
        tenantId: TENANT_ID,
        projectId: project.id,
      });
      const failedSourceMessageIds = new Set(
        pending.flatMap((attention) =>
          attention.sourceKind === "managerTurnFailure" &&
          attention.managerTurnFailure?.sourceMessageId !== undefined
            ? [attention.managerTurnFailure.sourceMessageId]
            : []
        ),
      );
      for (const attention of pending) {
        if (attention.sourceKind === "managerTurnFailure") continue;
        // A failure attention is the terminal durable representation of the
        // same source. During the brief record-failure/consume-source window,
        // both records can be visible; queue only the reconciliation path.
        if (failedSourceMessageIds.has(attention.sourceId)) continue;
        if (await suppressRoutineProgressAttention(project.id, attention)) {
          continue;
        }
        const queued = queueManagerDrivenTurn?.({
          projectId: project.id,
          sourceMessageId: attention.sourceId,
          content: "",
          trigger: attention.sourceKind,
          sessionKind: wakeUpSessionKind(attention),
        });
        if (queued === true) requeued += 1;
      }
      // The quiet check may have expired while the selected Manager was unavailable.
      // Saved work keeps priority. Only an idle, accepted One shot plan can qualify.
      if (!requeued) scheduleOneShotCheck(project);
      if (requeued > 0) {
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "MANAGER_READINESS_ATTENTION_REQUEUED",
          subsystem: "collaboration",
          stage: "runtimeReadiness",
          projectId: project.id,
          operationId:
            `manager-readiness:${manager.runtimeKind}:${project.revision}`,
          counters: { pendingAttention: requeued },
        });
      }
    }
  };
  // Bound after the Task-recovery functions are declared. Readiness can be
  // subscribed earlier without granting it a separate execution path.
  let recoverConsultantTasksForReadyRuntimes:
    | ((routes: readonly ReadyRuntimeRoute[]) => Promise<void>)
    | undefined;
  // Serialize readiness transitions so preparation and attention release observe one ordered stream.
  let codingAgentReadinessChangeTail = Promise.resolve();
  const unsubscribeCodingAgentReadiness =
    options.codingAgentReadiness?.subscribe?.((observations) => {
      codingAgentReadinessChangeTail = codingAgentReadinessChangeTail
        .then(async () => {
          const becameReady =
            managerReadinessTransitions?.observe(observations) ?? [];
          if (becameReady.length > 0) {
            await recoverManagerAttentionForReadyRuntimes(becameReady);
            await recoverConsultantTasksForReadyRuntimes?.(becameReady);
          }
          const current = await loadRegistry();
          for (const project of current.projects) {
            projectionInvalidations.publish({
              tenantId: TENANT_ID,
              scope: { kind: "project", resourceId: project.id },
            });
          }
        })
        .catch(async () => {
          await recordDiagnostic(options.diagnostics, {
            severity: "warning",
            code: "CODING_AGENT_RUNTIME_DISCOVERY_FAILED",
            subsystem: "runtime",
            stage: "readinessProjection",
            processId,
            retryable: true,
          });
        });
    }) ?? (() => undefined);

  /** Reuse activation and room observations already read for recovery. Diagnostics never dispatch or scan a workspace. */
  const recordStartupWork = async (projectId: string, candidates: readonly WorkItemState[],
    observations: ReadonlyMap<string, JsonObject>, updates: ReadonlyMap<string, { kind: string; committedAt: string }>) => {
    const counts = { pendingWork: 0, waitingForDecision: 0, interruptedWork: 0, awaitingReconciliation: 0 };
    const interrupted: WorkItemState[] = [];
    for (const state of candidates) {
      const diagnostic = startupTaskDiagnostic(state, observations.get(state.id), updates.get(state.id));
      if (!diagnostic) continue;
      counts[diagnostic.counter] += 1;
      const started = diagnostic.counter === "interruptedWork";
      if (started) interrupted.push(state);
      await recordDiagnostic(options.diagnostics, {
        severity: started ? "warning" : "info",
        code: diagnostic.code,
        ...(started ? { reasonCode: "SIDECAR_RESTARTED", retryable: true } : {}),
        subsystem: "runtime",
        stage: "startupRecovery",
        projectId, workItemId: state.id,
        operationId: state.id,
        correlationId: `correlation:${started ? "interrupted-work-recovery" : "startup-work"}:${state.id}:${state.version}`,
      });
    }
    // The completion record already uses all twelve counters. Keep the breakdown
    // in a bounded summary instead of concatenating Task labels into a reason.
    if (Object.values(counts).some(count => count > 0)) {
      const hasInterruption = interrupted.length > 0;
      const recoveryId = createHash("sha256")
        .update((hasInterruption ? interrupted : candidates).map(({ id, version }) => `${id}:${version}`).sort().join("|"))
        .digest("hex").slice(0, 24);
      await recordDiagnostic(options.diagnostics, {
        severity: hasInterruption ? "warning" : "info",
        code: hasInterruption ? "MANAGER_JIRA_INTERRUPTED_WORK_RECORDED" : "PROJECT_STARTUP_WORK_CLASSIFIED",
        ...(hasInterruption ? { reasonCode: "SIDECAR_RESTARTED", retryable: true } : {}),
        subsystem: "runtime",
        stage: "startupRecovery",
        operationId: recoveryId,
        correlationId: `correlation:manager-jira-recovery:${projectId}`,
        projectId,
        counters: counts,
      });
    }
    return counts;
  };

  /**
   * P10RESTARTRECOVERY-01: an in-progress Task whose last attempt failed, and whose
   * failure reached the Agent only in a turn that itself failed or was stopped, has
   * nobody working on it and no pending decision. Current-Task recovery resumes only
   * executing attempts, and settlement restarts only failures that never reached
   * attention, so hand the same recorded failure back to the Agent once per sidecar
   * start. The Agent still decides retry, reassignment or stop; nothing is dispatched.
   */
  const recoverStalledTaskAttention = async (project: RegisteredProject, candidates: readonly WorkItemState[],
    attentionStates: readonly ManagerAttentionState[], checkpoint: (step: number) => Promise<void>,
    observations: Map<string, JsonObject>): Promise<number> => {
    if (project.team.manager === undefined) return 0;
    const startTag = createHash("sha256").update(instanceId).digest("hex").slice(0, 12);
    let recorded = 0;
    for (const state of candidates) {
      await checkpoint(2);
      const owner = state.assignments.findLast(value => value.active)?.owner;
      if (state.kind === "epic" || state.kind === "feature" || state.executionContract === undefined ||
          state.executionContract.humanDirection !== undefined || owner?.kind !== "agent" ||
          state.waitKind !== "NONE" || state.reconciliationRequired) continue;
      const activation = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
      if (activation) observations.set(state.id, activation);
      if (activation?.status !== "failed" || executionHoldKind((activation["failure"] as ExecutionFailure | undefined)?.cause)) continue;
      const deliveries = attentionStates.filter(attention => attention.sourceKind === "reconciliation" &&
        attention.workActivationFailure?.workItemId === state.id && attention.workActivationFailure.workItemVersion === state.version)
        .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
      const latest = deliveries.at(-1);
      // A pending failure is released on activation; an unrecorded one is restarted by settlement.
      if (latest?.workActivationFailure === undefined || deliveries.some(attention => attention.status === "pending")) continue;
      // A completed Agent turn on this failure was the Agent's decision, including a decision to wait.
      if (!attentionStates.some(attention => attention.managerTurnFailure?.sourceMessageId === latest.sourceId)) continue;
      const sourceId = `restart-recovery:${state.id}:${state.version}:${startTag}`;
      const reconciled = await managerAttention.reconcilePending({ sourceId, sourceKind: "reconciliation",
        workActivationFailure: { ...latest.workActivationFailure, attentionSourceId: sourceId } },
        managerAttentionAuthority(project.id, sourceId));
      if (reconciled.outcome !== "recreated") continue;
      recorded += 1;
      await recordDiagnostic(options.diagnostics, {
        severity: "warning",
        code: "STALLED_TASK_ATTENTION_RECORDED",
        subsystem: "collaboration",
        stage: "startupRecovery",
        projectId: project.id,
        workItemId: state.id,
        operationId: sourceId,
        correlationId: `correlation:agent-driven-recovery:${project.id}`,
        reasonCode: latest.workActivationFailure.reasonCode,
        retryable: false,
      });
    }
    return recorded;
  };

  /** Rebuild missing decision attention from owned work, chat and approval records, yielding at recovery checkpoints without dispatching execution. */
  const reconcileInterruptedWork = async (projectId: string, checkpoint: (step: number) => Promise<void>): Promise<void> => {
    const timing = startupStageTimer();
    const project = (await loadRegistry()).projects.find(item => item.id === projectId);
    if (project === undefined) return;
    {
      const correlationId = `correlation:agent-driven-recovery:${project.id}`;
      let stage = "startupRecovery:interruptedWork";
      let operationId = `project-reconciliation:${project.id}`;
      let existingAttention = 0;
      let recreatedAttention = 0;
      let messagesVisited = 0;
      let requirementDecisionsRecreated = 0;
      let stalledTasks = 0;
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "PROJECT_STARTUP_RECONCILIATION_STARTED",
        subsystem: "collaboration",
        stage,
        projectId: project.id,
        operationId,
        correlationId,
        outcome: "started",
      });
      try {
        await checkpoint(0);
        const candidates = (await readLatestRecoveryWorkItemStates({ events, projectId: project.id }))
          .filter(state => state.lifecycle === "IN_PROGRESS" && isManagedCodingActivation(state));
        const observations = new Map<string, JsonObject>();
        const assignments = new Map(candidates.map(state => [state.id, state.assignments.findLast(item => item.active)]));
        const updates = new Map<string, { kind: string; committedAt: string }>();
        timing.mark("interruptedWorkMs");
        await checkpoint(1);
        const authority = {
          tenantId: TENANT_ID,
          projectId: project.id,
          actorId: SUBJECT_ID,
          actorKind: "human" as const,
          correlationId,
          classification: ["internal"],
        };
        stage = "startupRecovery:requirementApproval";
        await reconcileRequirementApprovals(project, false, readRecoverySnapshotEvents);
        stage = "startupRecovery:requirementDecision";
        requirementDecisionsRecreated =
          await reconcileCommittedHumanRequirementDecisions(project, readRecoverySnapshotEvents);
        stage = "startupRecovery:projectPlan";
        await reconcileProjectPlanDecisions(project, readRecoverySnapshotEvents);
        // ADR-343: an undo whose message was not written is announced; Git is not read at startup (ADR-224).
        stage = "startupRecovery:requestUndo";
        await requestUndos.reconcile(project.id, (await readRecoverySnapshotEvents({ projectId: project.id, activityLimit: 1 })).events);
        timing.mark("stateRecoveryMs");
        await checkpoint(2);
        stage = "startupRecovery:projectRoom";
        const channel = await collaboration.readChannel(
          projectRoomChannelId(TENANT_ID, project.id),
          authority,
        );
        messagesVisited = channel?.messages.length ?? 0;
        const directSources = new Set((channel?.messages ?? []).filter((message) => message.authorKind === "human" && (message.humanCommand !== undefined || message.humanDecisionRef !== undefined)).map((message) => message.humanDecisionRef ?? message.messageId));
        const humanSnapshot = await readRecoverySnapshotEvents({ projectId: project.id, activityLimit: 1 });
        const recoveryJiraSources = projectJiraSources(humanSnapshot.events);
        const recoveryWorkById = new Map(recoveryJiraSources.map(({ state }) => [state.id, state]));
        const recoveryAttention = projectManagerAttention(humanSnapshot.events).states;
        const attentionBySource = new Map(recoveryAttention.map(state => [state.sourceId, state]));
        const humanWorkIds = new Set([
          ...recoveryJiraSources.filter(({ state }) => state.executionContract?.humanDirection !== undefined).map(({ state }) => state.id),
          ...projectConsultations(humanSnapshot.events).filter((state) => directSources.has(state.sourceMessageId)).map((state) => state.id),
        ]);
        const managedGroups = (await managerJiraCommands?.automatedWorkGroups({ tenantId: TENANT_ID, projectId: project.id }) ?? [])
          .filter(group => group.managerId === project.team.manager?.id);
        const managedWorkIds = new Set(managedGroups.flatMap(group => group.workItemIds));
        const managedSubmissionIds = new Set(managedGroups.flatMap(group => group.workItemIds.filter(id => !group.manualWorkItemIds.includes(id))));
        timing.mark("roomProjectionMs");
        let roomEntriesSinceCheckpoint = 0;
        for (const message of channel?.messages ?? []) {
          if (++roomEntriesSinceCheckpoint === 64) { await checkpoint(2); roomEntriesSinceCheckpoint = 0; }
          // A prior owner's question must not mask an interruption on a later assignment.
          const update = message.consultantUpdate;
          const assignment = update && assignments.get(update.workItemId);
          if (update && assignment?.owner.kind === "agent" && assignment.owner.id === message.authorId &&
              message.committedAt >= assignment.assignedAt) {
            updates.set(update.workItemId, { kind: update.kind, committedAt: message.committedAt });
          }
          // Reconcile automatic submissions through their lifecycle policy after activation.
          // Questions, blockers, explicit review and actual failed settlement still get attention.
          if (message.consultantUpdate?.kind === "submission" && managedSubmissionIds.has(message.consultantUpdate.workItemId)) {
            const state = recoveryWorkById.get(message.consultantUpdate.workItemId);
            if (state && !state.executionContract?.humanDirection && !state.executionContract?.reviewTask) continue;
          }
          if (
            message.humanCommand !== undefined || message.humanDecisionRef !== undefined || humanWorkIds.has(message.consultantUpdate?.workItemId ?? "") ||
            (message.body === undefined &&
              (message.attachments?.length ?? 0) === 0) ||
            isInternalProjectRoomAuthor(message.authorId) ||
            (message.authorId === project.team.manager?.id &&
              message.consultantUpdate === undefined) ||
            message.consultantUpdate?.kind === "progress"
          ) {
            continue;
          }
          const sourceKind =
            message.authorKind === "human"
              ? "humanMessage"
              : "consultantUpdate";
          stage = `startupRecovery:${sourceKind}`;
          operationId = message.messageId;
          const known = attentionBySource.get(message.messageId);
          if (known?.projectId === project.id && known.sourceId === message.messageId && known.sourceKind === sourceKind) {
            existingAttention += 1;
            continue;
          }
          // Missing or mismatched identity still goes through the authoritative
          // service and its ordinary conflict/idempotency fences before effects.
          await checkpoint(2); roomEntriesSinceCheckpoint = 0;
          const reconciled = await managerAttention.reconcilePending(
            {
              sourceId: message.messageId,
              sourceKind,
              ...(channel && isOpeningBuild(message, channel.messages) ? { sessionKind: "project" as const } : {}),
              ...(sourceKind !== "humanMessage" || project.team.manager === undefined ? {} : { agentInput: {
                agentId: project.team.manager.id, ...(message.agentInput === undefined ? {} : { agentAttemptId: message.agentInput.agentAttemptId }), version: 1, state: "queued" as const } }),
              ...(message.consultantUpdate === undefined
                ? {}
                : {
                    consultantUpdate: {
                      authorId: message.authorId,
                      workItemId: message.consultantUpdate.workItemId,
                      kind: message.consultantUpdate.kind,
                      summary: message.consultantUpdate.summary,
                      artifactRefs: [
                        ...(message.consultantUpdate.artifactRefs ?? []),
                      ],
                      checkRefs: [
                        ...(message.consultantUpdate.checkRefs ?? []),
                      ],
                      evidenceRefs: [
                        ...(message.consultantUpdate.evidenceRefs ?? []),
                      ],
                      risks: [...(message.consultantUpdate.risks ?? [])],
                      ...(message.consultantUpdate.suggestedRespondent === undefined
                        ? {}
                        : {
                            suggestedRespondent:
                              message.consultantUpdate.suggestedRespondent,
                          }),
                      committedAt: message.committedAt,
                    },
                  }),
            },
            managerAttentionAuthority(project.id, message.messageId),
          );
          if (reconciled.outcome === "existing") existingAttention += 1;
          else recreatedAttention += 1;
        }
        stage = "startupRecovery:interruptedAttention";
        for (const state of candidates.filter(state => state.executionContract?.humanDirection === undefined && (workExecutor?.recover === undefined ||
          state.kind === "epic" || state.kind === "feature" || state.executionContract === undefined))) {
          if (managedWorkIds.has(state.id)) {
            if (state.kind === "epic" || state.kind === "feature") continue;
            const activation = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
            if (activation) observations.set(state.id, activation);
            // Only suppress attention when routine settlement can deliver the saved
            // failure or resume a never-started dispatch. An executed attempt with
            // no recovery adapter still needs a visible recovery decision.
            if (activation?.status === "failed" || activation?.status === "retry" ||
                activation?.status === "pending" && activation.executionStarted === false) continue;
            const owner = state.assignments.findLast(value => value.active);
            const terminal = owner?.owner.kind === "agent" ? channel?.messages.findLast(message =>
              message.authorId === owner.owner.id && message.consultantUpdate?.workItemId === state.id &&
              message.committedAt >= owner.assignedAt) : undefined;
            if (activation?.status === "completed" && ["blocked", "question"].includes(terminal?.consultantUpdate?.kind ?? "")) {
              // This execution ended with an addressed decision, not an interruption.
              // Its durable typed attention above owns delivery, including a held self-blocker.
              const sourceId = `reconciliation:${state.id}:${state.version}`;
              const duplicate = await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id, sourceId });
              if (duplicate?.status === "pending" && duplicate.workActivationFailure === undefined)
                await managerAttention.consume(sourceId, managerAttentionAuthority(project.id, sourceId));
              continue;
            }
          }
          const sourceId = `reconciliation:${state.id}:${state.version}`;
          operationId = sourceId;
          const reconciled = await managerAttention.reconcilePending(
            { sourceId, sourceKind: "reconciliation" },
            managerAttentionAuthority(project.id, sourceId),
          );
          if (reconciled.outcome === "existing") existingAttention += 1;
          else recreatedAttention += 1;
        }
        stage = "startupRecovery:stalledTask";
        stalledTasks = await recoverStalledTaskAttention(project, candidates,
          recoveryAttention, checkpoint, observations);
        const workCounts = await recordStartupWork(project.id, candidates, observations, updates);
        timing.mark("attentionRecoveryMs");
        await checkpoint(3);
        stage = "startupRecovery:commandReceiptRead";
        operationId = `project-reconciliation:${project.id}`;
        const commandReceipts = await managerAttention.recentCommandReceipts({
          tenantId: TENANT_ID,
          projectId: project.id,
        });
        const recoveryJira = projectJira(recoveryJiraSources, {
          asOfPosition: humanSnapshot.nextAfter ?? "0", asOf: now(), truncated: false,
        });
        for (const receipt of commandReceipts) {
          await checkpoint(3);
          stage = "startupRecovery:commandReceiptQueue";
          operationId = receipt.receiptId;
          await queueCommittedManagerReceipt(
            project.id,
            receipt,
            "reconciliation",
            recoveryJira,
          );
        }
        timing.mark("commandReceiptsMs");
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "PROJECT_STARTUP_RECONCILIATION_COMPLETED",
          subsystem: "collaboration",
          stage: "startupRecovery",
          projectId: project.id,
          operationId: `project-reconciliation:${project.id}`,
          correlationId,
          outcome: "succeeded",
          durationMs: timing.elapsed(),
          counters: {
            ...timing.counters,
            messagesVisited,
            interruptedWork: workCounts.interruptedWork,
            existingAttention,
            recreatedAttention,
            stalledTasks,
            commandReceipts: commandReceipts.length,
            requirementDecisionsRecreated,
          },
        });
      } catch (error) {
        if (closing && error instanceof Error && error.message === "PROJECT_RECOVERY_CANCELLED") throw error;
        await recordDiagnostic(options.diagnostics, {
          severity: "error",
          code: "PROJECT_STARTUP_RECONCILIATION_FAILED",
          subsystem: "collaboration",
          stage,
          projectId: project.id,
          operationId,
          correlationId,
          outcome: "failed",
          reasonCode: safeReasonCode(error),
          retryable: true,
          durationMs: timing.elapsed(),
          counters: {
            ...timing.counters,
            messagesVisited,
            existingAttention,
            recreatedAttention,
            requirementDecisionsRecreated,
          },
        });
        throw error;
      }
    }
  };

  /** Requeue committed addressed responses that have no delivery settlement, preserving human decision attribution. */
  const recoverManagerConsultantResponses = async (
    project: RegisteredProject,
    channel: Awaited<ReturnType<CollaborationService["readChannel"]>>,
  ): Promise<number> => {
    let recovered = 0;
    for (const message of channel?.messages ?? []) {
      for (const response of message.managerConsultantResponses ?? []) {
        const settlement = await consultantResponseDeliveries.read(
          message.messageId,
          response.clientRef,
          consultantResponseDeliveryAuthority(project.id, message.messageId),
        );
        if (settlement !== undefined) continue;
        queueManagerConsultantResponse({
          project,
          ...(message.authorKind === "human" && message.humanDecisionRef !== undefined ? { decisionAuthority: "human" as const } : {}),
          sourceMessageId: message.messageId,
          responseMessageId: message.messageId,
          content: message.body ?? "",
          response,
        });
        recovered += 1;
      }
    }
    return recovered;
  };

  /** Queue only unsettled participants in each active consultation’s current round. */
  const recoverProjectConsultations = async (
    project: RegisteredProject,
  ): Promise<number> => {

    const consultations = projectConsultations((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events)
      .map(managerVisibleConsultation);
    let recovered = 0;
    for (const consultation of consultations) {
      if (consultation.status !== "active") continue;
      const settled = new Set([
        ...consultation.responses.filter(({ round }) =>
          round === (consultation.currentRound ?? 1)).map(({ participantId }) => participantId),
        ...consultation.failures.filter(({ round }) =>
          (round ?? 1) === (consultation.currentRound ?? 1)).map(({ participantId }) => participantId),
      ]);
      for (const participant of consultation.specification.participants) {
        if (settled.has(participant.logicalAgentId)) continue;
        queueConsultationActivation(project, {
          consultationId: consultation.id,
          participantId: participant.logicalAgentId,
          round: consultation.currentRound ?? 1,
        });
        recovered += 1;
      }
    }
    return recovered;
  };

  /** Recover existing started Tasks under current owner, contract and dependency fences; skip active or never-started attempts. */
  // ADR-257: retained consultant attempts are resumed by one coordinator; this root binds its ports.
  const taskRecovery = new TaskRecoveryCoordinator({
    providerWaits,
    taskBudgetReached: async (projectId, taskId) => (await taskTokenBudget.status({ tenantId: TENANT_ID, projectId, taskId })).reached,
    recoveryChannel: async projectId => await collaboration.readChannel(projectRoomChannelId(TENANT_ID, projectId), {
      tenantId: TENANT_ID, projectId, actorId: SUBJECT_ID, actorKind: "human",
      correlationId: `correlation:provider-reset:${projectId}`, classification: ["internal"],
    }) ?? undefined,
    paused: (projectId, agentId) => executionControl.paused(projectId, agentId),
    resumeReceipt: (projectId, agentId, taskId, attemptId) => executionControl.resumeReceipt(projectId, agentId, taskId, attemptId),
    localModelEndpoint,
    executor: () => workExecutor,
    slots: subagentTurnSlots,
    recoveryStates: projectId => readLatestRecoveryWorkItemStates({ events, projectId }),
    isManagedActivation: isManagedCodingActivation,
    activationInProgress: (projectId, workItemId, version) => taskActivationOwner.active(projectId, workItemId, version),
    restoreHumanHold: taskActivationOwner.restoreHumanHold.bind(taskActivationOwner),
    activationObservation: (projectId, workItemId, generation) => managedTaskActivations.observation(TENANT_ID, projectId, workItemId, generation),
    ownerHasLiveAttempt: (projectId, agentId) =>
      agentAttemptControls?.observeActiveAttempts(projectId).some(control => control.agentId === agentId) === true,
    projectActive: project => activatedProjects.get(project.id) === project.revision,
    readWorkItem: (project, sourceId, workItemId) => interruptedWorkItems.read(workItemId, managerJiraAuthority(project, sourceId)),
    settled: async (project, sourceId) => {
      const priorAttention = await managerAttention.read({ tenantId: TENANT_ID, projectId: project.id, sourceId });
      if (priorAttention?.status === "pending") {
        await managerAttention.consume(sourceId, managerAttentionAuthority(project.id, sourceId));
      }
    },
    blocked: async ({ project, state, ownerId, sourceId, reasonCode }) => {
      // Do not manufacture Manager attention for a human-authored command.
      if (state.executionContract?.humanDirection !== undefined) {
        await recordHumanCommandReceipt(project, state.executionContract.humanDirection.sourceMessageId, state.id, "rejected", reasonCode, sourceId);
        return;
      }
      await managerAttention.recordPending({ sourceId, sourceKind: "reconciliation", workActivationFailure: {
        attentionSourceId: sourceId, workItemId: state.id, workItemVersion: state.version,
        agentId: ownerId, reasonCode, failedAt: now(),
      } }, managerAttentionAuthority(project.id, sourceId));
      queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: sourceId, content: "", trigger: "reconciliation" });
    },
    record: event => recordDiagnostic(options.diagnostics, event),
    reasonCode: safeReasonCode,
  });
  /** Human pause status follows runtime and preparation truth; holding queued work alone is already paused. */
  const readExecutionControl = async (projectId: string, agentId: string): Promise<import("@orchestra/schemas/wire/agent-execution-control").AgentExecutionControl> => {
    const intent = await executionControl.read(projectId, agentId);
    const heldByProfile = subagentProfileId(agentId) !== agentId && (await executionControl.read(projectId, subagentProfileId(agentId))).paused;
    const matches = (id: string) => id === agentId || subagentProfileId(id) === agentId;
    const project = (await loadRegistry()).projects.find(value => value.id === projectId);
    if (project?.team.manager !== undefined) projectManagerIds.set(projectId, project.team.manager.id);
    const active = agentAttemptControls?.observeActiveAttempts(projectId).some(control => matches(control.agentId)) === true ||
      taskActivationOwner.busyAgent(projectId, agentId) || taskRecovery.busyAgent(projectId, agentId) || consultantResponseOwner.busyAgent(projectId, agentId) ||
      project?.team.manager?.id === agentId && managerTurnOwner.executing(projectId);
    return { agentId: intent.agentId, version: intent.version, paused: intent.paused || heldByProfile, ...(heldByProfile ? { heldByProfile: true } : {}), state: !intent.paused && !heldByProfile ? "running" : active ? "pausing" : "paused" };
  };
  const executionControlRuns = new Map<string, Promise<void>>();
  /** Only the human's named hold changes; other profiles keep working. Resume reuses current Task facts and receipts. */
  const applyExecutionControl = (projectId: string, agentId: string, paused: boolean): Promise<void> => {
    const key = JSON.stringify([projectId, agentId]);
    const prior = executionControlRuns.get(key) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(async () => {
      if ((await executionControl.read(projectId, agentId)).paused !== paused) return;
      const project = (await loadRegistry()).projects.find(value => value.id === projectId);
      if (project === undefined) return;
      const matches = (id: string) => id === agentId || subagentProfileId(id) === agentId;
      const states = await readLatestRecoveryWorkItemStates({ events, projectId });
      const owned = states.filter(state => { const owner = state.assignments.findLast(value => value.active)?.owner;
        return owner?.kind === "agent" && matches(owner.id) && state.lifecycle === "IN_PROGRESS"; });
      if (paused) {
        subagentTurnSlots.pause(projectId, new Set(owned.map(state => state.id)), agentId);
        const stops = await Promise.allSettled((agentAttemptControls?.observeActiveAttempts(projectId).filter(control => matches(control.agentId)) ?? [])
          .map(control => agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId, agentId: control.agentId,
            agentAttemptId: control.agentAttemptId, expectedVersion: 1, idempotencyKey: `pause:${agentId}:${control.agentAttemptId}` })));
        const rejected = stops.find(stop => stop.status === "rejected");
        if (rejected?.status === "rejected") throw rejected.reason;
        return;
      }
      await managerTurns?.refreshInstalledRuntimes?.(projectId, agentId);
      if (activatedProjects.get(projectId) !== project.revision) await activateProject(projectId);
      if (project.team.manager?.id === agentId) {
        managerTurnOwner.resume(projectId);
        void managerTurnOwner.recover(projectId).catch(error => recordDiagnostic(options.diagnostics, {
          severity: "warning", code: "AGENT_RESUME_FAILED", subsystem: "runtime", stage: "executionControl", projectId,
          reasonCode: safeReasonCode(error), retryable: true }));
      }
      const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, projectId), { tenantId: TENANT_ID, projectId,
        actorId: SUBJECT_ID, actorKind: "human", correlationId: `execution-resume:${agentId}`, classification: ["internal"] });
      const owners = new Set(owned.flatMap(state => state.assignments.findLast(value => value.active)?.owner.id ?? []));
      await taskRecovery.queue(project, channel ?? undefined, { resumeAfterPause: owners, eligibleAgentIds: new Set([...owners].map(subagentProfileId)) });
      // A queued activation has no provider receipt. Rebuild only its existing exact packet, without assigning new work.
      for (const state of owned) {
        const owner = state.assignments.findLast(value => value.active)!.owner;
        const contract = state.executionContract;
        if (contract === undefined || state.waitKind !== "NONE" || state.kind === "epic" || state.kind === "feature" ||
          managerJiraCommands === undefined || project.team.manager === undefined ||
          await workExecutor?.taskActivationState?.({ projectId, workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) !== "notStarted") continue;
        const sourceId = contract.humanDirection?.sourceMessageId ?? `execution-resume:${state.id}`;
        const activation = await managerJiraCommands.activationForHandover({ tenantId: TENANT_ID, projectId, sourceMessageId: sourceId,
          managerId: project.team.manager.id, state, targetAgentId: owner.id, kind: state.kind, taskAction: contract.action,
          acceptanceCriteria: contract.acceptanceCriteria, evidenceRequirements: contract.evidenceRequirements, stopCondition: contract.stopCondition,
          authority: contract.humanDirection === undefined ? managerJiraAuthority(project, sourceId) : humanJiraAuthority(project, sourceId) });
        if (activation !== undefined) queueManagerActivation({ project, sourceMessageId: sourceId, activation });
      }
      await recoverManagerConsultantResponses(project, channel);
      subagentTurnSlots.admitQueued();
      // No attention is created while paused. Recheck after the human resumes
      // the Manager even if there was no queued turn to restart the quiet timer.
      if (project.team.manager?.id === agentId && latestJourneyMode(channel?.messages ?? []) === "oneShot") {
        scheduleOneShotCheck(project);
      }
    });
    executionControlRuns.set(key, run);
    void run.finally(() => { if (executionControlRuns.get(key) === run) executionControlRuns.delete(key); }).catch(() => undefined);
    return run;
  };

  const queueCurrentTaskRecovery = (
    project: RegisteredProject,
    channel: Awaited<ReturnType<CollaborationService["readChannel"]>>,
    excludedWorkItems: ReadonlySet<string> = new Set(),
    eligibleAgentIds?: ReadonlySet<string>,
    retryAfterReadiness = false,
  ): Promise<ReadonlySet<string>> => taskRecovery.queue(project, channel ?? undefined, {
    excluded: excludedWorkItems,
    ...(eligibleAgentIds === undefined ? {} : { eligibleAgentIds }),
    afterReadiness: retryAfterReadiness,
  });

  /** Resume exact retained Tasks when their selected ACP route becomes ready in an already active project. */
  recoverConsultantTasksForReadyRuntimes = async routes => {
    const current = await loadRegistry();
    for (const project of current.projects) {
      if (activatedProjects.get(project.id) !== project.revision) continue;
      const eligibleAgentIds = new Set([project.team.manager, ...project.team.consultants]
        .filter((agent): agent is NonNullable<typeof agent> => agent !== undefined &&
          ManagerRuntimeReadinessTransitions.matches(routes, agent))
        .map(agent => agent.id));
      if (eligibleAgentIds.size === 0) continue;
      const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), {
        tenantId: TENANT_ID,
        projectId: project.id,
        actorId: SUBJECT_ID,
        actorKind: "human",
        correlationId: `correlation:runtime-readiness-recovery:${project.id}`,
        classification: ["internal"],
      });
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "CODING_AGENT_READINESS_RECOVERY_STARTED",
        subsystem: "runtime",
        stage: "runtimeReadiness",
        projectId: project.id,
        operationId: `runtime-readiness-recovery:${project.id}:${project.revision}`,
        counters: { eligibleAgents: eligibleAgentIds.size },
      });
      const recovered = await queueCurrentTaskRecovery(project, channel, new Set(), eligibleAgentIds, true);
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "CODING_AGENT_READINESS_RECOVERY_FINISHED",
        subsystem: "runtime",
        stage: "runtimeReadiness",
        projectId: project.id,
        operationId: `runtime-readiness-recovery:${project.id}:${project.revision}`,
        counters: { selectedTasks: recovered.size },
      });
    }
  };

  const startupRecovery = new ProjectStartupRecovery({
    recover: reconcileInterruptedWork,
    yield: () => new Promise<void>(resolve => setImmediate(resolve)),
    changed: projectId => projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }),
    reason: safeReasonCode,
  });

  /** Transient start failures keep the existing backoff. A confirmed sign-in
   * failure has no timer. The user's next sign-in, team change or explicit
   * retry can recheck admission for this requested project revision. */
  const scheduleProjectActivationRetry = (projectId: string, revision: number, reasonCode: string,
    recovery: { readonly managerFailureAfterTeamChange?: boolean }): { readonly attempts: number; readonly delayMs: number } | undefined => {
    if (closing || requestedProjectActivations.get(projectId) !== revision || activatedProjects.get(projectId) === revision) return undefined;
    const prior = projectActivationFailures.get(projectId);
    const attempts = (prior?.revision === revision ? prior.attempts : 0) + 1;
    const delayMs = PROJECT_ACTIVATION_RETRY_DELAYS_MS[Math.min(attempts, PROJECT_ACTIVATION_RETRY_DELAYS_MS.length) - 1]!;
    const failedAt = (options.projectActivationRetryTiming?.now ?? now)();
    if (requiresProviderSignIn(reasonCode)) {
      projectActivationFailures.set(projectId, { revision, reasonCode, failedAt, attempts: 0 });
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
      return undefined;
    }
    const retryAt = new Date(Date.parse(failedAt) + delayMs).toISOString();
    projectActivationFailures.set(projectId, { revision, reasonCode, failedAt, attempts, retryAt });
    projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
    void (options.projectActivationRetryTiming?.waitUntil ?? waitForDeadline)(retryAt).then(async ready => {
      // A newer failure, a start meanwhile or a changed request supersedes this try.
      if (!ready || closing || projectActivationFailures.get(projectId)?.retryAt !== retryAt ||
        requestedProjectActivations.get(projectId) !== revision || activatedProjects.get(projectId) === revision) return;
      await activateProject(projectId, recovery);
    }).catch(async (error: unknown) => {
      await recordDiagnostic(options.diagnostics, { severity: "error", code: "PROJECT_ACTIVATION_RETRY_FAILED", subsystem: "runtime",
        stage: "rosterPreparation", projectId, reasonCode: safeReasonCode(error), retryable: true });
    });
    return { attempts, delayMs };
  };

  /** Prepare the requested project revision and MCP bindings, then replay authorized pending delivery and lifecycle work after activation. */
  const activateProject = async (
    projectId: string,
    recovery: { readonly managerFailureAfterTeamChange?: boolean } = {},
  ): Promise<void> => {
    const timing = startupStageTimer();
    await startupRecovery.ensure(projectId);
    timing.mark("recoveryWaitMs");
    const current = await loadRegistry();
    const project = current.projects.find(({ id }) => id === projectId);
    if (project === undefined) throw new Error("PROJECT_REGISTRY_SCOPE_MISSING");
    if ((requestedProjectActivations.get(projectId) ?? 0) > project.revision) return;
    requestedProjectActivations.set(projectId, project.revision);
    if (activatedProjects.get(projectId) === project.revision) return;
    if (projectActivationRuns.has(projectId)) {
      pendingProjectActivations.add(projectId);
      return;
    }

    const activation = (async () => {
      await Promise.all([mcpProjects.start(projectId), projectApproval.read(projectId)]);
      timing.mark("bindingsMs");
      if (project.team.manager !== undefined) {
        await managerTurns?.refreshInstalledRuntimes?.(projectId, project.team.manager.id, { deferOtherProfiles: true });
      }
      timing.mark("runtimeDiscoveryMs");
      if (managerTurns?.prepare !== undefined && project.team.manager !== undefined) {
        await prepareManagerCommunication(projectId, "PROJECT_ROSTER_RUNTIME_NOT_READY");
      }
      timing.mark("managerPreparationMs");
      const latest = await loadRegistry();
      if (closing || requestedProjectActivations.get(projectId) !== project.revision || !latest.projects.some(
        ({ id, revision }) =>
          id === projectId && revision === project.revision,
      )) return;
      if (!activatedProjects.has(projectId)) projectActiveSince.set(projectId, now());
      activatedProjects.set(projectId, project.revision);
      projectActivationFailures.delete(projectId);
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
      await taskTakeoverDecisions.reconcile(project);
      const channel = await collaboration.readChannel(
        projectRoomChannelId(TENANT_ID, projectId),
        {
          tenantId: TENANT_ID,
          projectId,
          actorId: SUBJECT_ID,
          actorKind: "human",
          correlationId: `correlation:project-activation:${projectId}`,
          classification: ["internal"],
        },
      );
      if (latestJourneyMode(channel?.messages ?? []) === "oneShot") void queueWaitSweep(project, true);
      const savedCommands = await managerHierarchyJournal.projectCommands({ tenantId: TENANT_ID, projectId });
      providerWaits.restoreInterruptions(projectId, savedCommands);
      const replyCommands = savedCommands.filter(({ command }) => command["commandKind"] === "humanTaskReply" && command["actorId"] === SUBJECT_ID);
      const recoveringTasks = new Set(await queueCurrentTaskRecovery(project, channel,
        new Set(replyCommands.map(({ command }) => (command["envelope"] as unknown as HumanTaskFollowupEnvelope).workItemId))));
      timing.mark("taskRecoveryMs");
      for (const message of channel?.messages ?? []) {
        if (message.authorKind === "human" && message.humanCommand !== undefined) await dispatchHumanMessage(project, message);
      }
      for (const pendingCommand of await managerHierarchyJournal.pending({ tenantId: TENANT_ID, projectId })) {
        const command = pendingCommand.command;
        if (command["commandKind"] === "humanTaskReply" && command["actorId"] === SUBJECT_ID) {
          const consultation = projectConsultations((await readSnapshotEvents({ projectId: project.id, activityLimit: 1 })).events)
            .find(({ sourceMessageId }) => sourceMessageId === pendingCommand.sourceMessageId);
          if (consultation !== undefined && consultation.status !== "active") {
            await applyHumanTaskFollowup(project, pendingCommand.sourceMessageId, consultation.responses[0], consultation.failures[0]?.reasonCode);
          }
          continue;
        }
        if (command["commandKind"] !== "humanProjectDecision" || command["actorId"] !== SUBJECT_ID) continue;
        await submitHumanProjectCommand({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, projectId, projectRevision: Number(command["projectRevision"]), idempotencyKey: String(command["idempotencyKey"]), decision: command["wireDecision"] ?? command["decision"],
          ...(command["replyToMessageId"] === undefined ? {} : { replyToMessageId: String(command["replyToMessageId"]) }) });
      }
      // A committed merge click retains delivery authority across a restart,
      // including a crash after Task creation but before executor activation.
      for (const saved of await managerHierarchyJournal.completed({ tenantId: TENANT_ID, projectId })) {
        const command = saved.command;
        if (command["commandKind"] !== "humanProjectDecision" || command["actorId"] !== SUBJECT_ID ||
          !String(command["idempotencyKey"]).startsWith("git-merge:") || Number(command["projectRevision"]) !== project.revision ||
          managerJiraCommands === undefined || project.team.manager === undefined) continue;
        const receipts = saved.result?.["receipts"] as unknown as readonly ManagerCommandReceipt[] | undefined;
        const taskId = receipts?.find(receipt => receipt.clientRef === "projectWork" && receipt.status === "committed")?.workItemId;
        if (taskId === undefined) continue;
        const authority = humanJiraAuthority(project, saved.sourceMessageId);
        const state = await interruptedWorkItems.read(taskId, authority);
        const owner = state?.assignments.findLast(value => value.active)?.owner;
        const contract = state?.executionContract;
        if (state?.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || contract === undefined || owner?.kind !== "agent" ||
          contract.humanDirection?.sourceMessageId !== saved.sourceMessageId || state.kind === "epic" || state.kind === "feature" ||
          await workExecutor?.taskActivationState?.({ projectId, workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) !== "notStarted") continue;
        const activation = await managerJiraCommands.activationForHandover({ tenantId: TENANT_ID, projectId,
          sourceMessageId: saved.sourceMessageId, managerId: project.team.manager.id, state, targetAgentId: owner.id,
          kind: state.kind, taskAction: contract.action, acceptanceCriteria: contract.acceptanceCriteria,
          evidenceRequirements: contract.evidenceRequirements, stopCondition: contract.stopCondition, authority });
        if (activation !== undefined) queueManagerActivation({ project, sourceMessageId: saved.sourceMessageId, activation });
      }
      // The durable reply authorizes delivery of this exact successor, even if the
      // process stopped after its handover receipt and before any runtime started.
      for (const { command, sourceMessageId } of replyCommands) {
        const envelope = command["envelope"] as unknown as HumanTaskFollowupEnvelope;
        const state = await interruptedWorkItems.read(envelope.workItemId, humanJiraAuthority(project, sourceMessageId));
        if (state?.lifecycle !== "IN_PROGRESS" || state.version !== envelope.expectedVersion + 2 ||
          state.executionContract?.humanDirection?.sourceMessageId !== sourceMessageId || envelope.projectRevision !== project.revision ||
          await workExecutor?.taskActivationState?.({ projectId, workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) !== "notStarted" ||
          managerJiraCommands === undefined || project.team.manager === undefined) continue;
        const contract = state.executionContract;
        const activation = await managerJiraCommands.activationForHandover({ tenantId: TENANT_ID, projectId,
          sourceMessageId, managerId: project.team.manager.id, state, targetAgentId: envelope.agentId,
          kind: state.kind as Exclude<WorkItemState["kind"], "epic" | "feature">, taskAction: contract.action,
          acceptanceCriteria: contract.acceptanceCriteria, evidenceRequirements: contract.evidenceRequirements, stopCondition: contract.stopCondition,
          authority: humanJiraAuthority(project, sourceMessageId) });
        if (activation !== undefined) queueManagerActivation({ project, sourceMessageId, activation });
      }
      for (const id of await queueCurrentTaskRecovery(project, channel)) recoveringTasks.add(id);
      timing.mark("commandRecoveryMs");
      const humanSettlementSnapshot = await readSnapshotEvents({ projectId, activityLimit: 1 });
      for (const { state } of projectJiraSources(humanSettlementSnapshot.events)) {
        if (["VERIFYING", "CLOSED"].includes(state.lifecycle) && state.executionContract?.humanDirection !== undefined) await settleHumanTask(project, state.id);
      }
      await settleManagedTasks(project);
      timing.mark("settlementMs");
      // Read receipts after the journal so an already answered acceptance cannot restart a refused merge.
      const completedCommands = await managerHierarchyJournal.completed({ tenantId: TENANT_ID, projectId });
      const decisionReceipts = new Set((await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId })).map(({ sourceId }) => sourceId));
      // ADR-373: an acceptance the Agent made while checks ran survives a restart; its result settles when the checks end.
      for (const kept of keptCheckAcceptances(completedCommands, decisionReceipts)) {
        const key = `${projectId}\0${kept.workItemId}`;
        if (pendingCheckAccepts.has(key)) continue;
        const state = await interruptedWorkItems.read(kept.workItemId, humanJiraAuthority(project, `project-checks:${kept.workItemId}`));
        if (state?.lifecycle !== "VERIFYING" || state.version !== kept.expectedVersion) continue;
        pendingCheckAccepts.set(key, kept);
        void settleAfterChecks(projectId, kept.workItemId);
      }
      // ADR-382: a decision waiting in a subagent's inbox outlives a restart or a new project revision. Every project start queues
      // those whose Task is still at the generation and submission they were made for and that have no receipt yet (one still in the
      // inbox is kept once); each applies once that subagent has no turn. The others were applied or moved on.
      for (const decision of queuedAgentDecisions(projectId, completedCommands)) {
        if (decisionReceipts.has(decision.sourceId)) continue;
        const state = await interruptedWorkItems.read(decision.workItemId, managerJiraAuthority(project, decision.sourceId)).catch(() => undefined);
        if (state?.assignmentGeneration !== decision.generation || state.submissions.at(-1)?.id !== decision.submissionId) continue;
        subagentInbox.queue(decision);
      }
      const pending = await managerAttention.pending({
        tenantId: TENANT_ID,
        projectId,
      });
      const failedSourceMessageIds = new Set(pending.flatMap(attention =>
        attention.sourceKind === "managerTurnFailure" && attention.managerTurnFailure !== undefined
          ? [attention.managerTurnFailure.sourceMessageId] : []));
      timing.mark("pendingDecisionsMs");
      // ADR-373: only a wake-up's latest failure owns its recovery. One an interruption left pending behind a later one is
      // retired here, so it neither continues on its own nor holds Retry back.
      const supersededFailures = new Set(supersededManagerTurnFailures(pending.flatMap(attention =>
        attention.sourceKind === "managerTurnFailure" && attention.managerTurnFailure !== undefined ? [attention.managerTurnFailure] : []))
        .map(({ attentionSourceId }) => attentionSourceId));
      let released = 0;
      for (const attention of pending) {
        if (attention.sourceKind === "reconciliation" && attention.workActivationFailure === undefined &&
            [...recoveringTasks].some(id => attention.sourceId.startsWith(`reconciliation:${id}:`))) continue;
        if (attention.sourceKind === "managerTurnFailure") {
          if (supersededFailures.has(attention.sourceId)) {
            await managerAttention.consume(attention.sourceId, managerAttentionAuthority(projectId, attention.sourceId)).catch(async (error: unknown) => {
              await recordDiagnostic(options.diagnostics, { severity: "warning", code: "MANAGER_TURN_FAILURE_RETIRE_FAILED", subsystem: "collaboration",
                stage: "startupRecovery", projectId, operationId: attention.sourceId, reasonCode: safeReasonCode(error), retryable: true });
            });
          // ADR-373: a stopped turn due to continue while the project was not running continues at its saved time, or now.
          } else if (attention.managerTurnFailure !== undefined) scheduleManagerTurnContinuation(project, attention.managerTurnFailure);
          continue;
        }
        // A crash can retain both records between saving failure and retiring
        // its source. Only the failure's exact recovery path may resume it.
        if (failedSourceMessageIds.has(attention.sourceId)) continue;
        if (await suppressRoutineProgressAttention(projectId, attention)) continue;
        const message = channel?.messages.find(
          ({ messageId }) => messageId === attention.sourceId,
        );
        if (attention.sourceKind === "humanMessage" && wakeUpSessionKind(attention) === "human" && message !== undefined &&
            project.team.manager !== undefined) await humanAgentInputs.deliver({
          projectId, sourceId: attention.sourceId, agentId: project.team.manager.id, content: message.body ?? "",
          attachments: (message.attachments?.length ?? 0) > 0, ...(message.agentInput === undefined ? {} : { intent: message.agentInput }) });
        else {
          const receipt = attention.sourceKind === "commandReceipt" ? await managerAttention.readCommandReceipt({
            tenantId: TENANT_ID, projectId, receiptId: attention.sourceId,
          }) : undefined;
          const mergeConflict = receipt !== undefined && isMergeConflictReceipt(receipt);
          queueManagerDrivenTurn?.({
            projectId,
            sourceMessageId: attention.sourceId,
            content: mergeConflict ? receipt.reason : message?.body ?? "",
            trigger: attention.sourceKind,
            // ADR-393: a human decision the coordinator acts on returns to the project lane.
            sessionKind: wakeUpSessionKind(attention),
            ...(mergeConflict ? { mergeConflict: true } : {}),
          });
        }
        released += 1;
      }
      if (recovery.managerFailureAfterTeamChange === true || project.team.manager !== undefined &&
          (await executionControl.read(projectId, project.team.manager.id)).resumeFailures.length > 0) {
        const retriedManagerSources = await queueManagerFailureRecovery(project);
        released += retriedManagerSources;
      }
      const recoveredResponses = await recoverManagerConsultantResponses(
        project,
        channel,
      );
      const recoveredConsultations = await recoverProjectConsultations(project);
      timing.mark("releaseMs");
      if (latestJourneyMode(channel?.messages ?? []) === "oneShot") scheduleOneShotCheck(project);
      await recordDiagnostic(options.diagnostics, {
        severity: "info",
        code: "PROJECT_ACTIVATION_ATTENTION_RELEASED",
        subsystem: "collaboration",
        stage: "startupRecovery",
        projectId,
        operationId: `project-activation:${projectId}`,
        durationMs: timing.elapsed(),
        counters: {
          ...timing.counters,
          pendingAttention: released,
          pendingConsultantResponses: recoveredResponses,
          pendingConsultations: recoveredConsultations,
        },
      });
    })();
    projectActivationRuns.set(projectId, activation);
    void activation.catch(async (error: unknown) => {
      const reasonCode = executionFailureOf(error)?.cause ?? safeReasonCode(error);
      const retry = scheduleProjectActivationRetry(projectId, project.revision, reasonCode, recovery);
      await recordDiagnostic(options.diagnostics, {
        severity: "error",
        code: "PROJECT_ROSTER_RUNTIME_PREPARATION_FAILED",
        subsystem: "runtime",
        stage: "rosterPreparation",
        projectId,
        operationId: `project-roster-runtime:${projectId}`,
        correlationId: `correlation:project-roster-runtime:${projectId}`,
        reasonCode,
        retryable: retry !== undefined,
        durationMs: timing.elapsed(),
        counters: { ...timing.counters, ...(retry === undefined ? {} :
          { activationAttempt: retry.attempts, retryAfterSeconds: retry.delayMs / 1000 }) },
      });
    }).finally(async () => {
      if (projectActivationRuns.get(projectId) === activation) {
        projectActivationRuns.delete(projectId);
        // A team edit/readiness transition can arrive during preparation. Complete
        // that explicit continuation once; a failed unchanged setup never loops.
        const pending = pendingProjectActivations.delete(projectId);
        if (!closing && pending && requestedProjectActivations.has(projectId)) {
          await activateProject(projectId, recovery);
        }
      }
    }).catch(async (error: unknown) => {
      await recordDiagnostic(options.diagnostics, {
        severity: "error", code: "PROJECT_ROSTER_RUNTIME_PREPARATION_FAILED", subsystem: "runtime",
        stage: "rosterPreparation", projectId, reasonCode: safeReasonCode(error), retryable: true,
      });
    });
  };

  /** Replay each staffing transition from its complete project-feed history. */
  const readTransitions = async (
    projectId: string,
  ): Promise<readonly TransitionModel[]> => {
    const grouped = new Map<string, { readonly payload: unknown }[]>();
    await visitCompleteProjectFeed({
      events,
      tenantId: TENANT_ID,
      projectId,

      /** Group only staffing-transition events for aggregate replay. */
      visit(event) {
        if (event.aggregate.type === "staffing_transition") {
          const bucket = grouped.get(event.aggregate.id) ?? [];
          bucket.push({ payload: event.payload });
          grouped.set(event.aggregate.id, bucket);
        }
        return false;
      },
    });
    return [...grouped.values()].map((history) =>
      replayStaffingTransition(history)
    );
  };

  /** Load the authoritative registry or surface its absence explicitly. */
  const loadRegistry = async (): Promise<ProjectRegistryState> => {
    const current = await projectRegistry.load(registryAuthority());
    if (current === undefined) throw new Error("PROJECT_REGISTRY_MISSING");
    return current;
  };

  /** Test project membership in the supplied registry snapshot. */
  const hasProject = (
    current: ProjectRegistryState,
    projectId: string,
  ): boolean => current.projects.some(({ id }) => id === projectId);

  /** Attribute requirement edits and acceptance to the local human review command. */
  const humanRequirementAuthority = (projectId: string, commandId: string) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: { kind: "human" as const, id: SUBJECT_ID },
    correlationId: `correlation:requirement-review:${commandId}`,
    classification: ["internal"],
    retentionPolicyId: "retention:project-requirements",
    permissions: ["requirementSet:write", "requirementSet:accept"],
  });

  /** Attribute Plan edits and acceptance to the local human review command. */
  const humanPlanAuthority = (projectId: string, commandId: string) => ({
    tenantId: TENANT_ID,
    projectId,
    actor: { kind: "human" as const, id: SUBJECT_ID },
    correlationId: `correlation:plan-review:${commandId}`,
    classification: ["internal"],
    permissions: ["planVersion:write", "planVersion:accept"],
  });

  /** Preview the latest proposed requirement version against its accepted head, including impact hashes and acceptance blockers. */
  const requirementReviewFor = async (
    project: RegisteredProject,
    state: RequirementSetState,
    projectEvents: readonly CommittedDomainEvent[],
    source: "current" | "snapshot" = "current",
  ) => {
    const standing = [...state.standings]
      .reverse()
      .find(({ lifecycle }) => lifecycle === "proposed");
    if (standing === undefined) return undefined;
    const version = state.versions.find(({ id }) => id === standing.versionId);
    if (version === undefined) throw new Error("REQUIREMENT_REVIEW_VERSION_MISSING");
    const acceptedVersion = state.acceptedHead === undefined
      ? undefined
      : state.versions.find(({ id }) => id === state.acceptedHead?.versionId);
    const semanticDiff = computeRequirementSemanticDiff(acceptedVersion, version);
    const impactDraft = requirementImpactDraft(
      state,
      version,
      semanticDiff,
      projectEvents,
    );
    const command = {
      requirementSetId: state.id,
      versionId: version.id,
      expectedVersion: state.version,
      ...(state.acceptedHead === undefined
        ? {}
        : { parentAcceptedVersionId: state.acceptedHead.versionId }),
      impact: impactDraft,
      policyVersion: version.policyVersion,
      approvalVersion: "human-requirement-review-v1",
      reasonRef: `review:${version.id}`,
    };
    const authority = humanRequirementAuthority(project.id, `preview:${version.id}`);
    const preview: RequirementAcceptancePreview = source === "snapshot"
      ? await requirementSetService.previewSnapshotAcceptance({ state, command }, authority)
      : await requirementSetService.previewAcceptance(command, authority);
    return {
      requirementSetId: state.id,
      aggregateVersion: state.version,
      headGeneration: state.headGeneration,
      version,
      standing,
      semanticDiff: preview.semanticDiff,
      semanticDiffHash: preview.semanticDiffHash,
      impact: preview.impact,
      impactHash: preview.impact.impactHash,
      actionHash: preview.actionHash,
      impactDraft,
      blockers: {
        missingRequiredSourceKeys: preview.missingRequiredSourceKeys,
        invalidCriterionKeys: preview.invalidCriterionKeys,
        policyHold: preview.policyHold,
        requiredApprovalsSatisfied: preview.requiredApprovalsSatisfied,
        unknownImpactBlocks: preview.unknownImpactBlocks && preview.impact.unknownCategories.length > 0,
      },
    };
  };

  /** Select the last projected Requirement Set with a proposed version and build its current review. */
  const projectRequirementReview = async (
    project: RegisteredProject,
    projectEvents: readonly CommittedDomainEvent[],
  ) => {
    const proposed = [...projectRequirementSets(projectEvents)]
      .reverse()
      .find((state) => state.standings.some(({ lifecycle }) => lifecycle === "proposed"));
    return proposed === undefined
      ? undefined
      : await requirementReviewFor(project, proposed, projectEvents, "snapshot");
  };

  /** Preview the latest unaccepted Plan version and resolve assigned owner names for display. */
  const planReviewFor = async (
    project: RegisteredProject,
    state: PlanVersionState,
    source: "current" | "snapshot" = "current",
  ) => {
    const version = state.versions.at(-1);
    if (
      version === undefined ||
      state.acceptedHead?.versionId === version.id
    ) return undefined;
    const authority = humanPlanAuthority(project.id, `preview:${version.id}`);
    const preview = source === "snapshot"
      ? await planVersionService.previewSnapshotAcceptance({ state, versionId: version.id, approvalVersion: "human-plan-review-v1" }, authority)
      : await planVersionService.previewAcceptance({
        planId: state.id,
        versionId: version.id,
        expectedVersion: state.version,
        approvalVersion: "human-plan-review-v1",
      }, authority);
    return {
      planId: state.id,
      aggregateVersion: state.version,
      version: {
        ...version,
        content: {
          ...version.content,
          features: version.content.features.map((feature) => ({
            ...feature,
            ...(feature.assignedAgentId === undefined
              ? {}
              : { assignedAgentName: teamAgentName(project.team, feature.assignedAgentId) ?? "Unavailable owner" }),
          })),
        },
      },
      contentHash: preview.contentHash,
      actionHash: preview.actionHash,
    };
  };

  /** Select the last projected Plan with an unaccepted latest version for review. */
  const projectPlanReview = async (
    project: RegisteredProject,
    projectEvents: readonly CommittedDomainEvent[],
  ) => {
    const proposed = [...projectPlanVersions(projectEvents)]
      .reverse()
      .find((state) => {
        const latest = state.versions.at(-1);
        return latest !== undefined && state.acceptedHead?.versionId !== latest.id;
      });
    return proposed === undefined ? undefined : await planReviewFor(project, proposed, "snapshot");
  };

  /** Append one human requirement-review message, marking human-owned decisions for passive delivery. */
  const postHumanRequirementDecision = async (
    project: RegisteredProject,
    idempotencyKey: string,
    content: string,
    humanOwned = false,
  ): Promise<string> => await postChannelMessageWithRetry(
    collaboration,
    {
      channelId: projectRoomChannelId(TENANT_ID, project.id),
      content,
      ...(humanOwned ? { humanDecisionRef: `requirement-review:${idempotencyKey}` } : {}),
      idempotencyKey: `requirement-review:${idempotencyKey}`,
      missingChannelCode: "PROJECT_ROOM_MISSING",
    },
    {
      tenantId: TENANT_ID,
      projectId: project.id,
      actorId: SUBJECT_ID,
      actorKind: "human",
      correlationId: `correlation:requirement-review:${idempotencyKey}`,
      classification: ["internal"],
    },
  );

  /** Recover the chat message for a committed acceptance and, for agent-authored requirements, its durable Manager attention. */
  const reconcileHumanRequirementDecision = async (
    project: RegisteredProject,
    state: RequirementSetState,
    expectedIdempotencyKey: string | undefined,
    release: boolean,
  ): Promise<{
    readonly outcome: "existing" | "recreated";
    readonly status: "pending" | "consumed";
  } | undefined> => {
    const decision = committedHumanRequirementDecision(state, SUBJECT_ID);
    if (decision === undefined) return undefined;
    if (
      expectedIdempotencyKey !== undefined &&
      decision.idempotencyKey !== expectedIdempotencyKey
    ) {
      throw Object.assign(
        new Error("Requirement Set acceptance decision changed"),
        { statusCode: 409 },
      );
    }
    const humanOwned = state.versions.find(({ id }) => id === state.acceptedHead?.versionId)?.authoredBy.kind === "user";
    const messageId = await postHumanRequirementDecision(
      project,
      decision.idempotencyKey,
      decision.content,
      humanOwned,
    );
    if (humanOwned) return { outcome: "existing", status: "consumed" };
    const attention = await recordHumanDecision(project.id, messageId);
    if (release && attention.state.status === "pending") wakeForHumanDecision(project.id, messageId, decision.content);
    return {
      outcome: attention.outcome,
      status: attention.state.status,
    };
  };

  /** Restore missing requirement-decision attention from committed state without releasing Manager turns during startup. */
  const reconcileCommittedHumanRequirementDecisions = async (
    project: RegisteredProject,
    readPage = readSnapshotEvents,
  ): Promise<number> => {
    const page = await readPage({
      projectId: project.id,
      activityLimit: 1,
    });
    let recreated = 0;
    for (const state of projectRequirementSets(page.events)) {
      const reconciliation = await reconcileHumanRequirementDecision(
        project,
        state,
        undefined,
        false,
      );
      if (reconciliation?.outcome === "recreated") recreated += 1;
    }
    return recreated;
  };

  /** Hash canonical command content for approval idempotency. */
  const approvalFingerprint = (value: JsonObject): string =>
    createHash("sha256")
      .update(canonicalize(value as CanonicalValue), "utf8")
      .digest("hex");

  /** Attach project, actor and command correlation to approval operations. */
  const approvalAuthority = (
    projectId: string,
    actor: ActorRef,
    commandId: string,
  ) => ({
    tenantId: TENANT_ID,
    projectId,
    actor,
    correlationId: `correlation:approval:${commandId}`,
    classification: ["internal"],
  });

  /** Derive the requirement approval identity from its bound action hash. */
  const requirementApprovalId = (actionHash: string): string =>
    `approval:requirement:${createHash("sha256")
      .update(actionHash, "utf8")
      .digest("hex")
      .slice(0, 32)}`;

  /** Read a Requirement Set ID only from a matching parked acceptance action. */
  const approvalRequirementSetId = (
    approval: ApprovalState,
  ): string | undefined =>
    approval.parkedAction["kind"] === "acceptRequirementSet" &&
      typeof approval.parkedAction["requirementSetId"] === "string"
      ? approval.parkedAction["requirementSetId"]
      : undefined;

  /** Capture the exact requirement version and review hashes shown to the approver. */
  const requirementApprovalAction = (
    review: NonNullable<Awaited<ReturnType<typeof requirementReviewFor>>>,
  ): JsonObject => ({
    kind: "acceptRequirementSet",
    requirementSetId: review.requirementSetId,
    versionId: review.version.id,
    expectedVersion: review.aggregateVersion,
    semanticDiffHash: review.semanticDiffHash,
    impactHash: review.impactHash,
    actionHash: review.actionHash,
    subject: `Review Requirement Set version ${review.version.id}`,
    requestedAction: `Accept Requirement Set version ${review.version.id}`,
    evidenceCoordinate:
      `requirement-review:${review.requirementSetId}:${review.version.id}`,
  });

  /** Bind approval to requester, resource version, expiry, review hashes and the installed approval policy. */
  const requirementApprovalActionHash = (
    review: NonNullable<Awaited<ReturnType<typeof requirementReviewFor>>>,
    expiresAt: string,
  ): string => `sha256:${createHash("sha256")
    .update(actionHashPreimage({
      action: "acceptRequirementSet",
      actor: review.standing.changedBy.id,
      target: `${review.requirementSetId}:${review.version.id}`,
      resourceVersion: review.aggregateVersion,
      policyDecisionRef: "policy:human-requirement-review:v1",
      expiresAt,
      extra: {
        requesterKind: review.standing.changedBy.kind,
        requirementActionHash: review.actionHash,
        semanticDiffHash: review.semanticDiffHash,
        impactHash: review.impactHash,
        riskClass: "medium",
        timeoutOutcome: "pause",
      },
    }), "utf8")
    .digest("hex")}`;

  /** Cancel pending approvals for this Requirement Set except the currently matching action. */
  const cancelSupersededRequirementApprovals = async (
    project: RegisteredProject,
    approvals: readonly ApprovalState[],
    requirementSetId: string,
    currentApprovalId?: string,
  ): Promise<void> => {
    for (const approval of approvals) {
      if (
        approval.status !== "PENDING" ||
        approval.aggregateId === currentApprovalId ||
        approvalRequirementSetId(approval) !== requirementSetId
      ) continue;
      const command = {
        aggregateId: approval.aggregateId,
        expectedVersion: approval.version,
        reasonRef: "approval-action-superseded",
        idempotencyKey: `approval-cancel:${approval.aggregateId}:${approval.version}`,
      };
      await approvalService.cancel({
        ...command,
        idempotencyFingerprint: approvalFingerprint(command),
      }, approvalAuthority(
        project.id,
        { kind: "service", id: "service:approval-reconciler" },
        command.idempotencyKey,
      ));
    }
  };

  /** Maintain one approval for the current review, cancel superseded actions and expire pending approval after its seven-day window. */
  const ensureRequirementApproval = async (
    project: RegisteredProject,
    state: RequirementSetState,
    projectEvents: readonly CommittedDomainEvent[],
  ): Promise<ApprovalState | undefined> => {
    const approvals = projectApprovals(projectEvents);
    const review = await requirementReviewFor(project, state, projectEvents);
    if (review === undefined) {
      await cancelSupersededRequirementApprovals(
        project,
        approvals,
        state.id,
      );
      return undefined;
    }
    const requestedAt = review.standing.changedAt;
    const expiresAt = new Date(
      Date.parse(requestedAt) + 7 * 24 * 60 * 60 * 1_000,
    ).toISOString();
    const parkedAction = requirementApprovalAction(review);
    const actionHash = requirementApprovalActionHash(review, expiresAt);
    const aggregateId = requirementApprovalId(actionHash);
    await cancelSupersededRequirementApprovals(
      project,
      approvals,
      state.id,
      aggregateId,
    );
    let approval = approvals.find(({ aggregateId: id }) => id === aggregateId);
    if (approval === undefined) {
      const command = {
        aggregateId,
        expectedVersion: 0,
        actionHash,
        parkedAction,
        resourceVersion: review.aggregateVersion,
        riskClass: "medium" as const,
        policyDecisionRef: "policy:human-requirement-review:v1",
        requestedAt,
        expiresAt,
        timeoutOutcome: "pause" as const,
        idempotencyKey: `approval-request:${aggregateId}`,
      };
      approval = (await approvalService.request({
        ...command,
        idempotencyFingerprint: approvalFingerprint(
          command as unknown as JsonObject,
        ),
      }, approvalAuthority(
        project.id,
        review.standing.changedBy,
        command.idempotencyKey,
      ))).state;
      projectionInvalidations.publish({
        tenantId: TENANT_ID,
        scope: { kind: "project", resourceId: project.id },
      });
    }
    if (approval.status === "PENDING" && now() >= approval.expiresAt) {
      const command = {
        aggregateId: approval.aggregateId,
        expectedVersion: approval.version,
        idempotencyKey: `approval-expire:${approval.aggregateId}:${approval.version}`,
      };
      approval = (await approvalService.expire({
        ...command,
        idempotencyFingerprint: approvalFingerprint(command),
      }, approvalAuthority(
        project.id,
        { kind: "service", id: "service:approval-reconciler" },
        command.idempotencyKey,
      ))).state;
    }
    return approval;
  };

  /** Validate the required parked-action field types before applying a recorded requirement decision. */
  const exactRequirementApprovalAction = (approval: ApprovalState) => {
    const action = approval.parkedAction;
    const strings = [
      "requirementSetId",
      "versionId",
      "semanticDiffHash",
      "impactHash",
      "actionHash",
    ] as const;
    if (
      action["kind"] !== "acceptRequirementSet" ||
      strings.some((key) => typeof action[key] !== "string") ||
      !Number.isSafeInteger(action["expectedVersion"]) ||
      (action["expectedVersion"] as number) < 1 ||
      typeof action["actionHash"] !== "string"
    ) throw Object.assign(new Error("Approval parked action is invalid"), { statusCode: 409 });
    return {
      requirementSetId: action["requirementSetId"] as string,
      versionId: action["versionId"] as string,
      expectedVersion: action["expectedVersion"] as number,
      semanticDiffHash: action["semanticDiffHash"] as string,
      impactHash: action["impactHash"] as string,
      actionHash: action["actionHash"] as string,
    };
  };

  /** Recover the exact decided requirement action and its human message, rechecking review hashes before a new acceptance effect. */
  const reconcileRequirementApprovalDecision = async (
    project: RegisteredProject,
    approval: ApprovalState,
    release: boolean,
  ): Promise<void> => {
    if (approval.status !== "DECIDED" || approval.outcome === undefined) return;
    const action = exactRequirementApprovalAction(approval);
    const requirementState = await requirementSetService.load(TENANT_ID, action.requirementSetId);
    const humanOwned = requirementState.versions.find(({ id }) => id === action.versionId)?.authoredBy.kind === "user";
    const decisionId = approval.decisionIdempotencyKey;
    if (decisionId === undefined) {
      throw Object.assign(new Error("Approval decision receipt is missing"), { statusCode: 409 });
    }
    if (approval.outcome !== "APPROVE_ONCE") {
      let content = approval.outcome === "REQUEST_CHANGES"
        ? `Changes requested for Requirement Set version ${action.versionId}${
          approval.changesRef === undefined
            ? "."
            : ` (${approval.changesRef.type}:${approval.changesRef.id}).`
        }`
        : `Requirement Set version ${action.versionId} was not accepted${
          approval.reasonRef === undefined
            ? "."
            : ` (${approval.reasonRef.type}:${approval.reasonRef.id}).`
        }`;
      const existingReference = approval.outcome === "REQUEST_CHANGES"
        ? approval.changesRef
        : approval.reasonRef;
      const existingMessageId = existingReference?.type === "channel_message"
        ? existingReference.id
        : undefined;
      const channel = existingMessageId === undefined
        ? undefined
        : await collaboration.readChannel(
          projectRoomChannelId(TENANT_ID, project.id),
          {
            tenantId: TENANT_ID,
            projectId: project.id,
            actorId: SUBJECT_ID,
            actorKind: "human",
            correlationId: `correlation:approval-delivery:${decisionId}`,
            classification: ["internal"],
          },
        );
      const existingMessage = channel?.messages.find(
        ({ messageId, authorKind }) =>
          messageId === existingMessageId && authorKind === "human",
      );
      const messageId = existingMessage?.messageId ??
        await postHumanRequirementDecision(
          project,
          `approval:${decisionId}`,
          content,
          humanOwned,
        );
      content = existingMessage?.body ?? content;
      if (humanOwned) return;
      const attention = await recordHumanDecision(project.id, messageId);
      if (release && attention.state.status === "pending") wakeForHumanDecision(project.id, messageId, content);
      return;
    }
    const page = await readSnapshotEvents({
      projectId: project.id,
      activityLimit: 1,
    });
    const state = projectRequirementSets(page.events)
      .find(({ id }) => id === action.requirementSetId);
    if (state === undefined) {
      throw Object.assign(new Error("Requirement Set state changed"), { statusCode: 409 });
    }
    const reasonRef = `decision:${decisionId}`;
    const priorAcceptance = state.acceptances.find(
      ({ version, reasonRef: priorReason }) =>
        version.versionId === action.versionId && priorReason === reasonRef,
    );
    if (priorAcceptance === undefined) {
      if (state.version !== action.expectedVersion) {
        throw Object.assign(new Error("Requirement Set state changed"), { statusCode: 409 });
      }
      const review = await requirementReviewFor(project, state, page.events);
      if (
        review === undefined ||
        review.version.id !== action.versionId ||
        review.semanticDiffHash !== action.semanticDiffHash ||
        review.impactHash !== action.impactHash ||
        review.actionHash !== action.actionHash
      ) throw Object.assign(new Error("Requirement Set review changed"), { statusCode: 409 });
      const command = {
        requirementSetId: state.id,
        versionId: review.version.id,
        expectedVersion: state.version,
        ...(state.acceptedHead === undefined
          ? {}
          : { parentAcceptedVersionId: state.acceptedHead.versionId }),
        impact: review.impactDraft,
        policyVersion: review.version.policyVersion,
        approvalVersion: "human-requirement-review-v1",
        reasonRef,
        expectedSemanticDiffHash: action.semanticDiffHash,
        expectedImpactHash: action.impactHash,
        expectedActionHash: action.actionHash,
        idempotencyKey: `requirement-accept:approval:${approval.aggregateId}`,
      };
      const acceptance = await requirementSetService.accept({
        ...command,
        idempotencyFingerprint: approvalFingerprint(
          command as unknown as JsonObject,
        ),
      }, humanRequirementAuthority(project.id, decisionId));
      if (
        acceptance.append.status !== "appended" &&
        acceptance.append.status !== "deduplicated"
      ) throw Object.assign(
        new Error("Requirement Set acceptance commit conflicted"),
        {
          statusCode: 409,
          orchestraReasonCode:
            acceptance.append.status === "versionConflict"
              ? "REQUIREMENT_SET_VERSION_CONFLICT"
              : "REQUIREMENT_SET_IDEMPOTENCY_CONFLICT",
        },
      );
      options.afterRequirementAcceptanceCommit?.();
    }
    const acceptedState = await requirementSetService.load(
      TENANT_ID,
      action.requirementSetId,
    );
    const reconciliation = await reconcileHumanRequirementDecision(
      project,
      acceptedState,
      decisionId,
      release,
    );
    if (reconciliation === undefined) {
      throw new Error("REQUIREMENT_ACCEPTANCE_RECONCILIATION_MISSING");
    }
  };

  /** Ensure current requirement approvals and reconcile every decided action, optionally releasing pending Manager attention. */
  const reconcileRequirementApprovals = async (
    project: RegisteredProject,
    release: boolean,
    readPage = readSnapshotEvents,
  ): Promise<number> => {
    const page = await readPage({
      projectId: project.id,
      activityLimit: 1,
    });
    let reconciled = 0;
    for (const state of projectRequirementSets(page.events)) {
      const approval = await ensureRequirementApproval(project, state, page.events);
      if (approval?.status === "DECIDED") {
        await reconcileRequirementApprovalDecision(project, approval, release);
        reconciled += 1;
      }
    }
    return reconciled;
  };

  /** Append an idempotent human Plan-review message with passive attribution for human-owned proposals. */
  const postHumanPlanDecision = async (
    project: RegisteredProject,
    idempotencyKey: string,
    content: string,
    humanOwned = false,
  ): Promise<string> => await postChannelMessageWithRetry(
    collaboration,
    {
      channelId: projectRoomChannelId(TENANT_ID, project.id),
      content,
      ...(humanOwned ? { humanDecisionRef: `plan-review:${idempotencyKey}` } : {}),
      idempotencyKey: `plan-review:${idempotencyKey}`,
      missingChannelCode: "PROJECT_ROOM_MISSING",
    },
    {
      tenantId: TENANT_ID,
      projectId: project.id,
      actorId: SUBJECT_ID,
      actorKind: "human",
      correlationId: `correlation:plan-review:${idempotencyKey}`,
      classification: ["internal"],
    },
  );
  // ADR-311: each human plan decision is posted as the human's message and wakes the Agent once.
  const projectPlanDecisions = createProjectPlanDecisions({
    commands: projectPlanCommands,
    // A hidden draft also has durable delivery through reply reconciliation.
    committedReplyIds: async project => new Set((await readJourneyMessages(project.id))
      .filter(message => message.authorKind === "agent").map(message => message.messageId)),
    humanAuthority: (projectId, commandId) => ({ tenantId: TENANT_ID, projectId, actor: { kind: "human", id: SUBJECT_ID },
      correlationId: `correlation:project-plan:${commandId}`, classification: ["internal"] }),
    postDecision: (project, idempotencyKey, content) => postChannelMessageWithRetry(collaboration, {
      channelId: projectRoomChannelId(TENANT_ID, project.id), content, idempotencyKey, missingChannelCode: "PROJECT_ROOM_MISSING",
    }, { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
      correlationId: `correlation:project-plan:${idempotencyKey}`, classification: ["internal"] }),
    attention: async (project, messageId) => (await recordHumanDecision(project.id, messageId)).state.status === "pending",
    wake: (project, messageId, content) => wakeForHumanDecision(project.id, messageId, content),
    headCommit: async (projectId) => (await projectWorkspaces?.summary(projectId, TENANT_ID).catch(() => undefined))?.headCommit,
    planHistory: (projectId) => events.loadAggregate({ tenantId: TENANT_ID, aggregateType: PROJECT_PLAN_AGGREGATE_TYPE,
      aggregateId: projectPlanAggregateId(projectId), limit: 200 }),
    trace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "collaboration", ...event }),
  });
  /** Read the takeover answers once per activation pass; retained wording is only loaded for a missing message. */
  const readTakeoverAnswers = async (project: RegisteredProject, sourceIds: readonly string[]) => {
    const answers = new Map<string, { readonly messageId?: string; readonly content: string }>();
    const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), { tenantId: TENANT_ID, projectId: project.id,
      actorId: SUBJECT_ID, actorKind: "human", correlationId: `takeover-answers:${project.id}`, classification: ["internal"] });
    const messages = new Map(channel?.messages.map(message => [message.messageId, message]));
    for (const sourceId of sourceIds) {
      const messageId = createHash("sha256").update(`channel-message:${sourceId}`).digest("hex");
      const message = messages.get(messageId);
      if (message !== undefined) { answers.set(sourceId, { messageId, content: message.body ?? "" }); continue; }
      const kept = await managerHierarchyJournal.load(TENANT_ID, sourceId);
      if (kept?.command["commandKind"] === "humanTaskTakeoverAnswer" && kept.command["actorId"] === SUBJECT_ID &&
          kept.projectId === project.id && typeof kept.command["content"] === "string") answers.set(sourceId, { content: kept.command["content"] });
    }
    return answers;
  };
  // ADR-319: the human's answer to a takeover request is posted as their message and wakes the Agent once.
  const taskTakeoverDecisions = createTaskTakeoverDecisions({
    automaticAllowed: async (project, state, quota) => {
      const current = (await loadRegistry()).projects.find(item => item.id === project.id);
      const manager = current?.team.manager;
      const owner = state.assignments.findLast(a => a.active)?.owner;
      if (!current || !manager || current.revision !== project.revision || manager.id !== project.team.manager?.id ||
          owner?.kind !== "agent" || state.executionContract?.humanDirection || closing ||
          activatedProjects.get(project.id) !== current.revision || taskTurnRunning(project.id, state.id) ||
          await executionControl.paused(project.id, manager.id) || await executionControl.paused(project.id, owner.id) ||
          (quota ? !providerWaits.eligibleForManager(current, state) : taskTakeoverRequest(state)?.profileId !== manager.id)) return false;
      return (await managerTakeover.read(project.id)).enabled;
    },
    read: (project, workItemId, sourceId) => interruptedWorkItems.read(workItemId, humanJiraAuthority(project, sourceId)),
    receipts: async (project, sourceId) => (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
      .filter(receipt => (sourceId === undefined || receipt.sourceId === sourceId) && receipt.decisionAuthority === "human"),
    readAtVersion: (project, workItemId, version, sourceId) => interruptedWorkItems.readAtVersion(workItemId, version, humanJiraAuthority(project, sourceId)),
    answer: async (project, sourceId) => (await readTakeoverAnswers(project, [sourceId])).get(sourceId),
    answers: readTakeoverAnswers,
    remember: async (project, sourceId, content) => {
      const authority = humanJiraAuthority(project, sourceId);
      const command = { commandKind: "humanTaskTakeoverAnswer", actorId: SUBJECT_ID, content };
      const kept = await managerHierarchyJournal.accept({ commandId: sourceId, sourceMessageId: sourceId, command,
        commandFingerprint: createHash("sha256").update(JSON.stringify(command)).digest("hex") }, authority);
      if (kept.status !== "completed") await managerHierarchyJournal.complete(sourceId, authority);
    },
    prepare: (project, state, targetAgentId) => prepareTaskRetryState(project, state, undefined, targetAgentId),
    recover: async (project, receipt) => {
      if (closing || activatedProjects.get(project.id) !== project.revision || receipt.action !== "handover" || !managerJiraCommands || !project.team.manager) return;
      const authority = humanJiraAuthority(project, receipt.sourceId);
      const state = await interruptedWorkItems.read(receipt.workItemId, authority);
      const owner = state?.assignments.findLast(value => value.active)?.owner;
      const contract = state?.executionContract;
      if (state === undefined || state.version !== receipt.currentVersion || state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired ||
          owner?.kind !== "agent" || contract === undefined || state.kind === "epic" || state.kind === "feature" ||
          await workExecutor?.taskActivationState?.({ projectId: project.id, workItemId: state.id, assignmentGeneration: state.assignmentGeneration }) !== "notStarted") return;
      if (taskActivationOwner.active(project.id, state.id, state.version)) return;
      const observation = await managedTaskActivations.observation(TENANT_ID, project.id, state.id, state.assignmentGeneration);
      if (observation?.["executionStarted"] === true || observation?.["status"] === "failed" || observation?.["status"] === "completed") return;
      if (taskActivationOwner.active(project.id, state.id, state.version)) return;
      await prepareTaskRetry(project, state);
      const activation = await managerJiraCommands.activationForHandover({ tenantId: TENANT_ID, projectId: project.id, sourceMessageId: receipt.sourceId,
        managerId: project.team.manager.id, state, targetAgentId: owner.id, kind: state.kind, taskAction: contract.action,
        acceptanceCriteria: contract.acceptanceCriteria, evidenceRequirements: contract.evidenceRequirements, stopCondition: contract.stopCondition, authority });
      if (activation !== undefined) queueManagerActivation({ project, sourceMessageId: receipt.sourceId, activation });
    },
    // The human allows the Agent's own request, so the Task keeps the Agent's completion policy.
    apply: (project, sourceId, actions, responsibilityAssignmentId) => applyManagerJiraActions(project, sourceId, actions, "human", undefined,
      { keepCompletionPolicy: true, responsibilityAssignmentId, deferUntilActive: true }),
    post: (project, idempotencyKey, content) => postChannelMessageWithRetry(collaboration, {
      channelId: projectRoomChannelId(TENANT_ID, project.id), content, idempotencyKey, missingChannelCode: "PROJECT_ROOM_MISSING",
    }, { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
      correlationId: `correlation:task-takeover:${idempotencyKey}`, classification: ["internal"] }),
    attention: async (project, messageId) => (await recordHumanDecision(project.id, messageId)).state.status === "pending",
    wake: (project, messageId, content) => {
      if (!closing && activatedProjects.get(project.id) === project.revision) wakeForHumanDecision(project.id, messageId, content);
    },
    // ADR-356: the human's hand-to-the-Agent stops the subagent's running turn first, as a research Pause does.
    running: (projectId, workItemId) => agentAttemptControls?.observeActiveAttempts(projectId).some(control => control.workItemId === workItemId) === true,
    stop: async (projectId, workItemId, key) => {
      for (const control of agentAttemptControls?.observeActiveAttempts(projectId)
        .filter(control => control.workItemId === workItemId && control.state === "running") ?? []) {
        await agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId, agentId: control.agentId, agentAttemptId: control.agentAttemptId,
          expectedVersion: 1, idempotencyKey: `takeover-${createHash("sha256").update(`${key}\0${control.agentAttemptId}`).digest("hex").slice(0, 32)}` })
          .catch(() => undefined);
      }
    },
    pause: (milliseconds) => new Promise(resolve => { setTimeout(resolve, milliseconds).unref?.(); }),
    trace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "collaboration", ...event }),
  });
  // ADR-354: the human's research controls and the agent's journal steps over the same Task actions as the takeover.
  const researchRuns = createResearchRuns({
    tenantId: TENANT_ID, runs: researchRunService, now,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    read: (project, workItemId, sourceId) => interruptedWorkItems.read(workItemId, humanJiraAuthority(project, sourceId)),
    interrupt: async (projectId, workItemId, key) => {
      const controls = agentAttemptControls?.observeActiveAttempts(projectId)
        .filter(control => control.workItemId === workItemId && control.state === "running") ?? [];
      for (const control of controls) {
        await agentAttemptControls!.interrupt({ tenantId: TENANT_ID, projectId, agentId: control.agentId, agentAttemptId: control.agentAttemptId,
          expectedVersion: 1, idempotencyKey: `research-${createHash("sha256").update(`${key}\0${control.agentAttemptId}`).digest("hex").slice(0, 32)}` })
          .catch(() => undefined);
      }
      return controls.length;
    },
    running: (projectId, workItemId) => agentAttemptControls?.observeActiveAttempts(projectId).some(control => control.workItemId === workItemId) === true,
    receipts: async (project, sourceId) => (await managerAttention.recentCommandReceipts({ tenantId: TENANT_ID, projectId: project.id }))
      .filter(receipt => receipt.sourceId === sourceId && receipt.decisionAuthority === "human"),
    prepare: prepareTaskRetry,
    // The human resumes their own Task, so it keeps its recorded completion policy.
    apply: (project, sourceId, actions, responsibilityAssignmentId) => applyManagerJiraActions(project, sourceId, actions, "human", undefined,
      responsibilityAssignmentId === undefined ? undefined : { keepCompletionPolicy: true, responsibilityAssignmentId }),
    later: (run) => { const timer = setTimeout(() => { void run().catch(() => undefined); }, 3_000); timer.unref?.(); },
    invalidate: (projectId) => projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }),
    trace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "runtime", ...event }),
  });
  // ADR-323: the human's answer to the Agent's question is their own message replying to it, which wakes the Agent once.
  const agentQuestionAnswers = createAgentQuestionAnswers({
    messages: async (project) => (await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), { tenantId: TENANT_ID,
      projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: `correlation:agent-question:${project.id}`,
      classification: ["internal"] }))?.messages ?? [],
    post: async (project, idempotencyKey, content, replyToMessageId) => {
      const messageId = await postChannelMessageWithRetry(collaboration, {
        channelId: projectRoomChannelId(TENANT_ID, project.id), content, replyToMessageId, idempotencyKey, missingChannelCode: "PROJECT_ROOM_MISSING",
      }, { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
        correlationId: `correlation:agent-question:${idempotencyKey}`, classification: ["internal"] });
      projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
      return messageId;
    },
    attention: async (project, messageId) => (await recordHumanDecision(project.id, messageId)).state.status === "pending",
    wake: (project, messageId, content) => wakeForHumanDecision(project.id, messageId, content),
    trace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "collaboration", ...event }),
  });
  // ADR-343: the human undoes a request's merges. The undo is the human's message, which wakes the Agent once, and a
  // decision in the plan when there is one; the plan's decision message is then that message.
  const requestUndoFailure = (code: string, statusCode: number) => Object.assign(new Error(code), { statusCode, orchestraReasonCode: code });
  const requestUndos = new RequestUndoService({
    tenantId: TENANT_ID, actor: { kind: "human", id: SUBJECT_ID }, events, now,
    createId: () => randomUUID(), digest: value => createHash("sha256").update(value, "utf8").digest("hex"),
    context: async (projectId, requestId) => {
      const git = options.projectGit;
      if (!(await loadRegistry()).projects.some(({ id }) => id === projectId)) throw requestUndoFailure("REQUEST_NOT_FOUND", 404);
      if (git?.revertMerges === undefined || git.observeCandidateMerge === undefined) throw requestUndoFailure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
      const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
      const tasks = projectJira(projectJiraSources(page.events).filter(({ state }) => state.projectId === projectId),
        { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false })
        .items.filter((item) => item.level === "task" && item.request?.requestId === requestId);
      const title = tasks[0]?.request?.title;
      if (title === undefined) throw requestUndoFailure("REQUEST_NOT_FOUND", 404);
      const binding = await git.readProject(projectId);
      if (binding === undefined) throw requestUndoFailure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
      // ADR-497: results an earlier undo of one of its Tasks already reversed stay reversed; the request undoes the rest.
      const candidates = requestGitCandidates(page.events, { tenantId: TENANT_ID, projectId, workItemIds: new Set(tasks.map(({ id }) => id)),
        excludeReverted: true });
      // The live project branch, read only for this requested operation (ADR-224).
      const target = candidates[0] === undefined ? undefined : await git.observeCandidateMerge(projectId, candidates[0].candidateId);
      return { title, activeTaskIds: tasks.filter((task) => !["CLOSED", "RESOLVED", "CANCELLED"].includes(task.state)).map(({ id }) => id),
        candidates, repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
        targetRef: target?.targetRef ?? binding.integrationRef, targetCommit: target?.targetCommit ?? binding.currentCommit };
    },
    // ADR-497: one Task's results not yet reversed; a go-back keeps one and reverses only the Task's results sealed after it.
    taskContext: async (projectId, workItemId, keepCandidateId) => {
      const git = options.projectGit;
      if (!(await loadRegistry()).projects.some(({ id }) => id === projectId)) throw requestUndoFailure("TASK_NOT_FOUND", 404);
      if (git?.revertMerges === undefined || git.observeCandidateMerge === undefined) throw requestUndoFailure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
      const page = await readSnapshotEvents({ projectId, activityLimit: 1 });
      const projection = projectJira(projectJiraSources(page.events).filter(({ state }) => state.projectId === projectId),
        { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
      const task = projection.items.find((item) => item.level === "task" && item.id === workItemId);
      if (task === undefined) throw requestUndoFailure("TASK_NOT_FOUND", 404);
      const binding = await git.readProject(projectId);
      if (binding === undefined) throw requestUndoFailure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
      const live = gitCandidateResults(page.events, { tenantId: TENANT_ID, projectId, workItemIds: new Set([workItemId]), excludeReverted: true });
      let selected = live;
      if (keepCandidateId !== undefined) {
        const kept = live.find(({ candidateId }) => candidateId === keepCandidateId);
        if (kept === undefined) throw requestUndoFailure("TASK_UNDO_RESULT_NOT_FOUND", 409);
        selected = live.filter(({ sealedAt }) => sealedAt > kept.sealedAt);
      }
      const candidates = selected.map(({ candidateId, commitSha }) => ({ candidateId, commitSha }));
      // The live project branch, read only for this requested operation (ADR-224).
      const target = candidates[0] === undefined ? undefined : await git.observeCandidateMerge(projectId, candidates[0].candidateId);
      return { title: task.title, relatedTasks: files => taskUndoImpact(page.events, projectId, TENANT_ID, projection.items, workItemId, files),
        activeTaskIds: ["CLOSED", "RESOLVED", "CANCELLED"].includes(task.state) ? [] : [workItemId],
        candidates, repositoryId: binding.repositoryId, repositoryGeneration: binding.repositoryGeneration,
        targetRef: target?.targetRef ?? binding.integrationRef, targetCommit: target?.targetCommit ?? binding.currentCommit };
    },
    preview: async operation => {
      if (!options.projectGit?.previewRevertMerges) throw requestUndoFailure("PROJECT_GIT_UNDO_UNAVAILABLE", 503);
      try { return await options.projectGit.previewRevertMerges(operation); }
      catch (error) {
        const code = (error as { reasonCode?: string })?.reasonCode;
        throw requestUndoFailure(code && /^PROJECT_GIT_UNDO_[A-Z_]+$/u.test(code) ? code : "PROJECT_GIT_UNDO_FAILED", 409);
      }
    },
    revert: (operation, validate) => options.projectGit!.revertMerges!(operation, validate),
    announce: async (record: RequestUndoRecord & { readonly commitSha: string }, wake: boolean) => {
      const project = (await loadRegistry()).projects.find(({ id }) => id === record.operation.projectId);
      if (project === undefined) return;
      const reverted = record.revertedCommits?.length ?? 0, commit = record.commitSha.slice(0, 12);
      const title = record.operation.title.length > 120 ? `${record.operation.title.slice(0, 119)}…` : record.operation.title;
      const merges = `${reverted} ${reverted === 1 ? "merge" : "merges"}`;
      // ADR-497: a Task's undo and a go-back say so; the Agent decides what follows.
      const text = record.workItemId === undefined
        ? `Undid the request “${title}”: reverted ${merges} on the project branch in commit ${commit}.`
        : record.keepCandidateId === undefined
          ? `Undid the Task “${title}”: reverted its ${merges} on the project branch in commit ${commit}.`
          : `Went back to an earlier result of the Task “${title}”: reverted its ${reverted === 1 ? "later merge" : `${reverted} later merges`} on the project branch in commit ${commit}.`;
      const plan = await projectPlanCommands.read(TENANT_ID, project.id);
      if (plan !== undefined) {
        // An earlier attempt already recorded it; the plan delivers its own message, including after a restart.
        if (plan.decisions.some((decision) => decision.text.includes(commit))) return;
        try {
          await projectPlanDecisions.edit(project, { expectedVersion: plan.version, ops: [{ op: "recordDecision", text }],
            idempotencyKey: record.operation.operationId });
          return;
        } catch (error) {
          if (!(error instanceof ProjectPlanError) || error.code === "PLAN_VERSION_CONFLICT") throw error;
          if (error.code === "PLAN_IDEMPOTENCY_CONFLICT") return;
          // The plan refused the entry; the human's chat still records the undo.
        }
      }
      const messageId = await postChannelMessageWithRetry(collaboration, { channelId: projectRoomChannelId(TENANT_ID, project.id), content: text,
        idempotencyKey: `request-undo:${record.operation.operationId}`, missingChannelCode: "PROJECT_ROOM_MISSING" },
      { tenantId: TENANT_ID, projectId: project.id, actorId: SUBJECT_ID, actorKind: "human",
        correlationId: `correlation:${record.operation.operationId}`, classification: ["internal"] });
      const pending = (await recordHumanDecision(project.id, messageId)).state.status === "pending";
      if (pending && wake) wakeForHumanDecision(project.id, messageId, text);
    },
  });
  /**
   * ADR-344: a check run ended. Settle the result it was holding, and complete or answer the Agent's acceptance kept
   * while the checks ran: a failure reaches the Agent as a rejected acceptance with what failed.
   */
  const settleAfterChecks = async (projectId: string, workItemId: string): Promise<void> => {
    projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
    const pending = pendingCheckAccepts.get(`${projectId}\0${workItemId}`);
    pendingCheckAccepts.delete(`${projectId}\0${workItemId}`);
    try {
      const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
      if (project === undefined || closing || activatedProjects.get(project.id) !== project.revision) return;
      const state = await interruptedWorkItems.read(workItemId, humanJiraAuthority(project, `project-checks:${workItemId}`));
      if (state?.lifecycle !== "VERIFYING") return;
      if (pending !== undefined && pending.expectedVersion === state.version) {
        const merge = await taskResultMerges.merge(state, { retryBlocked: true, afterChecks: true });
        if (merge.status === "waiting") { pendingCheckAccepts.set(`${projectId}\0${workItemId}`, pending); return; }
        if (merge.status !== "blocked") {
          const receipts = await applyManagerJiraActions(project, pending.sourceId, [{ clientRef: "accept", action: "close", workItemId,
            expectedVersion: pending.expectedVersion, downstreamAcknowledged: true, reason: pending.reason }]);
          if (receipts.some(receipt => receipt.status === "committed")) await settleManagedTasks(project, workItemId);
          return;
        }
        if (merge.reasonCode === "PROJECT_GIT_MERGE_CONFLICT") {
          await queueTaskMergeConflict(project.id, state, merge);
          return;
        }
        const sourceId = `project-checks:${pending.sourceId}:${workItemId}`;
        const receipt = await managerAttention.recordCommandReceipt({ sourceId, clientRef: "accept", action: "close", workItemId,
          expectedVersion: pending.expectedVersion, currentVersion: state.version, currentLifecycle: state.lifecycle, status: "rejected",
          reasonCode: "TASK_RESULT_MERGE_BLOCKED", reason: managerMergeRepairGuidance(merge, workItemId) },
        managerAttentionAuthority(project.id, sourceId));
        await managerAttention.recordPending({ sourceId: receipt.receiptId, sourceKind: "commandReceipt" }, managerAttentionAuthority(project.id, sourceId));
        queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: receipt.receiptId, trigger: "commandReceipt", content: receipt.reason });
        return;
      }
      const humanDirected = state.executionContract?.humanDirection?.actorId === SUBJECT_ID;
      if (humanDirected) await settleHumanTask(project, workItemId);
      await settleManagedTasks(project, humanDirected ? undefined : workItemId);
    } catch (error) {
      await recordDiagnostic(options.diagnostics, { severity: "warning", code: "PROJECT_CHECKS_SETTLEMENT_FAILED", subsystem: "runtime",
        stage: "projectChecks:settle", projectId, outcome: "failed", reasonCode: safeReasonCode(error) });
    }
  };
  // Read the same active assignments and recovery ownership for Work and the on-demand inbox.
  const projectRecoveryView = async (
    project: RegisteredProject, jira: ProjectJiraProjection, jiraSources: readonly ProjectJiraSource[],
    events: readonly CommittedDomainEvent[], managerAttentionProjection: ReturnType<typeof projectManagerAttention>,
    activeAttemptControls: ReturnType<AgentAttemptControlPort["observeActiveAttempts"]>, queuedTaskIds: readonly string[],
  ) => {
    const projectId = project.id;
    const managerTurnFailures = managerAttentionProjection.managerTurnFailures;
    // ADR-374: a stalled Task whose every recovery step is used up waits for the human, who decides in the
    // action flyout. Its last attempt failed and no turn of it runs.
    const recoveryStates = new Map(jiraSources.map(({ state }) => [state.id, state]));
    const runningTaskIds = new Set(activeAttemptControls.flatMap(({ workItemId, agentId }) => {
      const task = workItemId === undefined ? undefined : recoveryStates.get(workItemId);
      const owner = task?.assignments.findLast(assignment => assignment.active)?.owner;
      return task?.lifecycle === "IN_PROGRESS" && owner?.kind === "agent" && owner.id === agentId ? [task.id] : [];
    }));
    // ADR-413: only a finished failed current assignment gets an explicit human Retry capability.
    // The cached feed already holds activation snapshots; no extra history reads are needed per Task.
    const savedCommands = events.flatMap(event => event.aggregate.type === "manager_hierarchy_command" &&
      event.payload["type"] === "orchestra.manager-hierarchy-command.changed.v1" ? [event.payload["snapshot"] as unknown as import("../../application/index.js").ManagerHierarchyCommandState] : []);
    const retryObservations = taskRetryObservations(savedCommands);
    const verifying = new Set(jira.items.filter(item => item.state === "VERIFYING").map(item => item.id));
    const reviewGroups = managerJiraCommands?.reviewGroupsInSnapshot(savedCommands, verifying) ?? [];
    // A recorded failure remains history while a queue owns its automatic recovery. Retryability alone never promises a retry.
    const recoveringSources = new Set(managerTurnFailures.filter(failure =>
      managerTurnOwner.handling(project.id, failure.attentionSourceId) || managerTurnContinuations.has(
        `${project.id}\0${project.revision}\0${failure.attentionSourceId}`))
      .flatMap(failure => [failure.attentionSourceId, failure.sourceMessageId]));
    const pendingProgress: NonNullable<AgentActivityProjectionInput["pendingProgress"]>[number][] = [];
    const usageLimits = new Map<string, NonNullable<ReturnType<typeof providerWaits.decision>>>();
    if (project.team.manager !== undefined && recoveringSources.size > 0) {
      pendingProgress.push({ agentId: project.team.manager.id, state: "recovering" });
    }
    for (const { state } of jiraSources) {
      const owner = state.assignments.findLast(assignment => assignment.active)?.owner;
      if (state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired || owner?.kind !== "agent" ||
          runningTaskIds.has(state.id) || queuedTaskIds.includes(state.id)) continue;
      const failure = managerAttentionProjection.workActivationFailures.findLast(failed => failed.workItemId === state.id &&
        failed.workItemVersion === state.version && failed.agentId === owner.id);
      const limit = providerWaits.decision(project, state);
      if (limit) { usageLimits.set(state.id, limit); continue; }
      const providerResetAt = providerWaits.resetAt(project, state);
      if (providerResetAt) {
        pendingProgress.push({ agentId: owner.id, workItemId: state.id, state: "recovering", providerResetAt });
      } else if (taskRecovery.owns(project.id, state.id, owner.id, state.assignmentGeneration) ||
          failure !== undefined && (managerTurnOwner.handling(project.id, failure.attentionSourceId) ||
          recoveringSources.has(failure.attentionSourceId))) {
        pendingProgress.push({ agentId: owner.id, workItemId: state.id, state: "recovering" });
      } else if (taskActivationOwner.owns(project.id, state.id, owner.id, state.assignmentGeneration)) {
        const activation = retryObservations.get(`${state.id}:${state.assignmentGeneration}`);
        if (activation?.["executionStarted"] !== true) pendingProgress.push({ agentId: owner.id, workItemId: state.id,
          state: activation?.["status"] === "retry" ? "recovering" : "starting" });
      }
    }
    const pendingTaskIds = new Set(pendingProgress.flatMap(progress => progress.workItemId === undefined ? [] : [progress.workItemId]));
    const taskRetries = new Map(jiraSources.flatMap(({ state }) => {
      if (closing || activatedProjects.get(project.id) !== project.revision || !workExecutor?.prepareRetry || runningTaskIds.has(state.id) || queuedTaskIds.includes(state.id) ||
          pendingTaskIds.has(state.id) || usageLimits.has(state.id)) return [];
      const capability = humanTaskRetryCapability(state, retryObservations.get(`${state.id}:${state.assignmentGeneration}`));
      return capability === undefined ? [] : [[state.id, capability] as const];
    }));
    const recoveryLimits = taskRecoveryLimits(limits);
    const recoveryLoad = activeTasksByProfile(jira.items);
    const recoveryNeedsYou = new Set((await Promise.all(jiraSources.map(async ({ state }) => {
      const owner = state.assignments.findLast(({ active }) => active)?.owner;
      if (state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired || owner?.kind !== "agent" ||
        state.executionContract?.humanDirection !== undefined || runningTaskIds.has(state.id) || queuedTaskIds.includes(state.id) || pendingTaskIds.has(state.id)) return [];
      if (usageLimits.has(state.id)) return [];
      if (providerWaits.repeatedRequestTooLarge(state)) return [state.id];
      const step = taskRecoveryStep({ team: project.team, ...taskRecoveryHistory(state, providerWaits.unchargedGenerations(state)),
        restarts: agentRestarts(state, workItemId => recoveryStates.get(workItemId)),
        limits: recoveryLimits, activeTasks: recoveryLoad });
      if (step.next !== "human") return [];
      const activation = await managedTaskActivations.observation(TENANT_ID, projectId, state.id, state.assignmentGeneration).catch(() => undefined);
      return activation?.status === "failed" ? [state.id] : [];
    }))).flat());
    for (const id of usageLimits.keys()) recoveryNeedsYou.add(id);
    return { reviewGroups, pendingProgress, taskRetries, recoveryNeedsYou, usageLimits };
  };
  // Both the project and the decision inbox use the same untimed hint. Only read
  // pinned ledger metadata for an idle plan. Never open Task Output on these paths.
  const pendingAssetReview = async (projectId: string, page: ProjectSnapshotEventPage, jira: ProjectJiraProjection,
    ready: boolean, getPlan: () => ReturnType<typeof projectWorkPlan>, source: ReturnType<typeof latestProjectPlan>, requireLedger = false): Promise<number> => {
    if (!ready || jira.items.some(item => item.level === "task" && item.state !== "CLOSED" && item.state !== "CANCELLED")) return 0;
    const latest = page.events.findLast(event => event.aggregate.type === REVIEW_AGGREGATE && event.aggregate.id === projectId);
    if (!latest) return 0;
    const workPlan = getPlan();
    if (!workPlan || !planNeedsAssetReview(workPlan, source)) return 0;
    try {
      return await cockpitReadModels.read(projectId, "assetApprovals", latest.id, async () =>
        pendingAssetCount(await readArtifactReviews(events, TENANT_ID, projectId, latest.aggregate.sequence)));
    } catch (error) {
      if (requireLedger) throw error;
      // An unavailable review ledger must not keep the rest of the project from opening.
      void recordDiagnostic(options.diagnostics, { severity: "warning", code: "COCKPIT_ASSET_REVIEW_UNAVAILABLE",
        subsystem: "storage", stage: "cockpitProjection", projectId, outcome: "degraded" });
      return 0;
    }
  };
  // ADR-337: what waits on the human in one project, from committed state; the sweep and the project view read the same.
  const readWaitState = async (project: RegisteredProject, read: typeof readSnapshotEvents) => {
    const page = await read({ projectId: project.id, activityLimit: 1 });
    const plan = latestProjectPlan(page.events, project.id);
    const jiraSources = projectJiraSources(page.events);
    const jira = projectJira(jiraSources, { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
    const channel = await collaboration.readChannel(projectRoomChannelId(TENANT_ID, project.id), { tenantId: TENANT_ID,
      projectId: project.id, actorId: SUBJECT_ID, actorKind: "human", correlationId: `correlation:human-wait:${project.id}`,
      classification: ["internal"] });
    const questions = projectOpenAgentQuestions(channel?.messages ?? [], project.team.manager?.id);
    const journeyMode = latestJourneyMode(channel?.messages ?? []);
    const waits = projectHumanWaits({ plan, items: jira.items, questions, automaticManagerId: await automaticManagerId(project, jira.items),
      journeyMode,
      stateSince: new Map(Object.entries(page.workItemStateSince ?? {})) });
    return { page, plan, jira, jiraSources, questions, waits, journeyMode, activeSince: projectActiveSince.get(project.id) };
  };
  // PM-125: only inspect Orchestra-owned records once normal delivery has drained.
  // Re-read just before the turn too, including attention recovered on startup.
  const idleOneShotSource = async (project: RegisteredProject, queuedSource?: string): Promise<string | undefined> => {
    const eligible = () => !closing && activatedProjects.get(project.id) === project.revision &&
      !projectActivationFailures.has(project.id) && !managedSettlementRuns.has(project.id) &&
      (queuedSource !== undefined || !managerTurnOwner.busy(project.id)) &&
      managerCommunicationProjection(project.id)?.state === "ready" &&
      !agentAttemptControls?.observeActiveAttempts(project.id).length &&
      !options.nativeToolPermissions?.observed(TENANT_ID, project.id).length;
    const manager = project.team.manager;
    if (!manager || !eligible()) return;
    const slots = subagentTurnSlots.observe(project.id);
    if (slots.running || slots.queued.length) return;
    const { page, plan, jira, questions, waits, journeyMode } = await readWaitState(project, readSnapshotEvents);
    if (journeyMode !== "oneShot" || !plan?.acceptedAt || waits.length || questions.length) return;
    const attention = projectManagerAttention(page.events);
    const sourceId = oneShotIdleSource({ mode: journeyMode, plan, items: jira.items,
      held: executionControl.projectedPause(project.id, page.events)(manager.id) ||
        attention.pending.some(item => item.sourceId !== queuedSource) },
    value => createHash("sha256").update(value, "utf8").digest("hex"));
    if (!sourceId || (queuedSource !== undefined && queuedSource !== sourceId)) return;
    if (await planningBudget(project.id) !== "open" ||
        (await managerHierarchyJournal.pending({ tenantId: TENANT_ID, projectId: project.id })).length ||
        await pendingAssetReview(project.id, page, jira, true, () => projectWorkPlan(plan, jira, manager.id), plan, true)) return;
    return eligible() ? sourceId : undefined;
  };
  // Let normal request joins and human replies win. Coalesce bursts on the
  // settlement queue, then use durable attention as the once-per-progress fence.
  const scheduleOneShotCheck = (project: RegisteredProject, finishedSource?: string): void => {
    if (closing || !managerTurns || !project.team.manager || activatedProjects.get(project.id) !== project.revision) return;
    // The last event owns the quiet period, including after a team revision.
    clearTimeout(oneShotChecks.get(project.id));
    const timer = setTimeout(() => {
      oneShotChecks.delete(project.id);
      if (closing) return;
      void settlementQueue.queue(project.id, async () => {
        try {
          const sourceId = await idleOneShotSource(project);
          if (!sourceId) return;
          if (sourceId === finishedSource) {
            await recordDiagnostic(options.diagnostics, { severity: "warning", code: "ONE_SHOT_IDLE_NO_PROGRESS",
              subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId });
            return;
          }
          const result = await managerAttention.reconcilePending({ sourceId, sourceKind: "reconciliation", sessionKind: "project" },
            managerAttentionAuthority(project.id, sourceId));
          if (result.outcome !== "recreated") return;
          if (!closing) queueManagerDrivenTurn?.({ projectId: project.id, sourceMessageId: sourceId, trigger: "reconciliation",
            sessionKind: "project", content: "" });
          await recordDiagnostic(options.diagnostics, { severity: "warning", code: "ONE_SHOT_IDLE_ATTENTION_RECORDED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, operationId: sourceId });
        } catch (error) {
          await recordDiagnostic(options.diagnostics, { severity: "error", code: "ONE_SHOT_IDLE_CHECK_FAILED",
            subsystem: "collaboration", stage: "managerDecision", projectId: project.id, reasonCode: safeReasonCode(error) });
        }
      }, "one-shot-continuity");
    }, 2_000);
    timer.unref?.();
    oneShotChecks.set(project.id, timer);
  };
  const readHumanWaits = async (project: RegisteredProject, reviewsOnly = false) => {
    if (reviewsOnly) {
      // No Task history, file inspection or unrelated timers on the submit path.
      const plan = await projectPlanCommands.read(TENANT_ID, project.id);
      const waits = plan && projectPlanReviews(plan).length > 0
        ? projectHumanWaits({ plan, items: [], questions: [], journeyMode: await readPhaseMode(project.id) }) : [];
      return { ...(plan === undefined ? {} : { plan }), waits, taskVersions: new Map<string, number>() };
    }
    const { plan, waits, activeSince, jira, jiraSources } = await readWaitState(project, readSnapshotEvents);
    const taskVersions = new Map(jira.items.filter(item => item.takeover !== undefined).map(item => [item.id, item.version]));
    // Reuse the existing serialized decision queue and exact Task version. No
    // additional timer, and never start a model from a read of the project view.
    const stopped = jiraSources.filter(({ state }) => providerWaits.eligibleForManager(project, state));
    if (stopped.length && (await managerTakeover.read(project.id).catch(() => undefined))?.enabled) {
      for (const { state } of stopped) {
        taskVersions.set(state.id, state.version);
        waits.push({ kind: "takeover", id: state.id, since: now(), immediate: true });
      }
    }
    return { ...(plan === undefined ? {} : { plan }), waits, ...(activeSince === undefined ? {} : { activeSince }), taskVersions };
  };
  // ADR-337: after the human's wait, the Agent's proposal goes ahead through the same decision paths as the human's answers.
  const humanWaitDefaults = createHumanWaitDefaults({
    now,
    minutes: () => limits.value("humanWaitMinutes"),
    snapshot: readHumanWaits,
    digest: (value) => createHash("sha256").update(value, "utf8").digest("hex"),
    approveStage: (project, input) => projectPlanDecisions.decideStage(project, { ...input, decision: "approve" }),
    acceptProposal: (project, input) => projectPlanDecisions.decideProposal(project, { ...input, decision: "accept" }),
    closeTask: (project, input) => projectPlanDecisions.completeTaskByDefault(project, input),
    allowTakeover: (project, { providerQuota, ...input }) =>
      taskTakeoverDecisions.decide(project, { ...input, decision: providerQuota ? "agent" : "allow" }),
    answerQuestion: (project, input) => agentQuestionAnswers.answer(project, { questionId: input.questionId,
      answer: { kind: "default", minutes: input.byDefault.minutes }, idempotencyKey: input.idempotencyKey }),
    trace: (event) => void recordDiagnostic(options.diagnostics, { subsystem: "collaboration", ...event }),
  });
  /** Serialize decisions per project. Never lose a new submission behind an older timer snapshot. */
  const humanWaitSweeps = new Map<string, Promise<void>>();
  const queueWaitSweep = (project: RegisteredProject, immediateOnly: boolean,
    submission?: { readonly approvalId: string; readonly replyId: string }): Promise<void> => {
    const previous = humanWaitSweeps.get(project.id) ?? Promise.resolve();
    const sweep = previous.then(async () => {
      if (closing || activatedProjects.get(project.id) !== project.revision || project.team.manager === undefined) return;
      await humanWaitDefaults.sweep(project, immediateOnly ? { immediateOnly: true, ...(submission && { submission }) } : undefined);
    }).catch(async (error: unknown) => {
      await recordDiagnostic(options.diagnostics, { severity: "error", code: "HUMAN_WAIT_SWEEP_FAILED", subsystem: "collaboration",
        stage: "humanWaitDefault:sweep", projectId: project.id, outcome: "failed",
        reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "HUMAN_WAIT_SWEEP_FAILED" });
    }).finally(() => {
      if (humanWaitSweeps.get(project.id) === sweep) humanWaitSweeps.delete(project.id);
    });
    humanWaitSweeps.set(project.id, sweep);
    return sweep;
  };
  const sweepHumanWaits = async (): Promise<void> => {
    const registry = await loadRegistry().catch(() => undefined);
    for (const project of registry?.projects ?? []) {
      if (closing) return;
      if (!humanWaitSweeps.has(project.id)) await queueWaitSweep(project, false);
    }
  };
  const humanWaitTimer = setInterval(() => { if (!closing) void sweepHumanWaits(); }, 60_000);
  humanWaitTimer.unref?.();
  // ADR-354: each minute, pause the research runs that reached their time limit and stop their live turn.
  const sweepResearchRuns = async (): Promise<void> => {
    const registry = await loadRegistry().catch(() => undefined);
    for (const project of registry?.projects ?? []) {
      if (closing) return;
      if (activatedProjects.get(project.id) !== project.revision) continue;
      try {
        const page = await readSnapshotEvents({ projectId: project.id, activityLimit: 1 });
        const running = new Set([...latestResearchRuns(page.events, project.id).values()]
          .filter(run => run.status === "running" && !run.finishRequested).map(run => run.taskId));
        if (running.size === 0) continue;
        await researchRuns.sweep(project.id, projectJiraSources(page.events)
          .filter(({ state }) => running.has(state.id) && state.lifecycle === "IN_PROGRESS").map(({ state }) => state.id));
      } catch (error) {
        await recordDiagnostic(options.diagnostics, { severity: "error", code: "RESEARCH_SWEEP_FAILED", subsystem: "runtime", stage: "researchRun:sweep",
          projectId: project.id, outcome: "failed", reasonCode: error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message) ? error.message : "RESEARCH_SWEEP_FAILED" });
      }
    }
  };
  const researchSweepTimer = setInterval(() => { if (!closing) void sweepResearchRuns(); }, 60_000);
  researchSweepTimer.unref?.();
  /** ADR-442: ordinary project reads/recovery never inspect old source. Only this
   * delayed maintenance operation considers private physical checkout groups. */
  // This disposable fold has its own queue: slow optional metadata reads never
  // reserve a place ahead of cockpit, chat or Agent reads on readSnapshotEvents.
  const readMaintenanceSnapshotEvents = createProjectSnapshotEventReader({ events: {
    readProjectFeed: request => {
      if (closing) return Promise.reject(new Error("TASK_CHECKOUT_MAINTENANCE_CLOSED"));
      return events.readProjectFeed(request);
    },
  }, activityCapacity: 1, retainChannelHistory: false, retainActivity: false });
  const maintenanceStopped = (signal: AbortSignal): boolean => closing || signal.aborted;
  const eligibleTaskCheckouts = async (projectId: string, cutoffISO: string, signal: AbortSignal) => {
    const git = options.projectGit;
    if (maintenanceStopped(signal) || git?.listTaskCheckouts === undefined || git.archiveTaskCheckout === undefined) return [];
    const [page, checkouts, pendingAttention, pendingCommands] = await Promise.all([
      readMaintenanceSnapshotEvents({ projectId, activityLimit: 1 }), git.listTaskCheckouts(projectId),
      managerAttention.pending({ tenantId: TENANT_ID, projectId }),
      managerHierarchyJournal.pending({ tenantId: TENANT_ID, projectId }),
    ]);
    if (maintenanceStopped(signal)) return [];
    const sources = projectJiraSources(page.events), tasks = sources.map(({ state }) => state);
    const pending = pendingTaskCheckoutReferences(pendingCommands, sources.flatMap(source => source.request === undefined ? []
      : [{ requestId: source.request.requestId, workItemIds: [source.state.id] }]));
    const attention = [...pendingAttention], seen = new Set(attention.map(item => item.sourceId));
    for (let index = 0; index < attention.length; index++) {
      const source = attention[index]!;
      for (const sourceId of [source.managerTurnFailure?.sourceMessageId, source.managerTurnFailure?.attentionSourceId, source.parentTurnSourceId]) {
        if (sourceId === undefined || seen.has(sourceId)) continue;
        seen.add(sourceId);
        const ancestor = await managerAttention.read({ tenantId: TENANT_ID, projectId, sourceId });
        if (maintenanceStopped(signal)) return [];
        if (ancestor !== undefined) attention.push(ancestor);
      }
    }
    const requestedCandidates = new Set(pending.protectedCandidateIds);
    for (const task of tasks) if (task.lifecycle !== "CLOSED") {
      if (task.executionContract?.git?.baseCandidate !== undefined) requestedCandidates.add(task.executionContract.git.baseCandidate.candidateId);
      for (const source of task.executionContract?.git?.sourceCandidates ?? []) requestedCandidates.add(source.candidateId);
    }
    for (const source of attention) for (const candidate of source.agentMerge?.sources ?? []) requestedCandidates.add(candidate.candidateId);
    const candidates = requestedCandidates.size === 0 ? [] : await git.listCandidates(projectId, { candidateIds: [...requestedCandidates] });
    if (maintenanceStopped(signal)) return [];
    const attempts = agentAttemptControls?.observeActiveAttempts(projectId) ?? [];
    return candidateTaskCheckouts({ checkouts, tasks, attention, receipts: projectManagerAttention(page.events).receiptHistory, cutoffISO, candidates, ...pending,
      protectedWorkItemIds: [...pending.protectedWorkItemIds, ...attempts.flatMap(control => control.workItemId === undefined ? [] : [control.workItemId])] });
  };
  const checkoutMaintenance = new TaskCheckoutMaintenance({
    now, schedule: (run, delay) => { const timer = setTimeout(run, delay); timer.unref?.(); return timer; },
    unschedule: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    projectIds: async signal => {
      if (maintenanceStopped(signal)) return [];
      const registry = await loadRegistry();
      return maintenanceStopped(signal) ? [] : registry.projects.map(project => project.id);
    },
    retentionHours: () => limits.value("taskCheckoutRetentionHours"),
    intervalMs: () => limitAmount(limits, "taskCheckoutCleanupMinutes"),
    batchSize: () => limits.value("taskCheckoutCleanupBatch"),
    eligible: eligibleTaskCheckouts,
    validate: (projectId, workspaceId, cutoffISO, signal) => validateTaskCheckoutMaintenanceGuards({
      stopped: () => maintenanceStopped(signal),
      retentionHours: () => limits.value("taskCheckoutRetentionHours"),
      eligible: async () => (await eligibleTaskCheckouts(projectId, cutoffISO, signal)).some(group => group.workspaceId === workspaceId),
    }),
    archive: (projectId, workspaceId, validate, signal) => options.projectGit!.archiveTaskCheckout!({ projectId, workspaceId }, validate, signal),
    warning: (reasonCode, checkout) => recordDiagnostic(options.diagnostics, { severity: "warning", subsystem: "runtime", stage: "taskCheckoutMaintenance",
      code: "TASK_CHECKOUT_MAINTENANCE_DEFERRED", reasonCode,
      ...(checkout && { projectId: checkout.projectId,
        operationId: "checkout:" + createHash("sha256").update(checkout.workspaceId).digest("hex").slice(0, 32) }) }),
  });
  /** Startup: apply phase approvals decided before their plan effect committed, then restore decision messages and attention. */
  const reconcileProjectPlanDecisions = async (project: RegisteredProject, readPage = readSnapshotEvents): Promise<void> => {
    const page = await readPage({ projectId: project.id, activityLimit: 1 });
    for (const approval of projectApprovals(page.events)) {
      if (approval.parkedAction["kind"] === PROJECT_PLAN_STAGE_APPROVAL_KIND && approval.status === "DECIDED") {
        await projectPlanDecisions.applyApproval(project, approval, false);
      }
    }
    await projectPlanDecisions.reconcile(project);
  };
  /** Approval conflicts behind a phase decision are state conflicts, like plan rejections. */
  const planApprovalConflicts = async <T,>(run: () => Promise<T>): Promise<T> => {
    try { return await run(); }
    catch (error) {
      if (error instanceof ApprovalConflictError || error instanceof ApprovalHashMismatchError ||
        error instanceof ApprovalInvariantError || error instanceof SelfApprovalError) {
        throw Object.assign(new Error("PLAN_REVIEW_NOT_PENDING"), { statusCode: 409, orchestraReasonCode: "PLAN_REVIEW_NOT_PENDING" });
      }
      throw error;
    }
  };
  /** The local human's registered project for a plan decision; anything else is not found. */
  const humanPlanProject = async (command: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }) => {
    if (command.tenantId !== TENANT_ID || command.subjectId !== SUBJECT_ID) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
    const project = (await loadRegistry()).projects.find(({ id }) => id === command.projectId);
    if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
    return project;
  };
  const cockpitMemoryCommands = new CockpitMemoryCommandPort({
    collaboration,

    /** Require the local human, authorization generation and registered project for memory commands. */
    async authorize(input) {
      const current = await loadRegistry();
      return input.tenantId === TENANT_ID &&
        input.subjectId === SUBJECT_ID &&
        input.authorizationGeneration === AUTHORIZATION_GENERATION &&
        hasProject(current, input.projectId)
        ? {
            tenantId: TENANT_ID,
            projectId: input.projectId,
            actorId: SUBJECT_ID,
            actorKind: "human",
            correlationId: `correlation:memory-curation:${randomUUID()}`,
            classification: ["internal"],
          }
        : undefined;
    },

    /** Publish a project invalidation after a memory command changes its read model. */
    invalidate(projectId) {
      projectionInvalidations.publish({
        tenantId: TENANT_ID,
        scope: { kind: "project", resourceId: projectId },
      });
    },
  });
  const cockpitCommands: CockpitCommandPort = {

    /** Dispatch desktop stop and version-fenced approval decisions here; delegate remaining commands to the memory adapter. */
    async dispatch(request) {
      if (request.command.kind === "desktopStop") {
        if (request.tenantId !== TENANT_ID || request.subjectId !== SUBJECT_ID) {
          throw Object.assign(new Error("resource not found"), { statusCode: 404 });
        }
        await desktopControl.stop();
        const current = await loadRegistry();
        for (const project of current.projects) {
          projectionInvalidations.publish({
            tenantId: TENANT_ID,
            scope: { kind: "project", resourceId: project.id },
          });
        }
        return { commandId: request.command.idempotencyKey };
      }
      if (request.command.kind !== "approvalDecision") {
        return await cockpitMemoryCommands.dispatch(request);
      }
      if (request.tenantId !== TENANT_ID || request.subjectId !== SUBJECT_ID) {
        throw Object.assign(new Error("resource not found"), { statusCode: 404 });
      }
      let approval: ApprovalState;
      try {
        approval = await approvalService.load(
          request.tenantId,
          request.command.approvalId,
        );
      } catch (error) {
        if (error instanceof ApprovalNotFoundError) {
          throw Object.assign(new Error("resource not found"), { statusCode: 404 });
        }
        throw error;
      }
      const current = await loadRegistry();
      const project = current.projects.find(({ id }) => id === approval.projectId);
      if (project === undefined) {
        throw Object.assign(new Error("resource not found"), { statusCode: 404 });
      }
      const command = request.command;
      try {
        const decided = await approvalService.decide({
          aggregateId: command.approvalId,
          expectedVersion: command.expectedVersion,
          decision: command.decision,
          actionHash: command.actionHash,
          ...(command.reasonRef === undefined ? {} : { reasonRef: command.reasonRef }),
          ...(command.changesRef === undefined ? {} : { changesRef: command.changesRef }),
          idempotencyKey: command.idempotencyKey,
          idempotencyFingerprint: approvalFingerprint(
            command as unknown as JsonObject,
          ),
        }, approvalAuthority(
          project.id,
          { kind: "human", id: SUBJECT_ID },
          command.idempotencyKey,
        ));
        // ADR-311: a phase approval completes or returns its plan phase; other approvals are requirement acceptances.
        if (decided.state.parkedAction["kind"] === PROJECT_PLAN_STAGE_APPROVAL_KIND) {
          await projectPlanDecisions.applyApproval(project, decided.state, true);
        } else {
          await reconcileRequirementApprovalDecision(project, decided.state, true);
        }
      } catch (error) {
        if (
          error instanceof ApprovalConflictError ||
          error instanceof ApprovalHashMismatchError ||
          error instanceof ApprovalInvariantError ||
          error instanceof SelfApprovalError ||
          error instanceof ProjectPlanError
        ) throw Object.assign(error, { statusCode: 409 });
        throw error;
      }
      projectionInvalidations.publish({
        tenantId: TENANT_ID,
        scope: { kind: "project", resourceId: project.id },
      });
      return { commandId: command.idempotencyKey };
    },
  };

  // Log each gallery refusal once per project until its uncached read succeeds.
  const cockpitGalleryWarnings = new Map<string, Set<string>>();
  /** Assemble requested cockpit views from authorized incremental state, keeping live authority and runtime observations outside cached projections. */
  const projectSnapshot = async (
    projectId: string,
    views?: readonly CockpitDetailView[],
    historyViews?: readonly CockpitDetailView[],
  ): Promise<{
    readonly boundaryPosition: string;
    readonly version: number;
    readonly projection: ProjectCockpitProjection;
  }> => {
    // Sample before any projection reads. A concurrent commit may be replayed,
    // but can never be skipped between the returned view and its subscription.
    const boundary = await events.readProjectFeedTail({ tenantId: TENANT_ID, projectId, limit: 1 });
    const current = await loadRegistry();
    const project = current.projects.find(({ id }) => id === projectId);
    if (project === undefined) {
      throw new Error("PROJECT_REGISTRY_SCOPE_MISSING");
    }
    const record = await projections.read({
      tenantId: TENANT_ID,
      subjectId: SUBJECT_ID,
      projectId,
    });
    if (record === undefined) throw new Error("SIDECAR_PROJECTION_MISSING");
    const channelId = projectRoomChannelId(TENANT_ID, projectId);
    const storedProjection = structuredClone(record.projection) as JsonObject;
    const {
      memoryInspector: _storedMemoryInspector,
      requirementReview: _storedRequirementReview,
      planReview: _storedPlanReview,
      taskOutputSummaries: _storedTaskOutputs,
      deliverySummary: _storedDeliverySummary,
      ...projection
    } = storedProjection;
    const page = await readSnapshotEvents({ projectId });
    const managerAttentionProjection = projectManagerAttention(page.events);
    const managerTurnFailures = managerAttentionProjection.managerTurnFailures;
    const requestedViews = new Set([...(views ?? COCKPIT_DETAIL_VIEWS), ...(historyViews ?? [])]);
    // Existing clients have no history selector. They retain their complete Work list and agent streams.
    const workHistory = historyViews === undefined || requestedViews.has("workHistory");
    const agentHistory = historyViews === undefined || requestedViews.has("agentHistory");
    /** Key cached views by registry/project revisions and the committed event identities they depend on. */
    const revision = (source: readonly CommittedDomainEvent[], types: readonly string[]): string =>
      createHash("sha256").update(JSON.stringify([current.version, project.revision, ...source.filter(event => types.includes(event.aggregate.type))
        .map(event => event.id)])).digest("hex");
    // Replay checkpoint/delta histories once for all views of this channel revision.
    // The room still checks current membership on each authorized cockpit read.
    const channels = await cockpitReadModels.read(projectId, "channels", revision(page.events, ["work_item_channel"]),
      () => latestProjectChannels(page.events, projectId));
    const channel = readChannel(channels.find(item => item.channelId === channelId), SUBJECT_ID);
    // Restore the human's workflow from the full authorized room before trimming the visible conversation.
    const journeyMode = latestJourneyMode(channel?.messages ?? []);
    const journeyKind = journeyMode === undefined ? undefined : latestJourneyKind(channel?.messages ?? []);
    const workRevision = revision(page.events, ["workItem"]);
    const reviewRevision = revision(page.events, ["requirementSet", "planVersion", "approval", "workItem", REVIEW_AGGREGATE]);
    const outputRevision = revision(page.events, ["workItem", "project_output_selection"]);
    const visibleProjectMessages = channel?.messages.filter(
      (message) =>
        !isInternalProjectRoomAuthor(message.authorId)
        && message.publicProcessNote === undefined && message.managerReplyDraft === undefined,
    ) ?? [];
    const committedWindow = selectChannelHistory(
      visibleProjectMessages,
      undefined,
      limits.value("chatHistoryPage"),
      limits.value("chatHistoryPage"),
    );
    const { jiraSources, closedTaskIds } = await cockpitReadModels.read(projectId, "workSources", workRevision, () => {
      const sources = projectJiraSources(page.events).filter(({ state }) => state.projectId === projectId);
      // Match projectJira's flat Task list. A retained epic/feature channel keeps its existing history.
      const closed = sources.filter(({ state }) => state.kind !== "epic" && state.kind !== "feature" && isClosedCockpitWork(state.lifecycle));
      return { jiraSources: sources, closedTaskIds: new Set(closed.map(({ state }) => state.id)) };
    });
    const teamConversations = projectTeamConversations(page.events, {
      projectId,
      projectRoomChannelId: channelId,
      subjectId: SUBJECT_ID,
      messageLimit: limits.value("chatHistoryPage"),
      closedTaskIds,
      presentAgent: (agentId) =>
        registeredProjectAgentPresentation(project, agentId),
    }, channels);
    const correspondenceRevision = teamConversations.map(item => item["conversationId"]).join(",");
    const { jira, workItemsById, taskTitles } = await cockpitReadModels.read(projectId, "work", `${workRevision}:${correspondenceRevision}`, () => {
      const jira = projectJira(jiraSources, {
        asOfPosition: page.nextAfter ?? "0",
        asOf: now(),
        correspondences: teamConversations.map((conversation) => ({
          workItemId: conversation["workItemId"] as string,
          conversationId: conversation["conversationId"] as string,
          workItemRoute: conversation["workItemRoute"] as string,
          threadRoute: conversation["threadRoute"] as string,
        })),
        truncated: false,
      });
      return { jira, workItemsById: new Map(jira.items.map(item => [item.id, item])),
        taskTitles: new Map(jira.items.filter(({ level }) => level === "task").map(({ id, title }) => [id, title])) };
    });
    const directSources = new Set((channel?.messages ?? []).filter((message) => message.authorKind === "human" &&
      (message.humanCommand !== undefined || message.humanDecisionRef !== undefined)).map((message) => message.humanDecisionRef ?? message.messageId));
    const humanTaskIds = new Set([
      ...jira.items.filter((item) => item.executionContract?.humanDirection !== undefined).map(({ id }) => id),
      ...projectConsultations(page.events).filter((state) => directSources.has(state.sourceMessageId)).map(({ id }) => id),
    ]);
    const committed = projectRoomEntries(
      project,
      channelId,
      committedWindow.messages,
      managerTurnFailures,
      taskTitles,
      managerAttentionProjection.commandReceipts,
      humanTaskIds,
      channel?.messages ?? [],
      new Map(managerAttentionProjection.states.flatMap(state => state.agentInput === undefined ? [] : [[state.sourceId, state.agentInput] as const])),
    );
    const dashboardSources = await Promise.all(
      current.projects.map(async (candidate) => {
        if (candidate.id === projectId) {
          return {
            project: candidate,
            jira,
            approvals: projectApprovals(page.events),
            activeRunCount:
              agentAttemptControls?.observeActiveAttempts(candidate.id).length ?? 0,
          };
        }
        const activeRunCount = agentAttemptControls?.observeActiveAttempts(candidate.id).length ?? 0;
        // Cards use current Tasks, their filing requests and approvals. Opening one
        // project must never hydrate another project's chat or runtime activity.
        const heads = await Promise.all(["workItem", "manager_hierarchy_command", "approval"].map(aggregateType =>
          events.readProjectFeedTail({ tenantId: TENANT_ID, projectId: candidate.id, aggregateType, limit: 1 })));
        const dashboardRevision = JSON.stringify(heads.map(head => head.events[0]?.id ?? null));
        const source = await cockpitReadModels.read(candidate.id, "dashboard", dashboardRevision, async () => {
          const [jira, approvals] = await Promise.all([readManagerTaskList(candidate.id, true), readManagerHeads(candidate.id, "approval")]);
          return { jira, approvals: projectApprovals(approvals) };
        });
        return { project: candidate, activeRunCount, ...source };
      }),
    );
    const dashboard = projectDashboardProjection(dashboardSources);
    const memoryInspectorProjection = !requestedViews.has("memory") ? undefined : await projectMemoryInspector.project({
      tenantId: TENANT_ID,
      projectId,
      snapshotEvents: page.events,
      currentMemory: projectMemoryProjection({
        project,
        retrieval: true,
        ...(channel === undefined ? {} : { communication: {
          channel: { ...channel, messages: channel.messages.filter((message) =>
            !isInternalProjectRoomAuthor(message.authorId)) },
          tenantId: TENANT_ID, readerId: SUBJECT_ID, classification: "internal",
        } }),
        requirementSets: projectRequirementSets(page.events),
        plans: projectPlanVersions(page.events),
        jira,
        events: page.events,
        observedAt: now(),
      }),
    });
    const presentedTeamConversations = teamConversations.map((conversation) => {
      const workItem = workItemsById.get(conversation["workItemId"] as string);
      return {
        ...conversation,
        messages: (conversation["messages"] as readonly JsonObject[]).map((entry) => {
          const update = entry["taskUpdate"] as JsonObject | undefined;
          const title = update === undefined ? undefined : taskTitles.get(update["workItemId"] as string);
          return title === undefined ? entry : { ...entry, taskUpdate: { ...update, workItemTitle: title,
            ...(humanTaskIds.has(update!["workItemId"] as string) ? { audience: "human" } : {}) } };
        }),
        ...(workItem === undefined
          ? {}
          : { workItemKey: workItem.key, workItemTitle: workItem.title }),
      };
    });
    const submittedOutputs = projectOutputs === undefined || !requestedViews.has("output") ? undefined :
      await cockpitReadModels.read(projectId, "output", outputRevision, () =>
        projectOutputs.context(TENANT_ID, projectId, projectOutputTaskIds(jira)));
    const taskOutputSummaries = submittedOutputs === undefined ? undefined : projectSubmittedOutputSummaries(jira, submittedOutputs,
      projectSubmissionMessageCoordinates(page.events, projectId, channels));
    // A scoped read that omitted Output has no inventory yet. Only adapters
    // without Output custody need the legacy "file list not recorded" fallback.
    const deliverySummary = projectOutputs === undefined
      ? projectDeliverySummary({ jira, submissionMessages: projectSubmissionMessageCoordinates(page.events, projectId, channels) })
      : taskOutputSummaries?.find(({ output }) => output?.submissionId === submittedOutputs?.current.result?.submissionId &&
        output?.workItemId === submittedOutputs?.current.result?.workItemId);
    // Acceptance previews recheck current authority/policy; do not cache authorization.
    const requirementReview = !requestedViews.has("review") ? undefined : await projectRequirementReview(project, page.events);
    const planReview = !requestedViews.has("review") ? undefined : await projectPlanReview(project, page.events);
    const managerCommunication = managerCommunicationProjection(projectId, managerTurnFailures);
    // ADR-375/UI-106: optional custody metadata must not prevent an authorized
    // project from opening. Retry this uncached read on every snapshot; retain
    // authority refusals, unknown failures and final projection validation.
    let chatImageGallery: Awaited<ReturnType<GeneratedChatImageStorePort["gallery"]>>;
    try {
      chatImageGallery = await generatedChatImages.gallery(projectId);
      cockpitGalleryWarnings.delete(projectId);
    }
    catch (error) {
      const failure = typeof error === "object" && error !== null ? error as { readonly code?: unknown; readonly statusCode?: unknown; readonly status?: unknown } : undefined;
      const reasonCode = typeof failure?.code === "string" ? failure.code :
        error instanceof Error && error.message === "CHAT_IMAGE_GALLERY_INVALID" ? "CHAT_IMAGE_GALLERY_INVALID" : undefined;
      if (failure?.statusCode === 401 || failure?.statusCode === 403 || failure?.status === 401 || failure?.status === 403 || reasonCode === undefined ||
        !["ENOENT", "EACCES", "EPERM", "EBUSY", "EIO", "EMFILE", "ENFILE", "ENOTDIR",
          "CHAT_IMAGE_NOT_FOUND", "CHAT_IMAGE_GALLERY_TOO_LARGE", "CHAT_IMAGE_GALLERY_INVALID"].includes(reasonCode)) throw error;
      const noted = cockpitGalleryWarnings.get(projectId) ?? new Set<string>();
      if (!noted.has(reasonCode)) {
        noted.add(reasonCode);
        cockpitGalleryWarnings.set(projectId, noted);
        void recordDiagnostic(options.diagnostics, { severity: "warning", code: "COCKPIT_CHAT_IMAGE_GALLERY_UNAVAILABLE",
          subsystem: "storage", stage: "cockpitProjection", projectId, outcome: "degraded", reasonCode, counters: { omittedGalleries: 1 } });
      }
    }
    const observedManagerActivity = managerObservedActivity(projectId);
    const activeAttemptControls = agentAttemptControls?.observeActiveAttempts(project.id) ?? [];
    // One observation for both queue membership and timing. The worker can start while the rest of the view loads.
    const slotProgress = subagentTurnSlots.progress(project.id);
    const queuedTaskIds = [...slotProgress].flatMap(([id, slot]) => slot.kind === "admitted" ? [] : [id]);
    const managerId = project.team.manager?.id;
    const managerTasks = new Set(activeAttemptControls.flatMap(control =>
      control.agentId === managerId && control.state === "running" && control.workItemId !== undefined ? [control.workItemId] : []));
    const responding = managerCommunication?.state === "responding";
    const activeManager = managerId !== undefined && (responding || managerTasks.size > 0)
      ? { id: managerId, ...(responding ? { since: managerCommunication.observedAt } : {}), workItemIds: managerTasks } : undefined;
    const streamOptions = {
      projectId,
      projectRoomChannelId: channelId,
      projectRoomMessages: channel?.messages ?? [],
      resolveAgentId: (authorId: string) => registeredProjectAgent(project, authorId)?.id,
    };
    const activityAgents = new Map([
      ...(project.team.manager === undefined ? [] : [project.team.manager]),
      ...project.team.consultants,
    ].map(({ id, name }) => [id, name]));
    const runtimeStreams = projectRuntimeStreams(page.events, projectId, streamOptions.projectRoomMessages,
      agentHistory ? undefined : { team: activityAgents, ...(activeManager === undefined ? {} : { currentManagerId: activeManager.id }) });
    const publicNarratives = agentHistory ? projectAgentWorkNarratives(page.events, streamOptions, channels) : undefined;
    const liveStreams = agentHistory || activeManager !== undefined ? projectAgentLiveStreams(page.events, {
      ...streamOptions, ...(!agentHistory && activeManager !== undefined ? { currentManager: activeManager } : {}),
    }, channels, runtimeStreams) : undefined;
    const canvases = projectCanvasProjections({
      tenantId: TENANT_ID,
      projectId,
      asOfPosition: page.nextAfter ?? "0",
      asOfInstant: page.events.at(-1)?.recordedAt ?? now(),
      requirementSets: projectRequirementSets(page.events),
      planVersions: projectPlanVersions(page.events),
      consultations: projectConsultations(page.events).filter(
        ({ specification }) => specification.interactionMode !== "planningStudio",
      ),
      workItems: jiraSources.map(({ state }) => state),
    });
    const recoveryObservations = agentAttemptControls?.observeRecovery?.(project.id) ?? [];
    const workingOutputByAgent = new Map<string, {
      readonly attemptId: string;
      readonly files: readonly string[];
      readonly fileCount: number;
    }>();
    if (workWorkingOutputFiles !== undefined && requestedViews.has("output")) {
      await Promise.all(activeAttemptControls.map(async (control) => {
        try {
          const files = [...new Set(await workWorkingOutputFiles(
            project.id,
            control.agentAttemptId,
          ))].sort();
          workingOutputByAgent.set(control.agentId, {
            attemptId: control.agentAttemptId,
            files: files.slice(0, 128),
            fileCount: files.length,
          });
        } catch {
          // A provider may be replacing a file while the projection is sampled.
          // Omit that non-authoritative snapshot; never fail the project cockpit.
        }
      }));
    }
    const recovery = startupRecovery.observe(projectId);
    const { reviewGroups, pendingProgress, taskRetries, recoveryNeedsYou, usageLimits } = await projectRecoveryView(
      project, jira, jiraSources, page.events, managerAttentionProjection, activeAttemptControls, queuedTaskIds);
    // ADR-352: while a phase waits for review, its card shows what the phase spent and a forecast
    // for the phase approving starts. Usage is read only then, and a failed read leaves it out.
    const currentPlan = latestProjectPlan(page.events, projectId);
    const designSummaries = await cockpitReadModels.read(projectId, "designs", revision(page.events, ["projectDesign", "workItem"]), () =>
      projectDesignSummaries(latestProjectDesigns(page.events, projectId).filter(hasProjectDesignDocument), jiraSources,
        async output => (await outputCustody?.recordedRevision?.(projectId, output))?.files));
    // ADR-359: several phases may wait for review at once; each card shows its own phase's spend.
    const waitingReviews = currentPlan === undefined ? [] : projectPlanReviews(currentPlan);
    const reviewSpends = waitingReviews.length === 0 ? undefined : await usageTelemetry.read({ tenantId: TENANT_ID, projectId })
      .then(records => new Map(waitingReviews.flatMap(({ stageId }) => {
        const spend = projectReviewSpend({ plan: currentPlan!, tasks: usageAttributionTasks(jiraSources), records, stageId });
        return spend === undefined ? [] : [[stageId, spend] as const];
      }))).catch(() => undefined);
    // ADR-360 step 4: each review shows the designs its phase cites as they stood when it was submitted, from each design's own
    // history: the snapshot keeps only a design's newest event. A design that cannot be read is left out.
    const reviewDesigns = waitingReviews.length === 0 ? undefined : (await Promise.all(projectPlanReviewDesignNames(currentPlan, jira.items)
      .map((name) => projectDesigns.states(TENANT_ID, projectId, name).catch(() => [])))).flat();
    // ADR-375: closed and cancelled Tasks travel as summaries and their threads empty; both load when the
    // human opens them. Everything else above reads the complete Tasks.
    const stateSince = new Map(Object.entries(page.workItemStateSince ?? {}));
    const lazyWork = lazyCockpitWork({ items: jira.items, conversations: presentedTeamConversations, stateSince, includeClosedTasks: workHistory });
    const questions = projectOpenAgentQuestions(channel?.messages ?? [], project.team.manager?.id);
    const workPlan = projectWorkPlan(currentPlan, jira, project.team.manager?.id,
      { stateSince, ...(reviewSpends === undefined ? {} : { reviewSpends }),
        ...(reviewDesigns === undefined ? {} : { designs: reviewDesigns }) });
    const assetApprovalCount = await pendingAssetReview(projectId, page, jira,
      managerCommunication?.state === "ready" && !questions.length, () => workPlan, currentPlan);
    const finalized = projectCockpitProjection(cockpitMemoryCommands.decorate(
        projectId,
        enrichWithProjectRegistry(
          {
            ...projection,
            loadedViews: [...requestedViews],
            viewRevisions: { work: workRevision, review: reviewRevision, output: outputRevision },
            ...(recovery === undefined ? {} : { startupRecovery: { ...recovery } }),
            selectedChannelVersion: channel?.version ?? 1,
            ...(journeyMode === undefined ? {} : { journeyMode }),
            ...(journeyKind === undefined ? {} : { journeyKind }),
            provisional: managerActivityProjection(projectId, channelId),
            ...(managerCommunication === undefined
              ? {}
              : { managerCommunication }),
            ...(chatImageGallery === undefined ? {} : { chatImageGallery: JSON.parse(JSON.stringify(chatImageGallery)) as JsonObject }),
            committed,
            committedHistory: committedWindow.history,
            ...JSON.parse(JSON.stringify(projectGitChangeProjection(page.events, {
              tenantId: TENANT_ID, projectId,
              messages: [...committedWindow.messages, ...projectGitChangeMessages(page.events, projectId, lazyWork.conversations, channels)],
              requests: taskRequests(jira.items), undoing: requestUndos.undoing(projectId), undoingTasks: requestUndos.undoingTasks(projectId), checking: projectChecks.running(projectId),
            }))) as JsonObject,
            dashboard,
            ...(memoryInspectorProjection === undefined
              ? {}
              : { memoryInspector: { ...memoryInspectorProjection,
                technicalCollaboration: JSON.parse(JSON.stringify(projectTechnicalCollaboration(page.events, now(), false, [], { team: project.team, jira }))) as JsonObject,
              } }),
            // ADR-323: the Agent's questions the human has not answered; the flyout on the message box asks them.
            ...(questions.length === 0 ? {} : { agentQuestions: JSON.parse(JSON.stringify(questions)) as JsonObject[] }),
            // ADR-337: when each request waiting on the human goes ahead by default; the flyout shows it.
            ...((deadlines) => deadlines.length === 0 ? {} : { humanWaitDefaults: deadlines.map(({ kind, id, decidesAt, immediate }) =>
              ({ kind, id, decidesAt, ...(immediate ? { immediate: true } : {}) })) })(
              humanWaitDeadlines(projectHumanWaits({ plan: latestProjectPlan(page.events, projectId), items: jira.items,
                journeyMode, automaticManagerId: await automaticManagerId(project, jira.items),
                questions, stateSince }), limits.value("humanWaitMinutes"),
                projectActiveSince.get(projectId))),
            // ADR-311/312: Plan mode draws the shared plan beside its Tasks. Without one, it opens on the
            // blank plan, which the human's first edit or template records. The playbooks start a plan, and a
            // draft can switch to another. ADR-315: the project's diagrams, newest first, for its diagram
            // tabs. ADR-360: the project's designs, newest first, which Design mode lists; step 4: each
            // review shows the designs its phase built from. ADR-405: where the project stands on its flow,
            // Mind map › Design › Plan › Code, from those diagrams, designs and plan.
            workHierarchy: JSON.parse(JSON.stringify(((plan, diagrams, designs) => ({ ...jira,
              ...(historyViews === undefined ? {} : { closedTaskCount: lazyWork.closedTaskCount }),
              truncated: jira.truncated || lazyWork.omittedTasks > 0,
              items: lazyWork.items.map(item => recoveryNeedsYou.has(item.id) ? { ...item, recovery: "needsYou" as const, ...usageLimits.get(item.id) } : item),
              ...(plan === undefined ? { blankPlan: projectWorkPlan(blankProjectPlan(projectId), jira, project.team.manager?.id) } : { plan }),
              playbooks: projectPlaybookCatalog(), ...(diagrams.length === 0 ? {} : { diagrams }), ...(designs.length === 0 ? {} : { designs }),
              flow: projectWorkFlow({ plan: currentPlan, diagrams, designs }) }))(
              workPlan && assetApprovalCount ? { ...workPlan, assetApprovalCount,
                waitingOnYou: [...workPlan.waitingOnYou, "Review assets for the active plan"] } : workPlan,
              latestProjectDiagrams(page.events, projectId).filter(hasProjectDiagramDocument).map(projectDiagramSummary),
              designSummaries))) as JsonObject,
            activeWork: activeAgentWorkProjection(project.team, jira),
            ...(taskOutputSummaries === undefined ? {} : { taskOutputSummaries: JSON.parse(JSON.stringify(taskOutputSummaries)) as JsonObject[],
              taskOutputSummariesTruncated: submittedOutputs!.truncated }),
            ...(deliverySummary === undefined
              ? {}
              : {
                  deliverySummary: JSON.parse(
                    JSON.stringify(deliverySummary),
                  ) as JsonObject,
                }),
            desktopControl: JSON.parse(
              JSON.stringify(desktopControl.observe()),
            ) as JsonObject,
            // ADR-354: one card per research run, shown after the human's /research message, and the limits a new run proposes.
            ...((cards) => cards.length === 0 ? {} : { researchRuns: JSON.parse(JSON.stringify(cards)) as JsonObject[] })(
              researchRunCards(jira.items, latestResearchRuns(page.events, projectId), { now: now(),
                ownerLabel: (agentId) => teamAgentName(project.team, agentId),
                stateSince: new Map(Object.entries(page.workItemStateSince ?? {})) })),
            researchDefaults: { minutes: limits.value("researchRunMinutes"), attempts: limits.value("researchRunAttempts") },
            // ADR-355: a folder opened with code in it; the welcome card then offers to map it first. Read from the recorded binding only.
            ...((origin) => origin === undefined ? {} : { codeOrigin: origin })(projectCodeOrigin(page.events, projectId)),
            // ADR-327: the message box follows the human's attachment limits.
            attachmentsPerMessage: limits.value("attachmentsPerMessage"),
            attachmentMaxBytes: limitAmount(limits, "attachmentMegabytes"),
            agentActivity: agentActivityProjection(project.team, jira, {
              stateSince,
              slotProgress,
              paused: executionControl.projectedPause(project.id, page.events),
              recoveryNeedsYou, usageLimits,
              managerReviews: new Set(reviewGroups.length === 0 ? [] : managerReviewWorkItemIds(reviewGroups, jira.items)),
              pendingProgress,
              taskRetries,
              recovery: recoveryObservations,
              ...(managerCommunication === undefined
                ? {}
                : { managerCommunication }),
              ...(observedManagerActivity === undefined
                ? {}
                : { managerObservedActivity: observedManagerActivity }),
              ...(publicNarratives === undefined ? {} : { publicNarratives }),
              ...(liveStreams === undefined ? {} : { liveStreams }),
              currentTaskActivities: projectCurrentTaskActivities(page.events, projectId, activeAttemptControls),
              teamActivity: projectTeamActivity(page.events, {
                recovery: recoveryObservations,
                projectId,
                agents: activityAgents,
                taskTitles,
                workItemActivity: page.workItemActivity,
                sourceTruncated: page.activityTruncated || page.workItemActivityTruncated,
              }, runtimeStreams),
              ...(activeAttemptControls.length === 0
                ? {}
                : { activeAttemptControls }),
              ...(workingOutputByAgent.size === 0
                ? {}
                : { workingOutputByAgent }),
              queuedWorkItemIds: queuedTaskIds,
              // P10AGENTWORK-01: a stopped Task's unanswered blocker or question, from the project room.
              taskReports: projectTaskOwnerReports(channel?.messages ?? []),
            }),
            ...(canvases.length === 0
              ? {}
              : {
                  canvases: JSON.parse(JSON.stringify(canvases)) as JsonObject[],
                }),
            ...(requirementReview === undefined
              ? {}
              : {
                  requirementReview: JSON.parse(
                    JSON.stringify((({ impactDraft: _impactDraft, ...published }) => published)(requirementReview)),
                  ) as JsonObject,
                }),
            ...(planReview === undefined
              ? {}
              : {
                  planReview: JSON.parse(JSON.stringify(planReview)) as JsonObject,
                }),
            teamConversations: lazyWork.conversations,
            chatrooms: JSON.parse(JSON.stringify(projectChatrooms(page.events, {
              projectId, jira, team: project.team, now: now(),
            }))) as JsonObject[],
          },
          current,
          projectId,
        ),
      ));
    // ADR-375: a projection still over the human's project view size shortens its messages first and its Task
    // list last, so the app always opens the project.
    const bounded = boundCockpitProjection(finalized, stateSince, limitAmount(limits, "projectViewMegabytes"));
    noteCockpitTrim(projectId, lazyWork, bounded.trim);
    return { boundaryPosition: boundary.nextAfter ?? "0", version: record.version, projection: bounded.projection };
  };
  /** ADR-375: what each project's cockpit last left out, so the warning is logged once when that changes rather than on every read. */
  const cockpitTrimNotes = new Map<string, string>();
  /** ADR-375: one content-free warning, counts only, when the cockpit starts leaving out more or less of a project's history. */
  const noteCockpitTrim = (projectId: string, work: { readonly omittedTasks: number; readonly omittedConversations: number },
    trim: CockpitTrim | undefined): void => {
    const counters = { omittedTasks: work.omittedTasks + (trim?.omittedTasks ?? 0), omittedThreads: work.omittedConversations,
      trimmedThreads: trim?.trimmedThreads ?? 0, trimmedChatMessages: trim?.trimmedChatMessages ?? 0, trimmedAgents: trim?.trimmedAgents ?? 0,
      summarizedTasks: trim?.summarizedTasks ?? 0, emptiedThreads: trim?.emptiedThreads ?? 0 };
    const signature = Object.values(counters).join(":");
    const untrimmed = Object.values(counters).map(() => "0").join(":");
    if ((cockpitTrimNotes.get(projectId) ?? untrimmed) === signature) return;
    cockpitTrimNotes.set(projectId, signature);
    if (signature === untrimmed) return;
    void recordDiagnostic(options.diagnostics, { severity: "warning", code: "COCKPIT_PROJECTION_TRIMMED", subsystem: "realtime",
      stage: "cockpitProjection", projectId, outcome: "succeeded",
      counters: { ...counters, ...(trim === undefined ? {} : { bytesBefore: trim.bytesBefore, bytesAfter: trim.bytesAfter }) } });
  };

  const cursors = createEncryptedFeedCursorCodec({
    activeKeyVersion: "local-1",
    keys: { "local-1": cursorKey },
  });
  const access: RealtimeAccessPort = {

    /** Fence committed-feed access to the local human and a currently registered project. */
    async authorize(request) {
      const current = await loadRegistry();
      return request.tenantId === TENANT_ID &&
        request.subjectId === SUBJECT_ID &&
        request.scope.kind === "project" &&
        hasProject(current, request.scope.resourceId)
        ? {
            status: "allowed",
            authorizationGeneration: AUTHORIZATION_GENERATION,
            snapshotGeneration: SNAPSHOT_GENERATION,
          }
        : { status: "denied" };
    },
  };
  const snapshotsPort: ProjectionSnapshotPort = {

    /** Recheck snapshot reader identity and project registration before assembling the requested project. */
    async readAuthorized(request) {
      const current = await loadRegistry();
      if (
        request.tenantId !== TENANT_ID ||
        request.subjectId !== SUBJECT_ID ||
        request.scope.kind !== "project" ||
        !hasProject(current, request.scope.resourceId)
      ) {
        throw new Error("SIDECAR_SNAPSHOT_DENIED");
      }
      const snapshot = await projectSnapshot(request.scope.resourceId);
      return {
        boundaryPosition: snapshot.boundaryPosition,
        snapshotGeneration: SNAPSHOT_GENERATION,
        version: snapshot.version,
        // The shared parser has checked every JSON field before the generic snapshot port.
        projection: snapshot.projection as unknown as JsonObject,
      };
    },
  };
  const cockpitProjections = {
    /** Authorize through the projection store, then rebuild only the requested cockpit views. */
    async read(request: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId?: string;
      readonly views?: readonly CockpitDetailView[];
      readonly historyViews?: readonly CockpitDetailView[];
    }) {
      // Preserve the durable projection store's authorization check, then enrich only
      // that authorized view with canonical channel and registry state.
      const record = await projections.read(request);
      if (record === undefined) return undefined;
      const projection =
        typeof record.projection === "object" &&
        record.projection !== null &&
        !Array.isArray(record.projection)
          ? (record.projection as Record<string, unknown>)
          : undefined;
      const loadedProjectId = projection?.["loadedProjectId"];
      if (typeof loadedProjectId !== "string") {
        throw new Error("SIDECAR_PROJECTION_INVALID");
      }
      // Reuse the existing snapshot authority/generation barrier for scoped reads.
      const scopedSnapshots = new SnapshotService({
        snapshots: { readAuthorized: async () => {
          const snapshot = await projectSnapshot(loadedProjectId, request.views, request.historyViews);
          return { ...snapshot, snapshotGeneration: SNAPSHOT_GENERATION,
            projection: snapshot.projection as unknown as JsonObject };
        } }, access, cursors, now, cursorTtlMs: 24 * 60 * 60 * 1_000,
      });
      const snapshot = await scopedSnapshots.read({ tenantId: request.tenantId, subjectId: request.subjectId,
        scope: { kind: "project", resourceId: loadedProjectId }, filterHash: "unfiltered-v1" });
      return snapshot === undefined ? undefined : { version: snapshot.version, projection: snapshot.projection, feedCursor: snapshot.cursor };
    },
  };
  const cockpitHistory = {
    /** Open only the registered project's human-visible conversation. No work, runtime or feed state is needed here. */
    async readOpening(request: { readonly tenantId: string; readonly subjectId: string; readonly projectId: string }) {
      if (request.tenantId !== TENANT_ID || request.subjectId !== SUBJECT_ID) return undefined;
      const project = (await loadRegistry()).projects.find(({ id }) => id === request.projectId);
      if (project === undefined) return undefined;
      const channelId = projectRoomChannelId(request.tenantId, project.id);
      const channel = await collaboration.readChannel(channelId, { tenantId: request.tenantId, projectId: project.id,
        actorId: request.subjectId, actorKind: "human", correlationId: `opening-chat:${project.id}`, classification: ["internal"] });
      if (channel === undefined) return undefined;
      const visible = channel.messages.filter(message =>
        message.deliveredMemberIds.includes(request.subjectId) && message.tombstone === undefined &&
        message.publicProcessNote === undefined && message.managerReplyDraft === undefined &&
        !isInternalProjectRoomAuthor(message.authorId) &&
        (message.authorKind === "human" || (message.authorId === project.team.manager?.id &&
          !message.managerConsultantResponses?.length && message.consultantUpdate === undefined)));
      const page = selectChannelHistory(visible, undefined, Math.min(12, limits.value("chatHistoryPage")));
      const communication = managerCommunicationProjection(project.id);
      const controls: import("@orchestra/schemas/wire").OpeningChatControls | undefined =
        project.team.manager === undefined ? undefined : {
          channelId, channelVersion: channel.version, authorizationGeneration: AUTHORIZATION_GENERATION,
          state: activatedProjects.get(project.id) !== project.revision ? "resume" :
            communication === undefined || communication.state === "ready" || communication.state === "responding" ? "ready" : "waiting",
        };
      return { projectId: project.id, history: page.history,
        ...(controls === undefined ? {} : { controls }),
        messages: projectRoomEntries(project, channelId, page.messages, [], new Map(), [], new Set(), visible) };
    },
    /** Page authorized channel history while retaining reply context, typed command receipts and project Git metadata. */
    async read(request: {
      readonly tenantId: string;
      readonly subjectId: string;
      readonly projectId: string;
      readonly channelId: string;
      readonly before?: string;
      readonly limit: number;
    }) {
      const current = await loadRegistry();
      const project = current.projects.find(({ id }) => id === request.projectId);
      if (
        request.tenantId !== TENANT_ID
        || request.subjectId !== SUBJECT_ID
        || project === undefined
      ) return undefined;
      const page = await readSnapshotEvents({ projectId: request.projectId });
      const channelEvents = page.events.filter((event) =>
        event.aggregate.type === "work_item_channel"
        && event.aggregate.id === request.channelId
      );
      if (channelEvents.length === 0) return undefined;
      const channel = replayChannelEvents(channelEvents).channel;
      if (channel.projectId !== request.projectId) return undefined;
      const isProjectRoom = request.channelId === projectRoomChannelId(
        TENANT_ID,
        request.projectId,
      );
      const visible = channel.messages.filter((message) =>
        message.publicProcessNote === undefined && message.managerReplyDraft === undefined
        && (!isProjectRoom || !isInternalProjectRoomAuthor(message.authorId))
      );
      const selected = selectChannelHistory(
        visible,
        request.before,
        request.limit,
        limits.value("chatHistoryPage"),
      );
      const managerTurnFailures = isProjectRoom
        ? projectManagerAttention(page.events).managerTurnFailures
        : [];
      const jira = projectJira(projectJiraSources(page.events).filter(({ state }) => state.projectId === request.projectId), {
        asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false,
      });
      const taskTitles = new Map(jira.items.filter(({ level }) => level === "task").map(({ id, title }) => [id, title]));
      const directSources = new Set((channel?.messages ?? []).filter((message) => message.authorKind === "human" &&
        (message.humanCommand !== undefined || message.humanDecisionRef !== undefined)).map((message) => message.humanDecisionRef ?? message.messageId));
      const humanTaskIds = new Set([
        ...jira.items.filter((item) => item.executionContract?.humanDirection !== undefined).map(({ id }) => id),
        ...projectConsultations(page.events).filter((state) => directSources.has(state.sourceMessageId)).map(({ id }) => id),
      ]);
      return {
        messages: projectRoomEntries(
          project,
          request.channelId,
          selected.messages,
          managerTurnFailures,
          taskTitles,
          projectManagerAttention(page.events).commandReceipts,
          humanTaskIds,
          visible,
          new Map(projectManagerAttention(page.events).states.flatMap(state => state.agentInput === undefined ? [] : [[state.sourceId, state.agentInput] as const])),
        ),
        history: selected.history,
        ...projectGitChangeProjection(page.events, { tenantId: request.tenantId,
          projectId: request.projectId, messages: selected.messages,
          requests: taskRequests(jira.items), undoing: requestUndos.undoing(request.projectId), undoingTasks: requestUndos.undoingTasks(request.projectId),
          checking: projectChecks.running(request.projectId) }),
      };
    },
  };
  const snapshots = new SnapshotService({
    snapshots: snapshotsPort,
    access,
    cursors,
    now,
    cursorTtlMs: 24 * 60 * 60 * 1_000,
  });
  const sessions = new CommittedFeedSession({
    feed: new CommittedFeed({
      store: events,
      cursors,
      now,
      cursorTtlMs: 24 * 60 * 60 * 1_000,
    }),
    access,
    waiter: createPollingFeedWaiter(1_000),
    projectionInvalidations,
    snapshots,
  });
  const server = await buildHttpServer({
    authenticator: compositeAuthenticator(
      createLocalSessionAuthenticator({
      sessionToken,
      tenantId: TENANT_ID,
      subjectId: SUBJECT_ID,
      }),
      agentBridge,
      managerContextBridge,
      projectReadContextBridge,
    ),
    requestIds: { nextId: () => `request-${randomUUID()}` },
    correlationIds: { nextId: () => `correlation-${randomUUID()}` },
    ...(options.diagnostics === undefined
      ? {}
      : { diagnostics: options.diagnostics }),
    // Windows Tauri serves packaged assets from this fixed first-party origin. The
    // renderer's CSP separately pins the current ephemeral service origin.
    browserOrigins: ["http://tauri.localhost"],
    bodyLimitBytes: 25 * 1024 * 1024,

    /** Bind HTTP routes to shared services and their human, Manager or exact-attempt authorization adapters. */
    registerRoutes(instance) {
      if (options.onStopRequested !== undefined) registerServiceMaintenanceRoutes(instance, {
        instanceId,
        busy: () => [...taskActivationOwner.pending(), ...bridgeProjectRoomAppendTails.values(), ...settlementQueue.pending(),
          ...subagentInbox.pending(), ...humanCommandOwner.pending(), ...consultantResponseOwner.pending(), ...managerTurnOwner.pending()].length > 0,
        fence: clearChatroomAttentionDeadlines,
        stop: options.onStopRequested,
        requestTaskCheckoutMaintenance: () => {
          if (closing) throw new Error("TASK_CHECKOUT_MAINTENANCE_CLOSED");
          checkoutMaintenance.requestSweep({ immediate: true });
        },
        ...(options.nativeCredentialBroker === undefined ? {} : { brokerInstanceId: options.nativeCredentialBroker.instanceId, rebindBroker: options.nativeCredentialBroker.rebind }),
      });
      const diagnosticReader = new DiagnosticTraceReader({
        logDirectory: join(options.dataRoot, "logs"),
      });
      // ADR-069 §7: reads go through the authenticated projection, never a renderer-chosen
      // path. Composed here rather than in the writer so the reader can see BOTH writers'
      // segments — the desktop shell's records live beside the sidecar's and are half of
      // every cross-process journey.
      registerDiagnosticTraceRoutes(instance, {
        query: (query) => diagnosticReader.query(query),
        // ADR-069 §9: degradation is reported alongside every answer, so a reader can tell
        // "this record was never written" from "diagnostics are failing right now". The
        // project keeps running either way — a diagnostic problem never becomes a project
        // failure.
        health: () => {
          const dropped = droppedRecordCount(options.diagnostics);
          return { degraded: dropped > 0, droppedRecords: dropped };
        },
      });
      const supportBundles = new SupportBundleBuilder({
        query: (query) => diagnosticReader.query(query),
        now: () => new Date().toISOString(),
        identity: () => ({
          serviceVersion: SERVICE_VERSION,
          schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
          osVersionClass: process.platform,
        }),
        readiness: () => {
          const dropped = droppedRecordCount(options.diagnostics);
          return {
            sidecar: "ready",
            diagnostics: dropped > 0 ? "degraded" : "ready",
          };
        },
        counters: () => ({
          droppedRecords: droppedRecordCount(options.diagnostics),
        }),
      });
      registerSupportBundleRoutes(instance, {
        preview: (scope) => supportBundles.preview(scope),
        build: (input) => supportBundles.build(input),
      });
      registerDeliveryPreviewRoutes(instance, {
        supervisor: deliveryPreview,
        refreshVerified: projectId => deliveryPreview.refreshVerified(projectId),
        // The browser supplies only a decision id. Resolve the submitted Task and immutable revision here.
        review: (projectId, approvalId) => deliveryPreview.startReview(projectId, async () => {
          const readSource = async () => {
            const { events } = await readSnapshotEvents({ projectId, activityLimit: 1 });
            return phaseReviewSource(events, { tenantId: TENANT_ID, projectId, approvalId, now: now(), sources: projectJiraSources(events) });
          };
          const source = await readSource();
          if (!source) return undefined;
          const repo = await options.projectGit?.findingsRepository?.(projectId, source);
          if (!repo || repo.targetRef !== source.commitSha) return undefined;
          const bundle = await prepareReviewPreview({ repositoryRoot: repo.root, commitSha: source.commitSha,
            entryPoint: source.entryPoint, limits });
          // The person may have requested changes or the phase may have advanced during the copy.
          try {
            const current = await readSource();
            if (current?.candidateId === source.candidateId && current.entryPoint === source.entryPoint) return bundle;
          } catch (error) {
            await bundle.dispose();
            throw error;
          }
          await bundle.dispose();
          return undefined;
        }),
        // ADR-498: the project's running Preview page drawn once for pointing.
        ...(previewSnapshots === undefined ? {} : { snapshot: (projectId: string, request: { readonly width: number; readonly height: number; readonly path?: string }) =>
          previewSnapshots.snapshot(projectId, request) }),
        authorizer: {

          /** Allow delivery Preview access only for the local human and a registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId);
          },
        },
      });
      if (artifactReviews !== undefined) registerArtifactReviewRoutes(instance, {
        ...(verifiedGames && gameRenderer?.models && { gameBuilds: {
          list: (projectId: string) => verifiedGames.list(projectId), inspect: inspectGame,
        } }),
        reviews: {
          library: async projectId => {
            const sources = await readManagerTaskSources(projectId, true);
            return (await effectiveAssets(projectId, await artifactReviews.library(projectId, sources))).library;
          },
          save: artifactReviews.save.bind(artifactReviews),
          file: artifactReviews.file.bind(artifactReviews),
        },
        authorize: async (subject, projectId) => subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID &&
          hasProject(await loadRegistry(), projectId),
        changed: projectId => projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }),
      });
      registerProjectOutputRoutes(instance, {
        readLinkedFile: async (projectId, reference) => unbudgetedWorkExecutor?.readLinkedTaskFile?.({ projectId, reference }),
        readMedia: (projectId, relativePath, attemptId, output) =>
          projectOutputFiles.readMedia(projectId, relativePath, attemptId, output),
        readFile: (projectId, relativePath, attemptId, output) =>
          projectOutputFiles.read(projectId, relativePath, attemptId, output),
        authorizer: {

          /** Allow managed output reads only for the local human and a registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId);
          },
        },
      });
      registerTaskWorkingSetAuditRoutes(instance, {
        checkpoints: taskWorkingSets,
        authorizer: {

          /** Restrict working-set audit reads to the local human and a registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId);
          },
        },
      });
      registerUsageDashboardRoutes(instance, {
        dashboard: {
          /** Read this project's stored measurements for the requested range and aggregate them server-side. */
          async read(request) {
            const now = Date.now();
            const since = usageRangeSince(request.range, now);
            // ADR-347: one read also covers the same-length period before the range, for the comparison.
            const previous = usagePreviousRange(request.range, now);
            const measured = await usageTelemetry.read({
              tenantId: request.tenantId,
              projectId: request.projectId,
              ...(previous === undefined ? since === undefined ? {} : { since } : { since: previous.since }),
            });
            const records = since === undefined ? measured : measured.filter(({ measuredAt }) => measuredAt >= since);
            const registry = await loadRegistry();
            const dashboardProviderAccounts = await readProviderAccounts({
              request,
              records,
              registry,
              accountService: providerAccounts,
              ...(options.openRouterUsage === undefined ? {} : { openRouterUsage: options.openRouterUsage }),
              now: new Date(now).toISOString(),
            });
            const project = registry.projects.find(({ id }) => id === request.projectId);
            // ADR-352: the plan, Tasks and team behind the phase and profile views; without them the dashboard leaves those views out.
            const attribution = project === undefined ? undefined : await readSnapshotEvents({ projectId: request.projectId }).then(page => {
              const plan = latestProjectPlan(page.events, request.projectId);
              return {
                ...(plan === undefined ? {} : { plan }),
                tasks: usageAttributionTasks(projectJiraSources(page.events).filter(({ state }) => state.projectId === request.projectId)),
                team: { ...(project.team.manager === undefined ? {} : { managerId: project.team.manager.id }),
                  profiles: project.team.consultants.map(({ id, name }) => ({ id, name })) },
              };
            }).catch(() => undefined);
            return buildUsageDashboard({
              records,
              range: request.range,
              now,
              metadata: usageModelMetadata,
              ...(dashboardProviderAccounts === undefined ? {} : { providerAccounts: dashboardProviderAccounts }),
              ...(previous === undefined || since === undefined ? {} : { previousRecords: measured.filter(({ measuredAt }) => measuredAt < since) }),
              ...(project === undefined ? {} : { taskTitles: usageDashboardTaskTitles(request.projectId,
                (taskId) => interruptedWorkItems.read(taskId, humanJiraAuthority(project, `usage-dashboard:${taskId}`))) }),
              ...(attribution === undefined ? {} : { attribution }),
            });
          },
        },
        authorizer: {

          /** Restrict usage reads to the local human and a registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId);
          },
        },
      });
      registerAgentQuestionRoutes(instance, {
        /** ADR-323: the local human answers one of the Agent's questions in a registered project. */
        async answer(input) {
          const project = (await loadRegistry()).projects.find(({ id }) => id === input.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          return agentQuestionAnswers.answer(project, input);
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      const toolPermissions = options.nativeToolPermissions;
      const toolPermissionIsCurrent = async (binding: AgentTaskBinding, agentId: string, callId: string) => {
        const { projectId } = binding;
        if (closing || binding.tenantId !== TENANT_ID) return false;
        const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
        if (project === undefined || activatedProjects.get(projectId) !== project.revision ||
            await executionControl.paused(projectId, agentId)) return false;
        const profileId = subagentProfileId(agentId);
        if (profileId !== agentId && await executionControl.paused(projectId, profileId)) return false;
        const state = await interruptedWorkItems.read(binding.taskId, humanJiraAuthority(project, callId)).catch(() => undefined);
        const owner = state?.assignments.findLast(assignment => assignment.active)?.owner;
        return !closing && state?.lifecycle === "IN_PROGRESS" && owner?.kind === "agent" && owner.id === agentId &&
          (agentAttemptControls === undefined || agentAttemptControls.observeActiveAttempts(projectId).some(control =>
            control.state === "running" && control.agentAttemptId === binding.attemptId &&
            control.agentId === agentId && control.workItemId === binding.taskId)) &&
          (owner.agentAttemptId === undefined || owner.agentAttemptId === binding.attemptId);
      };
      if (agentAttemptControls !== undefined) {
        toolPermissions?.watch(projectId => new Set(agentAttemptControls.observeActiveAttempts(projectId)
          .filter(control => control.state === "running" && control.workItemId !== undefined)
          .map(control => control.agentAttemptId)), toolPermissionIsCurrent);
      }
      registerToolPermissionRoutes(instance, {
        async decisionInbox(tenantId, projectId) {
          const project = (await loadRegistry()).projects.find(p => p.id === projectId);
          if (!project) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const { page, plan, jira, jiraSources, questions, waits, activeSince } = await readWaitState(project, readRecoverySnapshotEvents);
          const attempts = agentAttemptControls?.observeActiveAttempts(projectId);
          const permissions = toolPermissions?.observed(tenantId, projectId, attempts === undefined ? undefined :
            new Set(attempts.filter(control => control.state === "running").map(control => control.agentAttemptId))) ?? [];
          const { recoveryNeedsYou } = await projectRecoveryView(project, jira, jiraSources, page.events,
            projectManagerAttention(page.events), attempts ?? [],
            [...subagentTurnSlots.progress(project.id)].flatMap(([id, slot]) => slot.kind === "admitted" ? [] : [id]));
          const assetApprovalCount = await pendingAssetReview(projectId, page, jira,
            !!plan && !questions.length && managerCommunicationProjection(projectId)?.state === "ready",
            () => projectWorkPlan(plan, jira, project.team.manager?.id), plan);
          return projectDecisionInbox({
            projectId, assetApprovalCount, paused: activatedProjects.get(projectId) !== project.revision, plan,
            yourTasks: plan ? projectPlanOpenYouTasks(plan, jira.items) : [], questions, tasks: jira.items,
            needsYou: recoveryNeedsYou, permissions, deadlines: humanWaitDeadlines(waits, limits.value("humanWaitMinutes"), activeSince),
            agentName: (id = project.team.manager?.id) => id ? teamAgentName(project.team, id) : undefined,
          });
        },
        managerTakeover,
        ...(toolPermissions ? { projectApproval } : {}),
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
        list: (tenantId, projectId) => {
          const attempts = agentAttemptControls?.observeActiveAttempts(projectId);
          return toolPermissions?.list(tenantId, projectId,
            attempts === undefined ? undefined : new Set(attempts.map(item => item.agentAttemptId)), toolPermissionIsCurrent)
            ?? Promise.resolve([]);
        },
        autoApprovals: (tenantId, projectId) => toolPermissions?.autoApprovals(tenantId, projectId) ?? [],
        stopAutoApproval: (tenantId, projectId, permissionId) =>
          toolPermissions?.stopAutoApproval(tenantId, projectId, permissionId) ?? "expired",
        decide: (tenantId, projectId, permissionId, decision) =>
          toolPermissions?.decide(tenantId, projectId, permissionId, decision, toolPermissionIsCurrent) ?? Promise.resolve("expired"),
      });
      registerTaskTakeoverRoutes(instance, {
        /** ADR-319: the local human answers the Agent's takeover request for a registered project's Task. */
        async decide(input) {
          const project = (await loadRegistry()).projects.find(({ id }) => id === input.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          return taskTakeoverDecisions.decide(project, input);
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      registerRequestUndoRoutes(instance, {
        /** ADR-343: the local human undoes a registered project's request; the Changes cards and chat refresh at once. */
        async undo(input) {
          try { return await requestUndos.undo(input.projectId, input.requestId); }
          finally { projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: input.projectId } }); }
        },
        /** ADR-497: the local human undoes one Task's results, or goes back to an earlier one of them. */
        previewTask: input => requestUndos.previewTask(input.projectId, input.workItemId, input.keepCandidateId),
        async undoTask(input) {
          try { return await requestUndos.undoTask(input.projectId, input.workItemId, input.keepCandidateId, input.previewKey); }
          finally { projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: input.projectId } }); }
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      registerProjectLibraryRoutes(instance, {
        library: new ProjectLibrary({ events, parseLibraryItems, tenantId: TENANT_ID, now, createId: () => randomUUID(),
          digest: value => createHash("sha256").update(value, "utf8").digest("hex") }),
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      registerProjectCheckRoutes(instance, {
        /** ADR-344: the local human's check list for a registered project, and one result's check output. */
        settings: (projectId) => projectChecks.settings(projectId),
        async update(projectId, command) {
          try {
            return await projectChecks.update(projectId, { actor: { kind: "human", id: command.subjectId }, correlationId: command.correlationId,
              idempotencyKey: command.idempotencyKey, expectedVersion: command.expectedVersion, settings: command.settings });
          } finally { projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } }); }
        },
        async run(projectId, candidateId) {
          const detail = await projectChecks.detail(projectId, candidateId);
          if (detail === undefined) return { candidateId, status: "none", checks: [] };
          return { candidateId, status: detail.phase === "running" ? "running" : detail.passed === true ? "passed" : "failed",
            startedAt: detail.startedAt, ...(detail.completedAt === undefined ? {} : { completedAt: detail.completedAt }),
            checks: detail.phase === "running" ? detail.checks.map(({ name }) => ({ name, status: "pending" as const }))
              : detail.results.map((result) => ({ ...result })) };
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      registerProjectAgentToolRoutes(instance, {
        /** ADR-346: the local human's blocked servers for a registered project, and one Task's calls to the agents' own servers. */
        view: (projectId) => agentTools.view(projectId),
        update: (projectId, command) => agentTools.update(projectId, { actor: { kind: "human", id: command.subjectId },
          correlationId: command.correlationId, idempotencyKey: command.idempotencyKey, expectedVersion: command.expectedVersion,
          blocked: command.blocked }),
        taskCalls: (projectId, workItemId) => agentTools.taskCalls(projectId, workItemId),
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      // ADR-327: the human's adjustable limits; a change reaches live consumers such as queued subagent turns at once.
      registerLimitSettingsRoutes(instance, {
        settings: limitSettings,
        changed: () => subagentTurnSlots.admitQueued(),
        authorize: subject => subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID,
      });
      // ADR-368: the local human's phone access; a project must be one the human registered.
      registerRemoteChatAccessRoutes(instance, {
        access: remoteChatAccess,
        async authorize(subject, projectId) {
          if (subject.tenantId !== TENANT_ID || subject.subjectId !== SUBJECT_ID) return false;
          return projectId === undefined || hasProject(await loadRegistry(), projectId);
        },
      });
      registerTaskTokenBudgetRoutes(instance, {
        budget: taskTokenBudget, projectBudget,
        taskExecution: (projectId, taskId) => readTaskExecution(diagnosticReader, projectId, taskId, options.diagnostics?.taskTiming),
        continueTask: continueTaskTokenBudget,
        /** ADR-256: the Task's measured turns, totals and budget position, authored here. */
        async taskUsage(scope) {
          const project = (await loadRegistry()).projects.find(item => item.id === scope.projectId);
          const [records, budget, state] = await Promise.all([usageTelemetry.readTask(scope), taskTokenBudget.status(scope),
            project === undefined ? undefined : interruptedWorkItems.read(scope.taskId, humanJiraAuthority(project, `task-usage:${scope.taskId}`)).catch(() => undefined)]);
          const current = state?.projectId === scope.projectId ? state : undefined;
          // ADR-257: the attempt ledger is rebuilt from Jira assignments, the activation journal and usage.
          const starts = new Map<number, import("../../domain/index.js").JsonObject>();
          for (const assignment of current?.assignments ?? []) {
            const observation = await managedTaskActivations.observation(TENANT_ID, scope.projectId, current!.id, assignment.generation).catch(() => undefined);
            if (observation !== undefined) starts.set(assignment.generation, observation);
          }
          return buildTaskUsage({ projectId: scope.projectId, taskId: scope.taskId, records, budget, now: new Date().toISOString(),
            ...(current === undefined ? {} : { assignments: current.assignments, starts,
              retries: { usedWithoutSubmission: taskRecoveryHistory(current, providerWaits.unchargedGenerations(current, starts)).retries, limit: limits.value("taskRetries") } }) });
        },
        /** ADR-256: the local human alone sets the limit and continues a Task. */
        async authorize(subject, projectId) {
          if (subject.tenantId !== TENANT_ID || subject.subjectId !== SUBJECT_ID) return false;
          return projectId === undefined || hasProject(await loadRegistry(), projectId);
        },
      });
      const readReliability = createReliabilityReader(events, TENANT_ID, projectJiraSources);
      registerReliabilityRoutes(instance, {
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
        async read(projectId, offset) {
          const snapshot = await readRecoverySnapshotEvents({ projectId, activityLimit: 1 });
          return readReliability(projectId, snapshot, now(), offset);
        },
      });
      // ADR-375: one Task's complete item, which the cockpit carries as a summary once the Task is closed or cancelled, or while
      // the project view is over its size.
      registerTaskDetailRoutes(instance, {
        async taskDetail({ projectId, workItemId }) {
          const page = await readSnapshotEvents({ projectId });
          const source = projectJiraSources(page.events).find(({ state }) => state.projectId === projectId && state.id === workItemId);
          const item = source === undefined ? undefined : projectJira([source], { asOfPosition: page.nextAfter ?? "0", asOf: now() }).items[0];
          if (!item || !source) return undefined;
          // A detail read must retain the same choice as Work and Chat. Closed
          // Tasks need no team lookup, and active attempts still own their turn.
          if (source.state.lifecycle === "IN_PROGRESS" && !taskTurnRunning(projectId, workItemId) &&
              !subagentTurnSlots.observe(projectId).queued.includes(workItemId)) {
            const project = (await loadRegistry()).projects.find(entry => entry.id === projectId);
            const limit = project && providerWaits.decision(project, source.state);
            if (limit) return projectTaskDetail({ ...item, recovery: "needsYou", ...limit }, workItemId).item;
          }
          return projectTaskDetail(item, workItemId).item;
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      // ADR-379, ADR-408: the project status /status opens, from the project view and the Agent's turn queue. It uses no model,
      // posts nothing and wakes no one.
      registerStatusAnswerRoutes(instance, {
        async intelligence(projectId) {
          // This read uses saved state only and honors the project's selected memory provider.
          const [registry, page, includeNotes, checks, budget] = await Promise.all([
            loadRegistry(), readSnapshotEvents({ projectId, activityLimit: 1 }),
            externalMemoryProvider(projectId).then(id => id === undefined, () => false), projectChecks.settings(projectId), planningBudget(projectId),
          ]);
          const project = registry.projects.find(item => item.id === projectId);
          if (!project) return undefined;
          const projectMemory = includeNotes ? selectProjectMemory(page.events, projectId, true, limits) : [];
          const requirementSets = projectRequirementSets(page.events);
          const projectDiagrams = latestProjectDiagrams(page.events, projectId);
          const jiraSources = projectJiraSources(page.events);
          const jira = projectJira(jiraSources, { asOfPosition: page.nextAfter ?? "0", asOf: now(), truncated: false });
          const { workActivationFailures } = projectManagerAttention(page.events);
          const projectCheckSettings = checks?.settings;
          return projectIntelligence({ jira, projectMemory, projectDiagrams, workActivationFailures, requirementSets,
            subagentTurns: { ...managerTurnProgress(projectId), planning: currentPlanning(project, page.events, jira, budget, jiraSources) },
            ...(projectCheckSettings ? { projectChecks: { names: projectCheckSettings.commands.map(check => check.name),
              holdMerge: projectCheckSettings.holdMerge } } : {}) }, projectId, now(), project.team.consultants.length > 0);
        },
        async statusAnswer({ projectId, question }) {
          const project = (await loadRegistry()).projects.find(({ id }) => id === projectId);
          if (project === undefined) return undefined;
          const { projection } = await projectSnapshot(projectId, []);
          const failures = await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId }).catch(() => []);
          const superseded = new Set(supersededManagerTurnFailures(failures));
          const stopped = failures.filter(failure => !superseded.has(failure) &&
            (!requiresProviderSignIn(failure.reasonCode) || isManagerSignInHold(failure)));
          const continueAt = stopped.every(failure => failure.continueAt !== undefined)
            ? stopped.map(failure => failure.continueAt!).sort()[0] : undefined;
          // ADR-393: both of the Agent's sessions, and the human's requests waiting for coordination apart from routine wake-ups.
          return parseStatusAnswer(renderQuickStatus({ projectId, asOf: now(), ...(question === undefined ? {} : { question }),
            running: !closing && activatedProjects.get(projectId) === project.revision, projection,
            turns: managerTurnOwner.activities(projectId), concurrentSessions: managerTurns?.supportsConcurrentSessions === true,
            queued: managerTurnOwner.queued(projectId),
            ...(stopped.length === 0 ? {} : { stoppedTurn: continueAt === undefined ? {} : { continueAt } }) }), projectId);
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      // ADR-354: the local human reads a research run's journal and pauses, resumes, finishes or stops it.
      registerResearchRunRoutes(instance, {
        journal: async ({ projectId, workItemId, after }) => {
          const project = (await loadRegistry()).projects.find(item => item.id === projectId);
          if (project === undefined) throw Object.assign(new Error("RESEARCH_RUN_NOT_FOUND"), { statusCode: 404 });
          return researchRuns.journal(project, workItemId, after);
        },
        control: async ({ projectId, ...input }) => {
          const project = (await loadRegistry()).projects.find(item => item.id === projectId);
          if (project === undefined) throw Object.assign(new Error("RESEARCH_RUN_NOT_FOUND"), { statusCode: 404 });
          if (closing || activatedProjects.get(project.id) !== project.revision) {
            throw Object.assign(new Error("MANAGED_LIFECYCLE_PROJECT_INACTIVE"), { statusCode: 409, orchestraReasonCode: "MANAGED_LIFECYCLE_PROJECT_INACTIVE" });
          }
          return researchRuns.control(project, input);
        },
        async authorize(subject, projectId) {
          return subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), projectId);
        },
      });
      registerHandshakeRoutes(instance, {
        identity: () => ({
          instanceId,
          startGeneration: 1,
          serviceVersion: SERVICE_VERSION,
          contractVersion: CONTRACT_VERSION,
          supportedContractRange: {
            min: CONTRACT_VERSION,
            max: CONTRACT_VERSION,
          },
          schema: { baseline: "schemas-v1.0.0", version: "1.0.0" },
          capabilities: {
            gracefulServiceStop: options.onStopRequested !== undefined,
            nativeCredentialBrokerRebind: options.nativeCredentialBroker !== undefined && options.onStopRequested !== undefined,
            cockpitProjection: true,
            committedSse: true,
          },
        }),
      });
      if (options.codingAgentReadiness !== undefined) {
        const sourceReadiness = options.codingAgentReadiness;
        registerCodingAgentReadinessRoutes(
          instance,
          {
            snapshot: () => sourceReadiness.snapshot(),
            recheckInstalled: async () => { await sourceReadiness.recheckInstalled?.(); },
            starting: (kind) => sourceReadiness.starting?.(kind) ?? false,
            discovering: () => managerDiscoveryPending ||
              (sourceReadiness.discovering?.() ?? sourceReadiness.starting?.("codex-cli") ?? false),

            /** Refresh readiness observations and recover pending Manager attention only for runtimes that became ready. */
            async refresh() {
              const observations = await sourceReadiness.refresh();
              const becameReady =
                managerReadinessTransitions?.observe(observations) ?? [];
              if (becameReady.length > 0) {
                await recoverManagerAttentionForReadyRuntimes(becameReady);
                await recoverConsultantTasksForReadyRuntimes?.(becameReady);
              }
              return observations;
            },
          },
        );
      }
      if (options.ownMcpServers !== undefined) registerOwnMcpServerRoutes(instance, options.ownMcpServers);
      registerMcpConnectionRoutes(instance, { service: mcpSettings,
        ...(options.mcpOAuth ? { oauth: options.mcpOAuth } : {}),
        fingerprint: value => createHash("sha256").update(value).digest("hex"),
        authorize: subject => subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID && subject.method === "localSession" });
      registerProviderAccountRoutes(instance, {
        service: providerAccounts,
        ...(options.providerChecks ? { capabilities: new ProviderCapabilityCenter(options.providerChecks, randomUUID, Date.now) } : {}),
        fingerprint: (preimage) =>
          createHash("sha256").update(preimage, "utf8").digest("hex"),
        authorizer: {

          /** Require the local-session human credential for provider-account administration. */
          authorize(subject) {
            return subject.tenantId === TENANT_ID &&
              subject.subjectId === SUBJECT_ID &&
              subject.method === "localSession";
          },
        },
      });
      if (options.remoteWorkers !== undefined) {
        registerRemoteWorkerRoutes(instance, options.remoteWorkers, {

          /** Require the local-session human credential for remote-worker administration. */
          authorize(subject) {
            return subject.tenantId === TENANT_ID &&
              subject.subjectId === SUBJECT_ID &&
              subject.method === "localSession";
          },
        });
      }
      registerCockpitRoutes(instance, {
        projections: cockpitProjections,
        commands: cockpitCommands,
        history: cockpitHistory,
      });
      registerAgentExecutionControlRoutes(instance, {
        async authorize(input) {
          if (input.tenantId !== TENANT_ID || input.subjectId !== SUBJECT_ID) return false;
          const project = (await loadRegistry()).projects.find(value => value.id === input.projectId);
          if (project === undefined) return false;
          return resolveTeamAgent(project.team, input.agentId) !== undefined;
        },
        read: readExecutionControl,
        async change(input) {
          const before = await readExecutionControl(input.projectId, input.agentId);
          if (input.command.action === "resume" && before.heldByProfile) throw Object.assign(new Error("AGENT_EXECUTION_PROFILE_PAUSED"), { statusCode: 409 });
          if (input.command.action === "resume" && before.state === "pausing") {
            throw Object.assign(new Error("AGENT_EXECUTION_STILL_STOPPING"), { statusCode: 409 });
          }
          const project = (await loadRegistry()).projects.find(value => value.id === input.projectId);
          const resumeFailures = input.command.action === "resume" && project?.team.manager?.id === input.agentId
            ? (await managerAttention.pendingManagerTurnFailures({ tenantId: TENANT_ID, projectId: input.projectId })).map(value => value.attentionSourceId) : [];
          const resumeAttempts: { taskId: string; attemptId: string }[] = [];
          if (input.command.action === "resume") {
            for (const state of await readLatestRecoveryWorkItemStates({ events, projectId: input.projectId })) {
              const owner = state.assignments.findLast(value => value.active)?.owner;
              if (state.lifecycle !== "IN_PROGRESS" || owner?.kind !== "agent" ||
                owner.id !== input.agentId && subagentProfileId(owner.id) !== input.agentId) continue;
              const recovery = await workExecutor?.taskRecoveryObservation?.({ projectId: input.projectId, workItemId: state.id,
                assignmentGeneration: state.assignmentGeneration, targetAgentId: owner.id });
              if (recovery?.attemptId !== undefined) resumeAttempts.push({ taskId: state.id, attemptId: recovery.attemptId });
            }
          }
          const intent = await executionControl.update(input.projectId, input.agentId, {
            paused: input.command.action === "pause", expectedVersion: input.command.expectedVersion,
            resumeAttempts, resumeFailures, idempotencyKey: input.command.idempotencyKey, actor: { kind: "human", id: input.subjectId }, correlationId: input.correlationId,
          });
          if (intent.changed && intent.version === input.command.expectedVersion + 1 && intent.paused === (input.command.action === "pause")) {
            const operation = applyExecutionControl(input.projectId, input.agentId, intent.paused);
            void operation.catch(error => recordDiagnostic(options.diagnostics, { severity: "warning", code: "AGENT_EXECUTION_CONTROL_DELIVERY_FAILED",
              subsystem: "runtime", stage: "executionControl", projectId: input.projectId, reasonCode: safeReasonCode(error), retryable: true }));
          }
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: input.projectId } });
          return readExecutionControl(input.projectId, input.agentId);
        },
      });
      if (agentAttemptControls !== undefined) {
        registerAgentAttemptControlRoutes(instance, {
          controls: agentAttemptControls,
          authorizer: {

            /** Restrict attempt controls to the local human and a registered project. */
            async authorize(request) {
              const current = await loadRegistry();
              return request.tenantId === TENANT_ID &&
                request.subjectId === SUBJECT_ID &&
                hasProject(current, request.projectId);
            },
          },
        });
      }
      registerAgentInputControlRoutes(instance, { cancel: input => humanAgentInputs.cancel(input), authorizer: {
        async authorize(request) { return request.tenantId === TENANT_ID && request.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), request.projectId); },
      } });
      registerRequirementReviewRoutes(instance, {

        /** Accept the exact reviewed requirement version and hashes, reconciling a repeated decision without duplicating acceptance. */
        async accept(command) {
          if (
            command.tenantId !== TENANT_ID ||
            command.subjectId !== SUBJECT_ID
          ) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const current = await loadRegistry();
          const project = current.projects.find(({ id }) => id === command.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const page = await readSnapshotEvents({
            projectId: project.id,
            activityLimit: 1,
          });
          const state = projectRequirementSets(page.events).find(({ id }) => id === command.requirementSetId);
          if (state === undefined) {
            throw Object.assign(new Error("Requirement Set state changed"), { statusCode: 409 });
          }
          const priorAcceptance = state.acceptances.find(
            ({ version, reasonRef }) =>
              version.versionId === command.versionId &&
              reasonRef === `decision:${command.idempotencyKey}`,
          );
          if (priorAcceptance !== undefined) {
            const reconciliation = await reconcileHumanRequirementDecision(
              project,
              state,
              command.idempotencyKey,
              true,
            );
            if (reconciliation === undefined) {
              throw Object.assign(
                new Error("Requirement Set acceptance decision changed"),
                { statusCode: 409 },
              );
            }
            return;
          }
          if (state.version !== command.expectedVersion) {
            throw Object.assign(new Error("Requirement Set state changed"), { statusCode: 409 });
          }
          const review = await requirementReviewFor(
            project,
            state,
            page.events,
          );
          if (review === undefined || review.version.id !== command.versionId) {
            throw Object.assign(new Error("Requirement Set proposal changed"), { statusCode: 409 });
          }
          if (
            review.semanticDiffHash !== command.semanticDiffHash ||
            review.impactHash !== command.impactHash ||
            review.actionHash !== command.actionHash
          ) {
            throw Object.assign(new Error("Requirement Set review changed"), { statusCode: 409 });
          }
          if (review.version.authoredBy.kind === "user") {
            const acceptanceCommand = { requirementSetId: state.id, versionId: review.version.id, expectedVersion: state.version,
              ...(state.acceptedHead === undefined ? {} : { parentAcceptedVersionId: state.acceptedHead.versionId }),
              impact: review.impactDraft, policyVersion: review.version.policyVersion, approvalVersion: "human-requirement-review-v1",
              reasonRef: `decision:${command.idempotencyKey}`, expectedSemanticDiffHash: command.semanticDiffHash,
              expectedImpactHash: command.impactHash, expectedActionHash: command.actionHash, idempotencyKey: `human-requirement-accept:${command.idempotencyKey}` };
            const accepted = await requirementSetService.accept({ ...acceptanceCommand, idempotencyFingerprint: approvalFingerprint(acceptanceCommand as unknown as JsonObject) },
              humanRequirementAuthority(project.id, command.idempotencyKey));
            if (accepted.append.status !== "appended" && accepted.append.status !== "deduplicated") throw Object.assign(new Error("REQUIREMENT_SET_VERSION_CONFLICT"), { statusCode: 409 });
            await reconcileHumanRequirementDecision(project, accepted.requestedState, command.idempotencyKey, false);
            return;
          }
          const approval = await ensureRequirementApproval(
            project,
            state,
            page.events,
          );
          if (
            approval === undefined ||
            approval.parkedAction["actionHash"] !== command.actionHash
          ) throw Object.assign(new Error("Requirement Set approval changed"), { statusCode: 409 });
          if (approval.status === "DECIDED") {
            if (approval.outcome !== "APPROVE_ONCE") {
              throw Object.assign(new Error("Requirement Set approval was already decided"), { statusCode: 409 });
            }
            await reconcileRequirementApprovalDecision(project, approval, true);
            return;
          }
          const decision = {
            aggregateId: approval.aggregateId,
            expectedVersion: approval.version,
            decision: "approve" as const,
            actionHash: approval.actionHash,
            idempotencyKey: command.idempotencyKey,
          };
          const decided = await approvalService.decide({
            ...decision,
            idempotencyFingerprint: approvalFingerprint(decision),
          }, approvalAuthority(
            project.id,
            { kind: "human", id: SUBJECT_ID },
            command.idempotencyKey,
          ));
          await reconcileRequirementApprovalDecision(project, decided.state, true);
        },

        /** Fence the proposed requirement version; withdraw human-authored proposals or record the matching approval decision. */
        async requestChanges(command) {
          if (command.tenantId !== TENANT_ID || command.subjectId !== SUBJECT_ID) {
            throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          }
          const current = await loadRegistry();
          const project = current.projects.find(({ id }) => id === command.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const page = await readSnapshotEvents({
            projectId: project.id,
            activityLimit: 1,
          });
          const state = projectRequirementSets(page.events)
            .find(({ id }) => id === command.requirementSetId);
          if (state === undefined) {
            throw Object.assign(new Error("Requirement Set proposal changed"), { statusCode: 409 });
          }
          const standing = state.standings.find(({ versionId }) => versionId === command.versionId);
          if (
            state.projectId !== project.id ||
            state.version !== command.expectedVersion ||
            standing?.lifecycle !== "proposed"
          ) throw Object.assign(new Error("Requirement Set proposal changed"), { statusCode: 409 });
          if (state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind === "user") {
            const messageId = await postHumanRequirementDecision(project, command.idempotencyKey,
              `Changes requested for Requirement Set version ${command.versionId}: ${command.reason}`, true);
            const withdrawal = { requirementSetId: state.id, versionId: command.versionId, expectedVersion: state.version,
              reasonRef: messageId, idempotencyKey: `human-requirement-withdraw:${command.idempotencyKey}` };
            const result = await requirementSetService.withdraw({ ...withdrawal, idempotencyFingerprint: approvalFingerprint(withdrawal) }, humanRequirementAuthority(project.id, command.idempotencyKey));
            if (result.append.status !== "appended" && result.append.status !== "deduplicated") throw Object.assign(new Error("REQUIREMENT_SET_VERSION_CONFLICT"), { statusCode: 409 });
            return;
          }
          const approval = await ensureRequirementApproval(project, state, page.events);
          if (approval === undefined) {
            throw Object.assign(new Error("Requirement Set approval changed"), { statusCode: 409 });
          }
          if (approval.status === "DECIDED") {
            if (approval.outcome !== "REQUEST_CHANGES") {
              throw Object.assign(new Error("Requirement Set approval was already decided"), { statusCode: 409 });
            }
            await reconcileRequirementApprovalDecision(project, approval, true);
            return;
          }
          const message = `Changes requested for Requirement Set version ${command.versionId}: ${command.reason}`;
          const messageId = await postHumanRequirementDecision(
            project,
            command.idempotencyKey,
            message,
            state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind === "user",
          );
          const decision = {
            aggregateId: approval.aggregateId,
            expectedVersion: approval.version,
            decision: "request_changes" as const,
            actionHash: approval.actionHash,
            changesRef: { type: "channel_message", id: messageId },
            idempotencyKey: command.idempotencyKey,
          };
          const decided = await approvalService.decide({
            ...decision,
            idempotencyFingerprint: approvalFingerprint(decision),
          }, approvalAuthority(
            project.id,
            { kind: "human", id: SUBJECT_ID },
            command.idempotencyKey,
          ));
          await reconcileRequirementApprovalDecision(project, decided.state, true);
        },
      });
      registerPlanReviewRoutes(instance, {

        /** Accept the version-fenced Plan and publish the human decision; wake the Manager for agent-authored proposals. */
        async accept(command) {
          if (command.tenantId !== TENANT_ID || command.subjectId !== SUBJECT_ID) {
            throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          }
          const current = await loadRegistry();
          const project = current.projects.find(({ id }) => id === command.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const state = await planVersionService.load(TENANT_ID, command.planId);
          if (state.projectId !== project.id) {
            throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          }
          const priorAcceptance = state.acceptedHead;
          if (
            priorAcceptance?.versionId === command.versionId &&
            priorAcceptance.reasonRef === `decision:${command.idempotencyKey}`
          ) {
            const acceptedVersion = state.versions.find(({ id }) => id === command.versionId);
            if (acceptedVersion === undefined) {
              throw Object.assign(new Error("Plan Version missing"), { statusCode: 409 });
            }
            const message = `Plan Version ${acceptedVersion.ordinal} accepted.`;
            await postHumanPlanDecision(project, command.idempotencyKey, message, state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind === "user");
            return;
          }
          if (state.version !== command.expectedVersion) {
            throw Object.assign(new Error("Plan state changed"), { statusCode: 409 });
          }
          const review = await planReviewFor(project, state);
          if (review === undefined || review.version.id !== command.versionId) {
            throw Object.assign(new Error("Plan proposal changed"), { statusCode: 409 });
          }
          await planVersionService.accept({
            planId: state.id,
            versionId: review.version.id,
            expectedContentHash: command.contentHash,
            expectedActionHash: command.actionHash,
            approvalVersion: "human-plan-review-v1",
            reasonRef: `decision:${command.idempotencyKey}`,
            idempotencyKey: `plan-accept:${command.idempotencyKey}`,
            idempotencyFingerprint: createHash("sha256")
              .update(canonicalize(command as unknown as CanonicalValue), "utf8")
              .digest("hex"),
            expectedVersion: state.version,
          }, humanPlanAuthority(project.id, command.idempotencyKey));
          const message = `Plan Version ${review.version.ordinal} accepted.`;
          const messageId = await postHumanPlanDecision(project, command.idempotencyKey, message, state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind === "user");
          if (state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind !== "user" &&
              (await recordHumanDecision(project.id, messageId)).state.status === "pending") wakeForHumanDecision(project.id, messageId, message);
        },

        /** Record feedback on the current unaccepted Plan proposal and notify its Manager when agent-authored. */
        async requestChanges(command) {
          if (command.tenantId !== TENANT_ID || command.subjectId !== SUBJECT_ID) {
            throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          }
          const current = await loadRegistry();
          const project = current.projects.find(({ id }) => id === command.projectId);
          if (project === undefined) throw Object.assign(new Error("resource not found"), { statusCode: 404 });
          const state = await planVersionService.load(TENANT_ID, command.planId);
          const latest = state.versions.at(-1);
          if (
            state.projectId !== project.id ||
            state.version !== command.expectedVersion ||
            latest?.id !== command.versionId ||
            state.acceptedHead?.versionId === command.versionId
          ) throw Object.assign(new Error("Plan proposal changed"), { statusCode: 409 });
          const message = `Changes requested for Plan Version ${command.versionId}: ${command.reason}`;
          const messageId = await postHumanPlanDecision(project, command.idempotencyKey, message, state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind === "user");
          if (state.versions.find(({ id }) => id === command.versionId)?.authoredBy.kind !== "user" &&
              (await recordHumanDecision(project.id, messageId)).state.status === "pending") wakeForHumanDecision(project.id, messageId, message);
        },
      });
      // ADR-315: the human reads a diagram to draw it, and removes one after confirming.
      registerProjectDiagramRoutes(instance, {
        async read(query) {
          const project = await humanPlanProject(query);
          const state = await projectDiagrams.read(TENANT_ID, project.id, query.name, query.revision);
          // The app offers the diagram's saved revisions beside it, to open an earlier one.
          return hasProjectDiagramDocument(state)
            ? { ...projectDiagramView(state), history: await projectDiagrams.history(TENANT_ID, project.id, query.name) } : undefined;
        },
        async remove(command) {
          const project = await humanPlanProject(command);
          const result = await projectDiagrams.remove({ name: command.name, expectedRevision: command.expectedRevision, idempotencyKey: command.idempotencyKey },
            { tenantId: TENANT_ID, projectId: project.id, actor: { kind: "human", id: SUBJECT_ID }, correlationId: `diagram:${command.idempotencyKey}`,
              classification: ["internal"] });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return { revision: result.state.version };
        },
      });
      // ADR-360: Design mode reads a design to draw it, saves the human's edit as its next revision, and removes one after
      // confirming. A human save never wakes the Agent; the overview and design_read show that the human saved last.
      registerProjectDesignRoutes(instance, {
        async read(query) {
          const project = await humanPlanProject(query);
          const state = await projectDesigns.read(TENANT_ID, project.id, query.name, query.revision);
          return hasProjectDesignDocument(state)
            ? { ...projectDesignView(state), history: await projectDesigns.history(TENANT_ID, project.id, query.name) } : undefined;
        },
        async save(command) {
          const project = await humanPlanProject(command);
          const result = await projectDesigns.save({ name: command.name, expectedRevision: command.expectedRevision,
            document: parseProjectDesignDocument(command.design), idempotencyKey: command.idempotencyKey },
            { tenantId: TENANT_ID, projectId: project.id, actor: { kind: "human", id: SUBJECT_ID }, correlationId: `design:${command.idempotencyKey}`,
              classification: ["internal"] });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          if (!hasProjectDesignDocument(result.state)) throw Object.assign(new Error("DESIGN_IDEMPOTENCY_CONFLICT"), { statusCode: 409,
            orchestraReasonCode: "DESIGN_IDEMPOTENCY_CONFLICT" });
          return projectDesignView(result.state);
        },
        async remove(command) {
          const project = await humanPlanProject(command);
          const result = await projectDesigns.remove({ name: command.name, expectedRevision: command.expectedRevision, idempotencyKey: command.idempotencyKey },
            { tenantId: TENANT_ID, projectId: project.id, actor: { kind: "human", id: SUBJECT_ID }, correlationId: `design:${command.idempotencyKey}`,
              classification: ["internal"] });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return { revision: result.state.version };
        },
        // ADR-484: the theme catalog for the design the human has open, and the theme they pick as its next revision.
        async themes(query) {
          const project = await humanPlanProject(query);
          const state = await projectDesigns.read(TENANT_ID, project.id, query.name);
          return hasProjectDesignDocument(state) ? projectDesignThemesView(state, query.filter) : undefined;
        },
        async applyTheme(command) {
          const project = await humanPlanProject(command);
          const result = await projectDesigns.writeTheme({ name: command.name, expectedRevision: command.expectedRevision, theme: command.theme,
            idempotencyKey: command.idempotencyKey },
            { tenantId: TENANT_ID, projectId: project.id, actor: { kind: "human", id: SUBJECT_ID }, correlationId: `design:${command.idempotencyKey}`,
              classification: ["internal"] });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          if (!hasProjectDesignDocument(result.state)) throw Object.assign(new Error("DESIGN_IDEMPOTENCY_CONFLICT"), { statusCode: 409,
            orchestraReasonCode: "DESIGN_IDEMPOTENCY_CONFLICT" });
          return projectDesignView(result.state);
        },
        // ADR-485: the templates New design lists, and a new design the human starts from one, on the template's theme.
        async templates(query) {
          await humanPlanProject(query);
          return projectDesignTemplatesView();
        },
        async createFromTemplate(command) {
          const project = await humanPlanProject(command);
          const result = await projectDesigns.save({ name: command.name, expectedRevision: 0,
            document: projectDesignTemplateDocument(command.template, command.title === undefined ? {} : { title: command.title }),
            idempotencyKey: command.idempotencyKey },
            { tenantId: TENANT_ID, projectId: project.id, actor: { kind: "human", id: SUBJECT_ID }, correlationId: `design:${command.idempotencyKey}`,
              classification: ["internal"] });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          if (!hasProjectDesignDocument(result.state)) throw Object.assign(new Error("DESIGN_IDEMPOTENCY_CONFLICT"), { statusCode: 409,
            orchestraReasonCode: "DESIGN_IDEMPOTENCY_CONFLICT" });
          return projectDesignView(result.state);
        },
        // ADR-366: a screen as the packaged Chromium drew it, at the revision the human's preview read.
        ...(designImages === undefined ? {} : {
          async image(query) {
            const project = await humanPlanProject(query);
            const shown = await designImages.image({ tenantId: TENANT_ID, projectId: project.id },
              { name: query.name, screen: query.screen, ...(query.revision === undefined ? {} : { revision: query.revision }) });
            return { revision: shown.revision, bytes: shown.bytes };
          },
          // ADR-404: a live link for Design mode's isolated view of an HTML design, for the screen and revision on show.
          async view(query) {
            const project = await humanPlanProject(query);
            const target = await designImages.target({ tenantId: TENANT_ID, projectId: project.id },
              { name: query.name, ...(query.screen === undefined ? {} : { screen: query.screen }), ...(query.revision === undefined ? {} : { revision: query.revision }) });
            return { url: target.url, expiresAtMs: target.expiresAtMs, revision: target.revision, ...(target.screen === undefined ? {} : { screen: target.screen }),
              width: target.width };
          },
          // ADR-498: an HTML screen's elements on its picture, so the human can point at one.
          async elements(query) {
            const project = await humanPlanProject(query);
            return designImages.elements({ tenantId: TENANT_ID, projectId: project.id },
              { name: query.name, screen: query.screen, ...(query.revision === undefined ? {} : { revision: query.revision }) });
          },
          // ADR-485: a template's screen as its picture in New design.
          async templateImage(query) {
            const project = await humanPlanProject(query);
            const shown = await designImages.templateImage({ tenantId: TENANT_ID, projectId: project.id },
              { template: query.template, ...(query.screen === undefined ? {} : { screen: query.screen }) });
            return { bytes: shown.bytes };
          },
        }),
      });
      // ADR-316 step 2, ADR-407: the Artifacts menu's lists read the catalog as the human, who sees every Input.
      const humanArtifactScope = (projectId: string) => ({ tenantId: TENANT_ID, projectId, inputs: "all" as const,
        authority: { tenantId: TENANT_ID, projectId, actorId: SUBJECT_ID, actorKind: "human" as const, correlationId: "project-artifacts", classification: ["local"] } });
      registerProjectArtifactRoutes(instance, {
        async list(query) {
          const project = await humanPlanProject(query);
          return projectArtifactCatalog.list(humanArtifactScope(project.id), {
            ...(query.type === undefined ? {} : { type: query.type as ProjectArtifactType }),
            ...(query.text === undefined ? {} : { text: query.text }),
            ...(query.media === undefined ? {} : { media: query.media as ProjectArtifactMedia }),
            ...(query.after === undefined ? {} : { after: query.after }) });
        },
        async read(query) {
          const project = await humanPlanProject(query);
          return projectArtifactCatalog.read(humanArtifactScope(project.id), query.id, query.path === undefined ? {} : { path: query.path });
        },
        async media(query) {
          const project = await humanPlanProject(query);
          return projectArtifactCatalog.media(humanArtifactScope(project.id), query.id, query.path === undefined ? {} : { path: query.path });
        },
      });
      registerProjectPlanRoutes(instance, {

        /** Approve the submitted phase or ask for another round; the Agent hears the decision once. */
        async decideStage(command) {
          const project = await humanPlanProject(command);
          const state = await planApprovalConflicts(() => projectPlanDecisions.decideStage(project, { expectedVersion: command.expectedVersion,
            stageId: command.stageId, approvalId: command.approvalId, decision: command.decision, idempotencyKey: command.idempotencyKey,
            ...(command.feedback === undefined ? {} : { feedback: command.feedback }) }));
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return { version: state.version };
        },

        /** Accept or decline the Agent's proposed change to the accepted plan. */
        async decideProposal(command) {
          const project = await humanPlanProject(command);
          const state = await projectPlanDecisions.decideProposal(project, { expectedVersion: command.expectedVersion, proposalId: command.proposalId,
            decision: command.decision, idempotencyKey: command.idempotencyKey, ...(command.reason === undefined ? {} : { reason: command.reason }) });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return { version: state.version };
        },

        /** The human's typed outline as one edit; the Agent hears what changed once. */
        async editOutline(command) {
          const project = await humanPlanProject(command);
          const result = await projectPlanDecisions.editOutline(project, { expectedVersion: command.expectedVersion, text: command.text,
            idempotencyKey: command.idempotencyKey });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return result;
        },

        /** The human's own plan edit, such as answering a You task or moving a task; the Agent hears it once. */
        async edit(command) {
          const project = await humanPlanProject(command);
          const state = await projectPlanDecisions.edit(project, { expectedVersion: command.expectedVersion, ops: command.ops,
            idempotencyKey: command.idempotencyKey });
          projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: project.id } });
          return { version: state.version };
        },
      });
      if (projectWorkspaces !== undefined && options.projectGit !== undefined) {
        registerProjectWorkspaceRoutes(instance, {
          workspaces: projectWorkspaces, selections: projectWorkspaceSelections, git: options.projectGit,

          /** Resolve a Manager Git grant first, otherwise validate the exact Task attempt against current project activation. */
          async upstreamAuthority(subjectId) {
            const authority = await managerContextBridge.gitUpstreamAuthority(subjectId);
            if (authority !== undefined) return { ...authority, agentAttemptId: authority.attemptId };
            return createTaskGitUpstreamAuthority(subjectId, {
              bridge: agentBridge, tasks: consultantTasks,

              /** Supply current registry and project revisions for Task Git authority validation. */
              async project(projectId) {
                const registry = await projectRegistry.load(registryAuthority());
                const project = registry?.projects.find(({ id }) => id === projectId);
                return registry === undefined || project === undefined ? undefined : {
                  tenantId: registry.tenantId, registryId: registry.id, registryVersion: registry.version, projectRevision: project.revision,
                };
              },
              isProjectActive: (projectId, revision) => activatedProjects.get(projectId) === revision,
            });
          },

          /** Grant workspace administration to the local human, checking project membership when a project is supplied. */
          async authorize(request) {
            if (request.tenantId !== TENANT_ID || request.subjectId !== SUBJECT_ID) return undefined;
            if (request.projectId !== undefined) {
              const current = await projectRegistry.load(registryAuthority());
              if (!current?.projects.some(({ id }) => id === request.projectId)) return undefined;
            }
            return registryAuthority();
          },
        });
      }

      /** Bind GitHub access to the current Manager read context or exact Task contract, rechecking authority before effects. */
      const githubAgentAuthority = async (subjectId: string): Promise<import("../../application/index.js").ProjectGitHubAgentAuthority> => {
        try {
          const manager = await managerContextBridge.authority(subjectId);
          if (manager !== undefined) {
            const original = manager.corpus;
            return { tenantId: TENANT_ID, projectId: original.projectId, actorId: original.logicalAgentId,
              correlationId: original.correlationId, workItemId: original.workItemId, attemptId: original.attemptId,
              fence: 0, readOnly: true, githubOperations: [],

              /** Recheck the Manager attempt and project before using its read-only GitHub authority. */
              async validate() {
                const current = await managerContextBridge.authority(subjectId);
                if (current?.corpus.attemptId !== original.attemptId || current.corpus.projectId !== original.projectId) {
                  throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED");
                }
              },
            };
          }
          const packet = agentBridge.executionTask(subjectId);
          const task = await consultantTasks.validate(packet);

          const githubOperations = (packet.task.executionContractAuthor === "projectManager" || packet.task.executionContractAuthor === "human")
            ? task.executionContract?.githubOperations ?? [] : [];

          /** Recheck Task attempt, owner generation, GitHub operation grant and registry membership before each GitHub effect. */
          const validate = async () => {
            const currentPacket = agentBridge.executionTask(subjectId);
            const current = await consultantTasks.validate(currentPacket);
            const registry = await projectRegistry.load(registryAuthority());
            if (currentPacket.attemptId !== packet.attemptId || current.id !== task.id ||
                current.assignmentGeneration !== task.assignmentGeneration || currentPacket.agentId !== packet.agentId ||
                JSON.stringify(current.executionContract?.githubOperations ?? []) !== JSON.stringify(task.executionContract?.githubOperations ?? []) ||
                !registry?.projects.some(({ id }) => id === task.projectId)) throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED");
          };
          await validate();
          return { tenantId: task.tenantId, projectId: task.projectId, actorId: packet.agentId,
            correlationId: `github:${packet.attemptId}`, workItemId: task.id, attemptId: packet.attemptId,
            fence: task.assignmentGeneration,
            readOnly: githubOperations.length === 0, githubOperations, validate,
          };
        } catch { throw new ProjectGitHubError("GITHUB_AUTHORITY_CHANGED"); }
      };
      registerProjectGitHubRoutes(instance, {
        service: projectGitHub,
        publicationTools: projectGitHubPublication !== undefined && options.projectGitHubPublication !== undefined && options.projectGitHub !== undefined,
        digest: (value) => createHash("sha256").update(value).digest("hex"),

        /** Create human GitHub authority only for a currently registered local project. */
        async human(subject) {
          if (subject.tenantId !== TENANT_ID || subject.subjectId !== SUBJECT_ID) return undefined;
          const registry = await projectRegistry.load(registryAuthority());
          if (!registry?.projects.some(({ id }) => id === subject.projectId)) return undefined;
          return { tenantId: TENANT_ID, projectId: subject.projectId, actorId: SUBJECT_ID, correlationId: `github:${randomUUID()}` };
        },
        agent: githubAgentAuthority,
      });
      if (projectGitHubPublication !== undefined) {
        registerProjectGitHubPublicationRoutes(instance, { service: projectGitHubPublication, agent: githubAgentAuthority });
      }
      registerProjectRegistryRoutes(instance, {
        ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
        registry: projectRegistry,
        fingerprint: (preimage) =>
          createHash("sha256").update(preimage).digest("hex"),
        reconcile: async (current, teamChangedProjectId) => {
          const changedRequestedProjects = current.projects.filter(
            ({ id, revision }) =>
              requestedProjectActivations.has(id) &&
              requestedProjectActivations.get(id) !== revision,
          );
          await reconcileRegistry(current);
          for (const project of changedRequestedProjects) {
            // Team configuration completes the existing activation request. It
            // cannot activate a project with no request in this service instance.
            await activateProject(project.id, {
              managerFailureAfterTeamChange: true,
            });
          }
          if (teamChangedProjectId !== undefined &&
              requestedProjectActivations.has(teamChangedProjectId) &&
              !changedRequestedProjects.some(({ id }) => id === teamChangedProjectId)) {
            const changed = current.projects.find(({ id }) => id === teamChangedProjectId);
            if (changed !== undefined && activatedProjects.get(changed.id) !== changed.revision) {
              // P10CREATEACTIVE-02: an isolated subagent runtime choice keeps the
              // revision (ADR-367), so the pending activation whose setup it
              // completes finishes here, as it would after a revision change.
              await activateProject(changed.id, { managerFailureAfterTeamChange: true });
            } else {
              // Additions and isolated subagent runtime choices keep execution
              // authority intact. Refresh readiness without replaying work or closing
              // the unchanged Agent's session; active Task turns keep their profile.
              await managerTurns?.prepare?.(teamChangedProjectId, "roster");
            }
          }
        },
        activate: activateProject,
        retryManager: retryManagerFailures,
        resetProject,

        /** Reject responsibility changes while any Task remains unfinished or a Manager turn is busy. */
        async assertTeamEditable(projectId) {
          const context = await managerProjectContext(projectId);
          const hasUnfinishedTask = context.jira.items.some((item) =>
            item.level === "task" && !["CLOSED", "CANCELLED", "RESOLVED"].includes(item.state));
          if (hasUnfinishedTask || managerTurnOwner.busy(projectId)) {
            throw Object.assign(new Error("Complete or cancel open Tasks before changing team responsibilities."), {
              statusCode: 409,
              orchestraReasonCode: "PROJECT_TEAM_WORK_ACTIVE",
            });
          }
        },

        /** Reject deletion while Preview or any composed project execution owner remains active. */
        async assertDeletable(projectId) {
          const previewState = deliveryPreview.observe(projectId).state;
          const hasActivePreview = [
            "preparing",
            "starting",
            "probing",
            "ready",
          ].includes(previewState);
          const hasManagerExecution =
            managerTurnOwner.busy(projectId) ||
            taskActivationOwner.busy(projectId) ||
            consultantResponseOwner.busy(projectId) || humanCommandOwner.busy(projectId);
          if (hasActivePreview || hasManagerExecution) {
            throw Object.assign(
              new Error("project execution must stop before deletion"),
              {
                statusCode: 409,
                orchestraReasonCode: "PROJECT_EXECUTION_ACTIVE",
              },
            );
          }
        },
        authorizer: {

          /** Bind registry commands to the local human authority. */
          async authorize(request) {
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID
              ? {
                  status: "authorized",
                  authority: registryAuthority(),
                }
              : { status: "denied" };
          },
        },
      });
      registerProjectArchiveRoutes(instance, {
        storage: {
          instanceId,
          async measure(projectId, category, signal) {
            const usage = await measureProjectStorage(options.dataRoot, options.projectGit, projectId, category, signal);
            const cleanupAfterHours = options.projectGit?.archiveTaskCheckout ? limits.value("taskCheckoutRetentionHours") : 0;
            return { projectId, category, ...usage, cleanupAfterHours };
          },
          requestCleanup(projectId) {
            if (closing || !options.projectGit?.archiveTaskCheckout || limits.value("taskCheckoutRetentionHours") === 0) return false;
            checkoutMaintenance.requestSweep({ immediate: true, projectId });
            return true;
          },
        },
        archives: projectArchives, selections: projectArchiveSelections, workspaceSelections: projectWorkspaceSelections, authority: registryAuthority,
        authorize: async (subject, projectId) => subject.tenantId === TENANT_ID && subject.subjectId === SUBJECT_ID &&
          (projectId === undefined || (await loadRegistry()).projects.some(({ id }) => id === projectId)),
        reconcile: reconcileRegistry,
      });
      registerProjectInputAttachmentRoutes(instance, {
        store: projectInputAttachments,
        now,
        previewBytes: () => limitAmount(limits, "attachmentPreviewMegabytes"),
        authorizer: {

          /** Restrict input attachment access to the local human and a registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId);
          },
        },
      });
      registerChatImageRoutes(instance, {
        store: generatedChatImages,
        authorize: async (request) => request.tenantId === TENANT_ID && request.subjectId === SUBJECT_ID &&
          hasProject(await loadRegistry(), request.projectId),
      });
      // ADR-350: the phase review shows the screenshots kept from the agents' browser tests.
      registerProjectEvidenceRoutes(instance, {
        store: projectEvidence,
        authorizer: {
          /** Only the local human reads a registered project's screenshots. */
          async authorize(request) {
            return request.tenantId === TENANT_ID && request.subjectId === SUBJECT_ID && hasProject(await loadRegistry(), request.projectId);
          },
        },
      });
      registerHumanProjectCommandRoutes(instance, { context: humanProjectCommandContext, submit: submitHumanProjectCommand });
      registerCollaborationRoutes(instance, {
        service: collaboration,

        /** Validate project-room scope and exact roster recipients; direct commands also require the active project revision. */
        async validateHumanMessage(input) {

          const project = (await loadRegistry()).projects.find((item) => item.id === input.projectId);
          if (project === undefined || input.channelId !== projectRoomChannelId(TENANT_ID, input.projectId)) {
            throw Object.assign(new Error("HUMAN_COMMAND_PROJECT_SCOPE_INVALID"), { statusCode: 403 });
          }
          if (input.agentInput !== undefined && input.agentInput.agentId !== project.team.manager?.id) throw Object.assign(new Error("AGENT_INPUT_NOT_PROJECT_AGENT"), { statusCode: 400 });
          // ADR-360 step 2: the design in view is one the project has, at that revision, with that screen and block.
          if (input.design !== undefined) {
            const shown = await projectDesigns.read(TENANT_ID, input.projectId, input.design.name, input.design.revision);
            if (!hasProjectDesignDocument(shown) || !projectDesignHasFocus(shown.document, input.design)) {
              throw Object.assign(new Error("DESIGN_FOCUS_NOT_FOUND"), { statusCode: 400, orchestraReasonCode: "DESIGN_FOCUS_NOT_FOUND" });
            }
          }
          // ADR-273: humans address subagent profiles, or an existing Task's subagent for a follow-up.
          if ([...(input.mentions ?? []).map(({ agentId }) => agentId), ...(input.humanCommand?.agentIds ?? [])].some((id) => resolveSubagent(project.team, id) === undefined)) {
            throw Object.assign(new Error("HUMAN_COMMAND_AGENT_NOT_ROSTERED"), { statusCode: 400 });
          }
          if (input.humanCommand !== undefined && activatedProjects.get(project.id) !== project.revision) {
            const code = requestedProjectActivations.has(project.id) ? "PROJECT_ACTIVATION_PENDING" : "PROJECT_PAUSED_RESUME_REQUIRED";
            throw Object.assign(new Error(code), { statusCode: 409, orchestraReasonCode: code });
          }
        },

        /** Dispatch committed direct commands once; ordinary human room messages create durable Manager attention before activation or queuing. */
        async messageCommitted(input) {
          if (input.humanCommand !== undefined) {

            const project = (await loadRegistry()).projects.find((item) => item.id === input.projectId);
            if (project === undefined) return;

            const source = (await collaboration.readChannel(input.channelId, { tenantId: TENANT_ID,
              projectId: input.projectId, actorId: SUBJECT_ID, actorKind: "human", correlationId: input.messageId,
              classification: ["internal"] }))?.messages.find(({ messageId }) => messageId === input.messageId);
            if (source !== undefined) await dispatchHumanMessage(project, source);
            return;
          }
          if (
            input.authorKind !== "human" ||
            input.channelId !==
              projectRoomChannelId(TENANT_ID, input.projectId) ||
            (input.content === undefined &&
              (input.attachments?.length ?? 0) === 0)
          ) {
            return;
          }
          const current = await loadRegistry();
          const project = current.projects.find(
            ({ id }) => id === input.projectId,
          );
          if (project?.team.manager === undefined) return;
          // ADR-379: a plain message to a busy Agent joins its running turn when the runtime takes input mid-turn; otherwise
          // it waits in the human's lane for the next turn (ADR-377).
          const intent = input.agentInput ?? defaultAgentSteer(input.projectId, project.team.manager.id, (input.attachments?.length ?? 0) > 0);
          // A human starting a typed One shot build already addressed project coordination.
          // Persist the lane before activation. Later chat, switches and steering retain the conversation path.
          const direct = input.openingBrief && !intent;
          await managerAttention.recordPending({ sourceId: input.messageId, sourceKind: "humanMessage",
            ...(direct ? { sessionKind: "project" as const } : {}), agentInput: {
            agentId: project.team.manager.id, ...(intent === undefined ? {} : { agentAttemptId: intent.agentAttemptId }), version: 1, state: "queued" } },
            managerAttentionAuthority(input.projectId, input.messageId));
          if (
            project === undefined ||
            activatedProjects.get(input.projectId) !== project.revision
          ) {
            await activateProject(input.projectId);
            return;
          }
          if (input.journeyMode === "oneShot") void queueWaitSweep(project, true);
          await humanAgentInputs.deliver({ projectId: input.projectId, sourceId: input.messageId, agentId: project.team.manager.id,
            // ADR-360 step 2: input steered into a running turn carries only text, so it names the design in view after the message.
            content: input.design !== undefined ? `${input.content ?? ""}\n\n${projectDesignFocusNote(input.design)}`
              : input.preview !== undefined ? `${input.content ?? ""}\n\n${projectPreviewFocusNote(input.preview)}` : input.content ?? "",
            attachments: (input.attachments?.length ?? 0) > 0,
            ...(intent === undefined ? {} : { intent }) });
        },
        authorizer: {

          /** Build human collaboration authority only for the requested registered project. */
          async authorize(request) {
            const current = await loadRegistry();
            return request.tenantId === TENANT_ID &&
              request.subjectId === SUBJECT_ID &&
              hasProject(current, request.projectId)
              ? {
                  status: "authorized",
                  authority: {
                    tenantId: TENANT_ID,
                    projectId: request.projectId,
                    actorId: SUBJECT_ID,
                    actorKind: "human",
                    correlationId: `correlation-${randomUUID()}`,
                    classification: ["internal"],
                  },
                }
              : { status: "denied" };
          },
        },
      });
      registerAgentBridgeRoutes(
        instance,
        agentBridge,
        deliveryPreview,
        consultantTasks,
        prepareOutputSubmission === undefined
          ? undefined
          : {
              prepareSubmission: prepareOutputSubmission,
            },
        taskWorkingSets,
        {
          ...(inheritedSceneSources && {
            inheritedSceneSources: (packet: AgentBridgeTaskPacket) =>
              inheritedSceneSources(packet.task.scope.projectId, packet.attemptId),
          }),
          // A Task names the files it wants to cite. Output delivery has its own
          // custody path; a checkpoint or report never needs a whole-tree walk.
          snapshot: async (workspaceRoot, packet, paths) =>
            captureSelectedWorkspaceEvidence(workspaceRoot, paths ?? [],
              packet !== undefined && paths?.some(path => path.startsWith("output/"))
                ? await workWorkingOutputRoot?.(packet.task.scope.projectId, packet.attemptId)
                : undefined),
          digest: (preimage) =>
            createHash("sha256").update(preimage, "utf8").digest("hex"),
        },
        projectCorpus,
        {
          readReport: collaboration.readReport.bind(collaboration),
          readMemory: collaboration.readMemory.bind(collaboration),
          writeAgentMemory: collaboration.writeAgentMemory.bind(collaboration),
          externalProvider: externalMemoryProvider,
        },
        { now },
        managerContextBridge,
        projectWorkspaces === undefined ? undefined : {
          prepareSubmission: async ({ packet, workspace, fence, git, validate, repositoryChanges }) => {
            const outputRoot = await workWorkingOutputRoot?.(packet.task.scope.projectId, packet.attemptId);
            const reviewedAssets = (packet.task.executionContract ?? packet.task.managerTask)?.reviewedAssets;
            if (reviewedAssets) await assertCurrentAssetUse(packet.task.scope.projectId, reviewedAssets);
            return projectWorkspaces.prepareSubmission({
              ...(repositoryChanges === undefined ? {} : { repositoryChanges }),
              ...(reviewedAssets === undefined ? {} : { reviewedAssets }),
              projectId: packet.task.scope.projectId, workItemId: packet.task.workItemId,
              agentId: packet.agentId, attemptId: packet.attemptId, fence, git, workspace, validate,
              ...(outputRoot === undefined ? {} : { allowedOutputRoot: outputRoot }),
              authority: { ...registryAuthority(), actorId: packet.agentId, correlationId: packet.attemptId },
            });
          },
        },
        diagnosticReader,
        projectReadContextBridge,
        options.diagnostics,
        options.openRouterImages === undefined ? undefined : { generate: async ({ subjectId, prompt, requestKey, aspectRatio }) => {
          const session = agentBridge.captureExecutionSession(subjectId);
          const packet = session.packet;
          await consultantTasks.validate(packet); session.assertCurrent();
          const projectId = packet.task.scope.projectId;
          if (packet.task.executionContract?.artifactPolicy === "evidenceOnly")
            throw new Error("IMAGE_TASK_OUTPUT_NOT_AUTHORIZED");
          const account = await providerAccounts.load({ tenantId: TENANT_ID, subjectId: SUBJECT_ID });
          const preference = account?.modelPreferences?.find(({ runtimeKind }) => runtimeKind === "openrouter-api");
          const modelId = preference?.imageModelId;
          const providerProfileId = preference?.imageProviderProfileId;
          if (!modelId || !providerProfileId) throw new Error("IMAGE_MODEL_NOT_CONFIGURED");
          const credential = await providerAccounts.executionCredentialBinding(
            { providerProfileId, runtimeKind: "openrouter-api" },
            { tenantId: TENANT_ID, subjectId: SUBJECT_ID });
          if (!credential) throw new Error("IMAGE_OPENROUTER_CREDENTIAL_UNAVAILABLE");
          const workspace = agentBridge.workspaceRoot(subjectId);
          if (!workspace) throw new Error("IMAGE_TASK_WORKSPACE_UNAVAILABLE");
          const receipt = await generateImageOnce({ dataRoot: options.dataRoot, projectId, attemptId: packet.attemptId,
            requestKey, modelId, prompt, ...(aspectRatio === undefined ? {} : { aspectRatio }),
            generate: async () => {
              const image = await options.openRouterImages!.generate({ credential,
                authority: { tenantId: TENANT_ID, projectId, runId: packet.task.workItemId,
                  attemptId: packet.attemptId, operationId: requestKey, dispatchFence: packet.attemptId },
                modelId, prompt, ...(aspectRatio === undefined ? {} : { aspectRatio }) });
              await consultantTasks.validate(packet); session.assertCurrent();
              return saveGeneratedImage(workspace, image);
            } });
          // A completed receipt can recover its local publication. This never enters the provider callback again.
          await consultantTasks.validate(packet); session.assertCurrent();
          try {
            const bytes = await readGeneratedImageReceipt(workspace, receipt, limitAmount(limits, "generatedImageMegabytes"));
            await consultantTasks.validate(packet); session.assertCurrent();
            const mediaType = receipt.mediaType;
            if (mediaType !== "image/png" && mediaType !== "image/jpeg" && mediaType !== "image/webp") throw new Error("IMAGE_GALLERY_RECEIPT_INVALID");
            const publication = await generatedChatImages.publish({ projectId, attemptId: packet.attemptId, requestKey,
              agentId: packet.agentId, workItemId: packet.task.workItemId, createdAt: now(),
              safeName: receipt.path.slice("generated-images/".length), mediaType, bytes, contentDigest: receipt.digest,
              assertCurrent: async () => { await consultantTasks.validate(packet); session.assertCurrent(); } });
            await consultantTasks.validate(packet); session.assertCurrent();
            if (publication.published) projectionInvalidations.publish({ tenantId: TENANT_ID, scope: { kind: "project", resourceId: projectId } });
          } catch (error) {
            if (error instanceof Error && /^IMAGE_[A-Z0-9_]{1,100}$/u.test(error.message)) throw error;
            throw new Error("IMAGE_GALLERY_PUBLICATION_FAILED");
          }
          return receipt;
        } },
        // ADR-315: agents read the project's diagrams as the Agent's tools shape them, each with its outline in words.
        {
          list: async (_tenantId, projectId) => (await projectDiagrams.list(TENANT_ID, projectId)).filter(hasProjectDiagramDocument).map(projectDiagramSummary),
          read: async (_tenantId, projectId, name, revision) => {
            const state = await projectDiagrams.read(TENANT_ID, projectId, name, revision);
            if (!hasProjectDiagramDocument(state)) return undefined;
            const diagram = projectDiagramView(state);
            return { diagram, outline: projectDiagramOutline(diagram) };
          },
        },
        // ADR-316: the artifact catalog over the stores that keep each artifact; a report read keeps its memory standing checks. ADR-360 step 4: designs are Design artifacts.
        projectArtifactCatalog,
        // ADR-350: the screenshots browser checks cite, kept for the phase review.
        new BrowserCheckEvidenceKeeper(projectEvidence, () => limitAmount(limits, "browserScreenshotMegabytes"), workWorkingOutputRoot,
          options.designRender?.renderer, async projectId => {
            const settings = await mcpSettings.load({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, correlationId: projectId });
            const id = MCP_COMPONENTS.find(component => component.id === "browser-automation")?.bundledId;
            return settings.componentProviders?.["browser-automation"] === undefined &&
              !!settings.bundledServers?.some(server => server.id === id && server.enabled);
          }, deliveryPreview),
        // ADR-354: a research Task's owner records its journal steps and reads its run live.
        researchRuns.bridge,
        // ADR-360: agents read the project's designs as the Agent's tools shape them, each with its outline in words.
        {
          bindAttemptChecks: projectDesigns.bindAttemptChecks.bind(projectDesigns),
          list: async (_tenantId, projectId) => (await projectDesigns.list(TENANT_ID, projectId)).filter(hasProjectDesignDocument).map(projectDesignSummary),
          read: async (_tenantId, projectId, name, revision, screen) => {
            const state = await projectDesigns.read(TENANT_ID, projectId, name, revision);
            if (!hasProjectDesignDocument(state)) return undefined;
            const view = projectDesignView(state);
            // ADR-404: an HTML design reads one screen's markup with its stylesheet when a screen is named.
            const read = projectDesignReadView(view, screen);
            return { design: read.design, outline: projectDesignOutline(view), ...(read.note === undefined ? {} : { note: read.note }) };
          },
          // ADR-476: the design's look as one standard token file, with the configuration that builds the project's styles from it.
          tokens: async (_tenantId, projectId, name, revision) => {
            const state = await projectDesigns.read(TENANT_ID, projectId, name, revision);
            return hasProjectDesignDocument(state) ? projectDesignTokensRead(projectDesignView(state)) : undefined;
          },
          // ADR-366: a screen as an image, and a design link for the agent's own browser.
          ...(designImages === undefined ? {} : { images: designImages }),
          // ADR-389: subagents design too: the whole design at the revision read, or one screen against it; links ahead are warnings.
          save: async (command, authority) => {
            const name = parseProjectDesignName(command.name);
            if (!Number.isSafeInteger(command.expectedRevision) || (command.expectedRevision as number) < 0) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
            return savedDesignReply(name, await projectDesigns.save({ name, expectedRevision: command.expectedRevision as number,
              document: parseProjectDesignDocument(command.design), idempotencyKey: command.idempotencyKey }, authority));
          },
          saveScreen: async (command, authority) => {
            const name = parseProjectDesignName(command.name);
            if (!Number.isSafeInteger(command.baseRevision) || (command.baseRevision as number) < 1) throw new ProjectDesignError("DESIGN_REVISION_INVALID");
            return savedDesignReply(name, await projectDesigns.saveScreen({ name, baseRevision: command.baseRevision as number,
              ...(command.screen === undefined ? {} : { screen: command.screen }), ...(command.css === undefined ? {} : { css: command.css }),
              idempotencyKey: command.idempotencyKey }, authority));
          },
          // ADR-487: exact edits to a screen and the stylesheet on the latest revision; ADR-488: and pictures for the screen's slots.
          editScreen: async (command, authority) => {
            const name = parseProjectDesignName(command.name);
            const result = await projectDesigns.editScreen({ name, ...(command.screen === undefined ? {} : { screen: command.screen }),
              ...(command.edits === undefined ? {} : { edits: command.edits }), ...(command.cssEdits === undefined ? {} : { cssEdits: command.cssEdits }),
              ...(command.pictures === undefined ? {} : { pictures: command.pictures }), idempotencyKey: command.idempotencyKey }, authority);
            if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
            return projectDesignEditReply(name, result.state, result.edit);
          },
        },
      );
      registerManagerMcpRoutes(instance, managerContextBridge, {
        ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }), now: () => Date.parse(now()),
      });
      // Configuration discovery may run during preparation; execution below separately validates the current Task or context grant.
      registerMcpAgentRoutes(instance, {
        ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
        liveConfiguration: async subject => {
          const projectId = agentBridge.task(subject.subjectId)?.task.scope.projectId
            ?? await managerContextBridge.configurationProject(subject.subjectId)
            ?? (await projectReadContextBridge.authority(subject.subjectId))?.corpus.projectId;
          if (!projectId || subject.tenantId !== TENANT_ID) throw mcpError("MCP_AUTHORITY_REQUIRED", 403);
          return { projectId, configuration: await mcpSettings.load({ tenantId: TENANT_ID, subjectId: SUBJECT_ID, correlationId: subject.subjectId }) };
        },
        ...(options.managedMcp ? { managed: options.managedMcp } : {}),
        ...(options.bundledMcpInventory ? { inventory: options.bundledMcpInventory } : {}), connections: mcpConnections, gateway: new HttpMcpGateway(options.diagnostics),
        configuration: async subject => {
          const projectId = agentBridge.task(subject.subjectId)?.task.scope.projectId
            ?? await managerContextBridge.configurationProject(subject.subjectId)
            ?? (await projectReadContextBridge.authority(subject.subjectId))?.corpus.projectId;
          if (!projectId || subject.tenantId !== TENANT_ID) throw mcpError("MCP_AUTHORITY_REQUIRED", 403);
          await mcpProjects.start(projectId);
          return { projectId, configuration: await mcpProjects.get(projectId) };
        },
        execution: async (subject, _connectionId, method, params) => {
          // Reserved local skill readers never forward to external tools. Preserve the read-only consultation boundary.
          if (!_connectionId.startsWith("bundled:") && isMcpSkillCall(method, params)) method = "resources/read";
          const packet = agentBridge.task(subject.subjectId);
          if (packet) {
            const session = agentBridge.captureExecutionSession(subject.subjectId);
            await consultantTasks.validate(session.packet); session.assertCurrent();
            // Creation tools can only publish under a local Task's assigned Output. Never infer a writable path
            // from a project checkout, a read-only revision, a remote attempt or model arguments.
            const workspaceRoot = BUNDLED_MCP_CREATION_SERVERS.includes(_connectionId)
              ? await session.creationOutput?.() : agentBridge.workspaceRoot(subject.subjectId);
            session.assertCurrent();
            // Only a local output assignment can bridge its own installed inputs into a bundled renderer.
            const checkout = workspaceRoot && (_connectionId === "bundled:video-creation" || _connectionId === "bundled:3d-creation")
              && agentBridge.workspaceRoot(subject.subjectId);
            const pins = (session.packet.task.executionContract ?? session.packet.task.managerTask)?.reviewedAssets;
            return { projectId: packet.task.scope.projectId, workItemId: packet.task.workItemId, attemptId: packet.attemptId,
              correlationId: packet.attemptId, ...(workspaceRoot ? { workspaceRoot } : {}),
              ...(checkout && _connectionId === "bundled:video-creation" && pins
                ? { videoInputs: reviewedVideoInputs(checkout, pins) } : {}),
              ...(checkout && _connectionId === "bundled:3d-creation"
                ? { sceneInputs: sceneImageInputs(checkout, session.packet.task.inputAttachments ?? [], pins ?? []) } : {}) };
          }
          // Catalog reads during preparation do not grant tool execution.
          const catalog = ["tools/list", "resources/list", "resources/templates/list", "prompts/list"].includes(method);
          const preparing = catalog ? await managerContextBridge.configurationProject(subject.subjectId) : undefined;
          if (preparing) return { projectId: preparing, correlationId: subject.subjectId };
          const authority = await managerContextBridge.authority(subject.subjectId) ?? await projectReadContextBridge.authority(subject.subjectId);
          if (!authority) throw mcpError("MCP_AUTHORITY_REQUIRED", 403);
          // External tools may have arbitrary effects; read-only consultations may discover but not execute them.
          if ((subject.method === "agentRead" || ("sessionKind" in authority && authority.sessionKind === "human")) && !catalog && method !== "resources/read" && method !== "prompts/get") throw mcpError("MCP_EXECUTION_AUTHORITY_REQUIRED", 403);
          return { projectId: authority.corpus.projectId, attemptId: authority.corpus.attemptId, workItemId: authority.corpus.workItemId, correlationId: authority.corpus.correlationId };
        },
        // ADR-327: the human's wait, kept fifteen seconds under the tool call timeout so the agent hears why.
        desktop: { supervisor: desktopControl,
          waitMs: () => Math.min(limitAmount(limits, "desktopControlWaitSeconds"), limitAmount(limits, "toolCallSeconds") - 15_000),
          // ADR-410: how long a desktop taken with take_desktop stays with its agent.
          holdMs: () => limitAmount(limits, "desktopHoldMinutes"),
          owner: async subjectId => {
          if (subjectId.startsWith("manager-context:")) {
            const authority = await managerContextBridge.gitUpstreamAuthority(subjectId);
            if (!authority) throw mcpError("DESKTOP_CONTROL_AUTHORITY_REQUIRED", 403);
            // Manager attempt IDs can repeat across turns. An activation-specific
            // lease key prevents a resumed turn from inheriting stale control.
            const turnKey = createHash("sha256")
              .update(`${authority.projectId}\0${authority.subjectId}\0${authority.turnId}`)
              .digest("hex").slice(0, 32);
            return { attemptId: `attempt:manager-desktop:${turnKey}`, agentId: authority.actorId,
              taskTitle: "Manager", validate: authority.validate };
          }
          if (!subjectId.startsWith("agent-attempt:")) throw mcpError("DESKTOP_CONTROL_AUTHORITY_REQUIRED", 403);
          const session = agentBridge.captureExecutionSession(subjectId);
          const packet = session.packet;
          if (subjectId !== `agent-attempt:${packet.attemptId}`)
            throw mcpError("DESKTOP_CONTROL_AUTHORITY_REQUIRED", 403);
          return { attemptId: packet.attemptId, agentId: packet.agentId,
            taskTitle: packet.task.workItemKey, validate: async () => {
              session.assertCurrent(); await consultantTasks.validate(packet); session.assertCurrent();
            } };
        } },
      });
      registerDesktopControlRoutes(instance, {
        supervisor: desktopControl,
        executionTask: (subjectId) => agentBridge.executionTask(subjectId),
      });
      if (consultationExecutor?.analyzeForOwner) registerTaskHelperRoutes(instance, {
        helpers: new TaskHelpers(subagentTurnSlots, consultationExecutor.analyzeForOwner.bind(consultationExecutor),
          consultationExecutor.implementForOwner ? {
            execute: consultationExecutor.implementForOwner.bind(consultationExecutor),
            timeoutMs: () => limitAmount(limits, "turnHours"),
            workspaces: new LocalTaskHelperWorkspace(join(options.dataRoot, "helper-workspaces"), () => ({
              file: limitAmount(limits, "checkoutFileMegabytes"), total: limitAmount(limits, "checkoutTreeMegabytes"),
              gitMs: limitAmount(limits, "gitOperationSeconds"),
            })),
          } : undefined, (projectId, taskId) => projectBudget.assertAvailable({ tenantId: TENANT_ID, projectId, taskId })),
        bridge: agentBridge, tasks: consultantTasks,
        timeoutMs: () => limitAmount(limits, "toolCallSeconds") - 5_000,
        active: async (packet, selected) => {
          const { projectId } = packet.task.scope;
          const project = (await loadRegistry()).projects.find(entry => entry.id === projectId);
          const profile = subagentProfileId(packet.agentId);
          if (!project || !resolveSubagent(project.team, packet.agentId) ||
            packet.task.managerTask?.remoteExecution || await executionControl.paused(projectId, packet.agentId)) return undefined;
          // A solo team's Task may be spawned from the Manager profile. Never offer the Manager to other owners.
          const members = project.team.manager?.id === profile
            ? [project.team.manager, ...project.team.consultants] : project.team.consultants;
          const available = members.filter(agent => agent.runtimeKind &&
            (!agent.executionBackendId || agent.executionBackendId === ACP_RUNTIME_BACKEND_ID));
          if (selected && (!available.some(agent => agent.id === selected) ||
            await executionControl.paused(projectId, selected))) return undefined;
          const endpoint = await localModelEndpoint(project, selected ?? packet.agentId);
          // Both pause checks cover the owner and its profile. A pause can arrive while resolving a custom model.
          if (closing || activatedProjects.get(projectId) !== project.revision ||
            executionControl.cachedPaused(projectId, packet.agentId) ||
            (selected && executionControl.cachedPaused(projectId, selected))) return undefined;
          const profiles = available.filter(agent => !executionControl.cachedPaused(projectId, agent.id))
            .map(agent => ({ id: agent.id, name: agent.name,
              ...(agent.teamRole ? { specialty: agent.teamRole } : {}),
              ...(agent.runtimeKind ? { runtime: agent.runtimeKind } : {}),
              ...(agent.configuredModel ? { model: agent.configuredModel } : {}) }));
          return { projectRevision: project.revision, profiles, ...(endpoint ? { endpoint } : {}) };
        },
      });
      registerTaskCollaborationRoutes(instance, {
        collaboration: new TaskCollaborationService({ events, now,
          nextId: () => `event-${randomUUID()}`,
          digest: (value) => createHash("sha256").update(value).digest("hex"),
        }),
        bridge: agentBridge, tasks: consultantTasks,
        isActive: async (projectId) => {

          const project = (await loadRegistry()).projects.find((entry) => entry.id === projectId);
          return project !== undefined && activatedProjects.get(projectId) === project.revision;
        },
      });
      registerStaffingRoutes(instance, {
        staffing,
        suggestions,
        digest: (preimage) =>
          createHash("sha256").update(preimage).digest("hex"),
        readModel: {
          /** Return the composed staffing assignments belonging to this project. */
          async assignments({ projectId }) {
            return assignments.filter(
              (assignment) => assignment.scopeId === projectId,
            );
          },
          /** Read persisted staffing transition state for this project. */
          async transitions({ projectId }) {
            return await readTransitions(projectId);
          },

          /** Expose no co-owner records from this local staffing composition. */
          async coOwners() {
            return [];
          },
        },
        authorizer: {

          /** Issue project-scoped staffing and suggestion authorities sharing one request correlation ID. */
          async authorize(request) {
            const current = await loadRegistry();
            if (
              request.tenantId !== TENANT_ID ||
              request.subjectId !== SUBJECT_ID ||
              !hasProject(current, request.projectId)
            ) return { status: "denied" };
            const correlationId = `correlation-${randomUUID()}`;
            return {
              status: "authorized",
              staffing: {
                tenantId: TENANT_ID,
                projectId: request.projectId,
                actor: { kind: "user", id: SUBJECT_ID },
                correlationId,
                classification: ["internal"],
              },
              suggestion: {
                tenantId: TENANT_ID,
                projectId: request.projectId,
                actorId: SUBJECT_ID,
                actorKind: "human",
                correlationId,
                classification: ["internal"],
              },
            };
          },
        },
      });
      registerProjectLeadRoutes(instance, {
        service: projectLead,
        candidates: {

          /** Expose the currently registered Lead assignment as the local candidate when tenant and project match. */
          async eligible(input) {
            const current = await loadRegistry();
            const project = current.projects.find(
              ({ id }) => id === input.projectId,
            );
            const assignment =
              project === undefined
                ? undefined
                : projectLeadAssignment(project);
            return input.tenantId === TENANT_ID &&
              project !== undefined &&
              assignment !== undefined
              ? [{
                  assignment,
                  displayName:
                    project.team.manager?.name ?? "Project Lead",
                }]
              : [];
          },
        },
        authorizer: {

          /** Bind Lead commands to the local human and the installed policy/catalog versions. */
          async authorize(input) {
            const current = await loadRegistry();
            return input.tenantId === TENANT_ID &&
              input.subjectId === SUBJECT_ID &&
              hasProject(current, input.projectId)
              ? {
                  status: "authorized",
                  authority: projectLeadHumanAuthority(input.projectId),
                  responsibilityCatalogVersion:
                    "catalog:local-development:v1",
                  scopeVersion: "scope:local-development:v1",
                  policyVersion: "policy:local-development:v1",
                }
              : { status: "denied" };
          },
        },
        digest: (preimage) =>
          createHash("sha256").update(preimage).digest("hex"),
      });
      registerRealtimeRoutes(instance, { sessions, snapshots });
    },
  });

  try {
    const listener = await listenLocal(server, options.supervisedRecoveryPort);
    agentBridgeBaseUrl = `http://127.0.0.1:${listener.port}`;
    localServicePort = listener.port;
    await recordDiagnostic(options.diagnostics, {
      severity: "info",
      code: "SIDECAR_LISTENER_READY",
      stage: "listener",
      instanceId,
      processId,
    });
    const rendezvousPath = join(options.dataRoot, "rendezvous.json");
    // Never remove-then-write: that opens a window where any same-user process can plant
    // a forged rendezvous file naming its own real PID before this process's record lands
    // (ADR-021 §6). atomicWriteJson already replaces the destination via rename, which is
    // an atomic overwrite on both POSIX and Windows, so no separate removal is needed.
    await atomicWriteJson(rendezvousPath, {
      port: listener.port,
      sessionToken,
      pid: processId,
      contractVersion: CONTRACT_VERSION,
      serviceVersion: SERVICE_VERSION,
      instanceId,
    });
    await recordDiagnostic(options.diagnostics, {
      severity: "info",
      code: "SIDECAR_RENDEZVOUS_READY",
      stage: "rendezvous",
      instanceId,
      processId,
    });
    options.onListenerReady?.();
    // Begin owned-state recovery only after the listener and its rendezvous record are available.
    const startupProjects = (await loadRegistry()).projects;
    const readiness = options.codingAgentReadiness;
    if (readiness?.ensureReady) {
      // A saved local Manager is a startup selection. Share its bounded admission with
      // concurrent activation, without starting sessions or probing idle subagents.
      const kinds = new Set(startupProjects.flatMap(({ team: { manager } }) =>
        manager && (!manager.executionBackendId || manager.executionBackendId === ACP_RUNTIME_BACKEND_ID)
          ? [manager.runtimeKind] : []));
      for (const { runtimeKind, discoveryState, executionBackendId } of readiness.snapshot()) {
        if (discoveryState !== "notChecked" || !kinds.has(runtimeKind) ||
            !runtimeKind.endsWith("-cli") || !isLaunchableRuntimeKind(runtimeKind) ||
            (executionBackendId !== undefined && executionBackendId !== ACP_RUNTIME_BACKEND_ID)) continue;
        kinds.delete(runtimeKind);
        void readiness.ensureReady(runtimeKind).catch(error => recordDiagnostic(options.diagnostics, {
          severity: "warning", code: "CODING_AGENT_RUNTIME_DISCOVERY_FAILED", subsystem: "runtime",
          stage: "startupManager:" + runtimeKind, processId, reasonCode: safeReasonCode(error), retryable: true,
        }));
      }
    }
    managerDiscoveryPending = false;
    startupRecovery.start(startupProjects.map(project => project.id));
    checkoutMaintenance.start();
    return {
      port: listener.port,
      sessionToken,
      instanceId,
      rendezvousPath,

      /** Stop recovery and drain execution producers before closing HTTP services, stores and this instance’s process ownership. */
      async close() {
        // Fence metadata access before cancelling optional cleanup. Its owned
        // late failures are contained and never delay the service shutdown.
        clearChatroomAttentionDeadlines();
        await checkoutMaintenance.close();
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "SIDECAR_SHUTDOWN_REQUESTED",
          stage: "shutdown",
          instanceId,
          processId,
        });
        await startupRecovery.close();
        // ADR-368: phone access ends with the service; the bridge revokes this computer at the gateway.
        await remoteChatAccess.close();
        // ADR-419: a sign-in still waiting on the browser stops with its connector.
        await agentSignIn?.close();
        unsubscribeCodingAgentReadiness();
        await codingAgentReadinessChangeTail;
        await Promise.allSettled(signInRecoveries);
        // ADR-382: decisions waiting for a subagent's turn stay in the command journal and apply after the restart.
        subagentInbox.close();
        // Upstream Jira/bridge work may create Manager attention as it settles.
        // Drain producers before closing the event store they read.
        for (;;) {
          const pending = [...executionControlRuns.values(), ...taskActivationOwner.pending(), ...bridgeProjectRoomAppendTails.values(), ...settlementQueue.pending(),
            ...subagentInbox.pending(), ...humanCommandOwner.pending(), ...consultantResponseOwner.pending(), ...managerTurnOwner.pending()];
          if (pending.length === 0) break;
          await Promise.allSettled(pending);
        }
        await deliveryPreview.close();
        await options.designRender?.views.close?.();
        await mcpConnections.close();
        await options.mcpOAuth?.close();
        await options.managedMcp?.close();
        await server.close();
        await options.onRuntimeDrained?.();
        usageTelemetry.close();
        projections.close();
        events.close();
        await removeOwnedRendezvous(rendezvousPath, instanceId);
        await processLease.release();
        await recordDiagnostic(options.diagnostics, {
          severity: "info",
          code: "SIDECAR_SHUTDOWN_COMPLETED",
          stage: "shutdown",
          instanceId,
          processId,
        });
      },
    };
  } catch (error) {
    await recordDiagnostic(options.diagnostics, {
      severity: "error",
      code: "SIDECAR_LISTENER_FAILED",
      stage: "listener",
      instanceId,
      processId,
      retryable: true,
    });
    clearChatroomAttentionDeadlines();
    await startupRecovery.close();
    await deliveryPreview.close();
    await options.designRender?.views.close?.();
    await mcpConnections.close();
    await options.mcpOAuth?.close();
    await options.managedMcp?.close();
    await server.close();
    usageTelemetry.close();
    projections.close();
    events.close();
    await processLease.release();
    throw error;
  }
}

/** Write bounded operational metadata with a default subsystem, without replacing the primary result when the sink rejects. */
/** A failed tool call's stage: its server and tool, then the refused argument, such as orchestra.diagram_write:diagram.nodes. */
function agentToolFailureStage(server: string | undefined, tool: string | undefined, field: string | undefined): string {
  const stage = `${[server, tool].filter((part) => part !== undefined).join(".") || "tool"}${field === undefined ? "" : `:${field}`}`;
  return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/u.test(stage) ? stage : "tool";
}

async function recordDiagnostic(
  diagnostics: OperationalDiagnosticsPort | undefined,
  event: OperationalDiagnosticEvent,
): Promise<void> {
  await diagnostics
    ?.record({
      subsystem: event.subsystem ?? "sidecar",
      ...event,
    })
    .catch(() => undefined);
}

/** Compose local-user authentication with exact attempt, Manager-preparation and project-read bridge credentials. */
function compositeAuthenticator(
  local: RequestAuthenticator,
  bridge: AgentBridgeService,
  managerBridge: ManagerContextBridgeService,
  readBridge: ProjectReadContextBridgeService,
): RequestAuthenticator {
  return {

    /** Check the specialized MCP preparation route first, then read/attempt bridge credentials, falling back to local request authentication. */
    async authenticate(request) {
      const authorization = request.authorizationHeader;
      if (authorization?.startsWith("Bearer ") === true) {
        if (request.route === "/agent/v1/mcp/configuration" || request.route === "/agent/v1/mcp/:connectionId" ||
          ["/agent/v1/mcp/live/connections", "/agent/v1/mcp/live/:connectionId/tools"].includes(request.route ?? "")) {
          const preparing = managerBridge.authenticateMcp(authorization.slice(7));
          if (preparing) return { status: "authenticated", subject: { ...preparing, method: "agentAttempt" } };
        }
        const reader = readBridge.authenticate(authorization.slice("Bearer ".length));
        if (reader !== null) return { status: "authenticated", subject: { ...reader, method: "agentRead" } };
        const principal = bridge.authenticate(
          authorization.slice("Bearer ".length),
        ) ?? managerBridge.authenticate(authorization.slice("Bearer ".length));
        if (principal !== null) {
          return {
            status: "authenticated",
            subject: {
              ...principal,
              method: "agentAttempt",
            },
          };
        }
      }
      return local.authenticate(request);
    },
  };
}

/** Visit paginated committed events until exhausted or the visitor stops, rejecting non-advancing full-page cursors. */
async function visitCompleteProjectFeed(input: {
  readonly events: Pick<EventStorePort, "readProjectFeed">;
  readonly tenantId: string;
  readonly projectId: string;
  readonly pageLimit?: number;
  readonly aggregateType?: string;
  readonly latestPerAggregate?: true;
  readonly visit: (event: CommittedDomainEvent) => boolean;
}): Promise<void> {
  const limit = input.pageLimit ?? 10_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new Error("PROJECT_FEED_PAGE_LIMIT_INVALID");
  }
  let after: string | undefined;
  while (true) {
    const page = await input.events.readProjectFeed({
      tenantId: input.tenantId,
      projectId: input.projectId,
      ...(input.aggregateType === undefined ? {} : { aggregateType: input.aggregateType }),
      ...(input.latestPerAggregate === undefined ? {} : { latestPerAggregate: input.latestPerAggregate }),
      ...(after === undefined ? {} : { after }),
      limit,
    });
    for (const event of page.events) {
      if (input.visit(event)) return;
    }
    if (page.events.length < limit) return;
    if (page.nextAfter === undefined || page.nextAfter === after) {
      throw new Error("PROJECT_FEED_CURSOR_INVALID");
    }
    after = page.nextAfter;
  }
}

/** Fold latest Work Item snapshots across the full project feed for recovery; malformed state records fail explicitly. */
export async function readLatestRecoveryWorkItemStates(input: {
  readonly events: Pick<EventStorePort, "readProjectFeed">;
  readonly projectId: string;
  readonly pageLimit?: number;
  readonly yield?: () => Promise<void>;
}): Promise<readonly WorkItemState[]> {
  const limit = input.pageLimit ?? 512;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new Error("INTERRUPTED_WORK_RECOVERY_PAGE_LIMIT_INVALID");
  }
  const latest = new Map<string, WorkItemState>();
  let after: string | undefined;
  while (true) {
    const page = await input.events.readProjectFeed({
      tenantId: TENANT_ID,
      projectId: input.projectId,
      aggregateType: "workItem",
      ...(after === undefined ? {} : { after }),
      limit,
    });
    for (const event of page.events) {
      if (
        event.aggregate.type !== "workItem" ||
        event.payload["type"] !== "orchestra.work-item.transitioned.v1"
      ) {
        continue;
      }
      const state = event.payload["state"];
      if (
        typeof state !== "object" ||
        state === null ||
        Array.isArray(state)
      ) {
        throw new Error("INTERRUPTED_WORK_RECOVERY_STATE_INVALID");
      }
      latest.set(
        event.aggregate.id,
        state as unknown as WorkItemState,
      );
    }
    await (input.yield ?? yieldSnapshotPage)();
    if (page.events.length < limit) return [...latest.values()];
    if (page.nextAfter === undefined || page.nextAfter === after) {
      throw new Error("INTERRUPTED_WORK_RECOVERY_FEED_CURSOR_INVALID");
    }
    after = page.nextAfter;
  }
}

export interface ProjectSnapshotEventPage {
  readonly events: readonly CommittedDomainEvent[];
  readonly nextAfter?: string;
  readonly activityTruncated: boolean;
  /** ADR-162: separate bounded facts; never reinserted into canonical state folds. */
  readonly workItemActivity: readonly WorkItemActivityObservation[];
  readonly workItemActivityTruncated: boolean;
  /** When each Task entered its current lifecycle state, by Task id; the retained latest event alone cannot tell. */
  readonly workItemStateSince?: Readonly<Record<string, string>>;
}

interface ProjectSnapshotFoldState {
  readonly latest: Map<string, CommittedDomainEvent>;
  readonly iterationCreations: Map<string, CommittedDomainEvent>;
  readonly latestAssignments: Map<string, CommittedDomainEvent>;
  readonly channelHistories: Map<string, CommittedDomainEvent[]>;
  activity: CommittedDomainEvent[];
  activityCapacity: number;
  activityTruncated: boolean;
  workItemActivity: WorkItemActivityObservation[];
  workItemActivityTruncated: boolean;
  /** Each Task's current lifecycle and when it began. */
  readonly workItemStates: Map<string, { readonly lifecycle: string; readonly since: string }>;
  nextAfter?: string;
  activityAfter?: string;
  /** Foreground adopted recovery's state cursor, but still needs the earlier room checkpoints. */
  channelBackfill?: string;
  queue: Promise<void>;
}

type ManagerSnapshotType = "workItem" | "manager_hierarchy_command" | "requirementSet" | "planVersion"
  | "consultation" | "manager_attention" | "approval";

interface ProjectSnapshotReader {
  (request: { readonly projectId: string; readonly activityLimit?: number }): Promise<ProjectSnapshotEventPage>;
  readHeads(tenantId: string, projectId: string, aggregateType: ManagerSnapshotType): Promise<CommittedDomainEvent[]>;
}

type SnapshotStore = Pick<EventStorePort, "readProjectFeed"> & Partial<Pick<EventStorePort, "readProjectFeedTail">>;
type SnapshotStates = Map<string, ProjectSnapshotFoldState>;

/** Reuse folded state between recovery and the UI without either ever queueing behind the other. */
export function createActivationSnapshotReaders(input: { readonly events: SnapshotStore; readonly pageLimit?: number }) {
  const foreground: SnapshotStates = new Map();
  const recovery: SnapshotStates = new Map();
  return {
    readSnapshotEvents: createProjectSnapshotEventReader(input, foreground, recovery),
    readRecoverySnapshotEvents: createProjectSnapshotEventReader({
      ...input, activityCapacity: 1, retainChannelHistory: false, retainActivity: false,
    }, recovery, foreground),
  };
}

/**
 * Build a runtime-scoped snapshot reader that folds only events committed after its last
 * boundary. The event log remains authoritative; this is a disposable, rebuildable projection.
 */
export function createProjectSnapshotEventReader(input: {
  readonly events: SnapshotStore;
  readonly pageLimit?: number;
  readonly activityCapacity?: number;
  readonly retainActivity?: boolean;
  /** A real event-loop turn between pages lets foreground HTTP and cancellation run. */
  readonly yield?: () => Promise<void>;
  /** State-only recovery reads chat through its own channel authority and need no duplicate history. */
  readonly retainChannelHistory?: boolean;
}, states: SnapshotStates = new Map(), peer?: SnapshotStates): ProjectSnapshotReader {
  // This is a hydration batch, not a history or work limit. Yield between small
  // batches instead of transiently parsing many megabytes of obsolete state.
  const pageLimit = input.pageLimit ?? 512;
  const activityCapacity = input.activityCapacity ?? 32_000;
  if (
    !Number.isSafeInteger(pageLimit) ||
    pageLimit < 1 ||
    pageLimit > 10_000 ||
    !Number.isSafeInteger(activityCapacity) ||
    activityCapacity < 1
  ) {
    throw new Error("PROJECT_SNAPSHOT_FEED_LIMIT_INVALID");
  }
  const readHeads: ProjectSnapshotReader["readHeads"] = async (tenantId, projectId, aggregateType) => {
    const state = tenantId === TENANT_ID ? states.get(projectId) ?? peer?.get(projectId) : undefined;
    let after = state?.nextAfter;
    const heads = new Map<string, CommittedDomainEvent>();
    if (state && after !== undefined) {
      for (const event of state.latest.values()) {
        if (event.aggregate.type === aggregateType) heads.set(event.aggregate.id, event);
      }
    }
    for (;;) {
      const page = await input.events.readProjectFeed({ tenantId, projectId, aggregateType, latestPerAggregate: true,
        ...(after === undefined ? {} : { after }), limit: pageLimit });
      for (const event of page.events) {
        if (event.aggregate.type === aggregateType) heads.set(event.aggregate.id, event);
      }
      if (page.events.length < pageLimit) break;
      if (page.nextAfter === undefined || Number(page.nextAfter) <= Number(after ?? 0)) throw new Error("PROJECT_FEED_CURSOR_INVALID");
      after = page.nextAfter;
      await (input.yield ?? yieldSnapshotPage)();
    }
    return [...heads.values()].sort((left, right) => Number(left.projectFeed?.position) - Number(right.projectFeed?.position));
  };
  const readSnapshot: ProjectSnapshotReader = async (request) => {
    const activityLimit = request.activityLimit ?? activityCapacity;
    if (
      !Number.isSafeInteger(activityLimit)
      || activityLimit < 1
      || activityLimit > activityCapacity
    ) {
      throw new Error("PROJECT_SNAPSHOT_FEED_LIMIT_INVALID");
    }
    let state = states.get(request.projectId);
    if (state === undefined) {
      // The fold and cursor advance synchronously, one complete page at a time.
      // Copy the indexes before awaiting anything. Never share mutable queues,
      // activity buffers or channel histories, even for concurrent first opens.
      const other = peer?.get(request.projectId);
      const seed = other?.nextAfter !== undefined && input.events.readProjectFeedTail ? other : undefined;
      state = {
        latest: new Map(seed?.latest),
        iterationCreations: new Map(seed?.iterationCreations),
        latestAssignments: new Map(seed?.latestAssignments),
        ...(seed?.nextAfter === undefined ? {} : { nextAfter: seed.nextAfter,
          ...(input.retainChannelHistory === false ? {} : { channelBackfill: seed.nextAfter }) }),
        channelHistories: new Map(),
        activity: [],
        activityCapacity: input.events.readProjectFeedTail ? activityLimit : activityCapacity,
        activityTruncated: false,
        workItemActivity: seed?.workItemActivity.slice() ?? [],
        workItemActivityTruncated: seed?.workItemActivityTruncated ?? false,
        workItemStates: new Map(seed?.workItemStates),
        queue: Promise.resolve(),
      };
      states.set(request.projectId, state);
    }
    const selected = state;
    const result = selected.queue.then(async () => {
      // Remember the largest requested window even when a young project has
      // fewer events. Smaller state reads must not evict its growing history.
      selected.activityCapacity = Math.max(selected.activityCapacity, activityLimit);
      await refreshProjectSnapshotState(
        selected,
        input.events,
        request.projectId,
        pageLimit,
        selected.activityCapacity,
        input.retainChannelHistory !== false,
        input.retainActivity !== false,
        input.yield ?? yieldSnapshotPage,
      );
      return snapshotEventPage(selected, activityLimit);
    });
    selected.queue = result.then(() => undefined, () => undefined);
    return await result;
  };
  readSnapshot.readHeads = readHeads;
  return readSnapshot;
}

/** Relative stage times only. Keep each record within the diagnostic limit of twelve counters. */
function startupStageTimer() {
  const start = performance.now();
  let previous = start;
  const counters: Record<string, number> = {};
  return {
    counters,
    elapsed: () => Math.round(performance.now() - start),
    mark(name: string) {
      const end = performance.now();
      counters[name] = Math.round(end - previous);
      previous = end;
    },
  };
}

/** A composition-level macrotask checkpoint; unlike a resolved promise this admits I/O. */
async function yieldSnapshotPage(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

/** Fold canonical state without traversing historical public activity; read its bounded tail separately. */
async function refreshProjectSnapshotState(
  state: ProjectSnapshotFoldState,
  events: Pick<EventStorePort, "readProjectFeed"> & Partial<Pick<EventStorePort, "readProjectFeedTail">>,
  projectId: string,
  pageLimit: number,
  activityCapacity: number,
  retainChannelHistory: boolean,
  retainActivity: boolean,
  yieldPage: () => Promise<void>,
): Promise<void> {
  // Full stores provide filtered tail reads. Narrow legacy adaptor inputs without
  // a tail retain their original feed contract, never silently losing activity.
  const splitActivity = events.readProjectFeedTail !== undefined;
  if (state.channelBackfill !== undefined) {
    // Recovery deliberately discards chat. Rebuild only that stream through
    // the copied cursor. The common forward read below owns later arrivals.
    const boundary = Number(state.channelBackfill);
    state.channelHistories.clear();
    let cursor: string | undefined;
    for (;;) {
      const page = await events.readProjectFeed({ tenantId: TENANT_ID, projectId, aggregateType: "work_item_channel",
        ...(cursor === undefined ? {} : { after: cursor }), limit: pageLimit });
      for (const event of page.events) {
        if (event.aggregate.type === "work_item_channel" && Number(event.projectFeed?.position) <= boundary) {
          foldProjectSnapshotEvent(state, event);
        }
      }
      await yieldPage();
      if (page.events.length < pageLimit || Number(page.nextAfter) >= boundary) break;
      if (!page.nextAfter || Number(page.nextAfter) <= Number(cursor ?? 0)) throw new Error("PROJECT_SNAPSHOT_FEED_CURSOR_INVALID");
      cursor = page.nextAfter;
    }
    delete state.channelBackfill;
  }
  let after = state.nextAfter;
  while (true) {
    const page = await events.readProjectFeed({
      tenantId: TENANT_ID,
      projectId,
      ...(splitActivity || !retainActivity ? { excludeAggregateType: AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE } : {}),
      ...(after === undefined ? {} : { after }),
      limit: pageLimit,
    });
    for (const event of page.events) {
      if (!retainChannelHistory && event.aggregate.type === "work_item_channel") continue;
      if (!retainActivity && event.aggregate.type === AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE) continue;
      foldProjectSnapshotEvent(state, event);
    }
    if (state.activity.length > activityCapacity) {
      state.activity = state.activity.slice(-activityCapacity);
      state.activityTruncated = true;
    }
    if (page.nextAfter !== undefined) state.nextAfter = page.nextAfter;
    await yieldPage();
    if (page.events.length < pageLimit) break;
    if (page.nextAfter === undefined || page.nextAfter === after) {
      throw new Error("PROJECT_SNAPSHOT_FEED_CURSOR_INVALID");
    }
    after = page.nextAfter;
  }
  if (!retainActivity || !splitActivity || state.nextAfter === undefined) return;
  const widen = state.activityTruncated && state.activity.length < activityCapacity;
  if (!widen && state.activityAfter === state.nextAfter) return;
  const boundary = state.nextAfter;
  if (state.activityAfter === undefined || widen) {
    await refreshSnapshotActivityTail(state, events as Pick<EventStorePort, "readProjectFeedTail">,
      projectId, boundary, pageLimit, activityCapacity, yieldPage);
  } else {
    const added: CommittedDomainEvent[] = [];
    after = state.activityAfter;
    while (true) {
      const limit = Math.min(pageLimit, activityCapacity + 1 - added.length);
      const page = await events.readProjectFeed({ tenantId: TENANT_ID, projectId,
        aggregateType: AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE, after, limit });
      // This query can observe a later head. Never publish activity beyond the
      // canonical cursor; those rows are read again on the next snapshot.
      for (const event of page.events) {
        if (Number(event.projectFeed?.position) <= Number(boundary)) added.push(event);
      }
      await yieldPage();
      if (added.length > activityCapacity) {
        await refreshSnapshotActivityTail(state, events as Pick<EventStorePort, "readProjectFeedTail">,
          projectId, boundary, pageLimit, activityCapacity, yieldPage);
        state.activityAfter = boundary;
        return;
      }
      if (page.events.length < limit || Number(page.nextAfter) >= Number(boundary)) break;
      if (page.nextAfter === undefined || page.nextAfter === after) throw new Error("PROJECT_SNAPSHOT_FEED_CURSOR_INVALID");
      after = page.nextAfter;
    }
    const combined = [...state.activity, ...added];
    if (combined.length > activityCapacity) state.activityTruncated = true;
    state.activity = combined.slice(-activityCapacity);
  }
  state.activityAfter = boundary;
}

/** Read capacity plus one truncation witness, pinned to the canonical state boundary. */
async function refreshSnapshotActivityTail(
  state: ProjectSnapshotFoldState,
  events: Pick<EventStorePort, "readProjectFeedTail">,
  projectId: string,
  boundary: string,
  pageLimit: number,
  activityCapacity: number,
  yieldPage: () => Promise<void>,
): Promise<void> {
  let before = Number(boundary) < Number.MAX_SAFE_INTEGER ? String(Number(boundary) + 1) : undefined;
  let retained: CommittedDomainEvent[] = [];
  while (retained.length <= activityCapacity) {
    const limit = Math.min(pageLimit, activityCapacity + 1 - retained.length);
    const page = await events.readProjectFeedTail({ tenantId: TENANT_ID, projectId,
      aggregateType: AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE, ...(before === undefined ? {} : { before }), limit });
    retained = [...page.events, ...retained];
    await yieldPage();
    if (page.events.length < limit || retained.length > activityCapacity) break;
    const oldest = page.events[0]?.projectFeed?.position;
    if (oldest === undefined || oldest === before) throw new Error("PROJECT_SNAPSHOT_FEED_CURSOR_INVALID");
    before = oldest;
  }
  state.activityTruncated = retained.length > activityCapacity;
  state.activity = retained.slice(-activityCapacity);
}

/** Keep channel checkpoints/deltas, latest aggregate state and necessary assignment/Iteration history, with activity retained separately. */
function foldProjectSnapshotEvent(
  state: ProjectSnapshotFoldState,
  event: CommittedDomainEvent,
): void {
  if (event.aggregate.type === "work_item_channel") {
    if (isChannelCheckpointEvent(event)) {
      state.channelHistories.set(event.aggregate.id, [event]);
      return;
    }
    if (isChannelDeltaEvent(event)) {
      const history = state.channelHistories.get(event.aggregate.id);
      if (history === undefined) {
        throw new Error("PROJECT_SNAPSHOT_CHANNEL_CHECKPOINT_MISSING");
      }
      history.push(event);
      return;
    }
    throw new Error("PROJECT_SNAPSHOT_CHANNEL_EVENT_INVALID");
  }
  if (event.aggregate.type === AGENT_PUBLIC_ACTIVITY_AGGREGATE_TYPE) {
    state.activity.push(event);
    return;
  }
  const key = `${event.aggregate.type}\0${event.aggregate.id}`;
  state.latest.set(key, event);
  if (event.aggregate.type === "workItem" && event.payload["type"] === "orchestra.work-item.transitioned.v1") {
    const lifecycle = (event.payload["state"] as { readonly lifecycle?: unknown } | undefined)?.lifecycle;
    if (typeof lifecycle === "string" && state.workItemStates.get(event.aggregate.id)?.lifecycle !== lifecycle) {
      state.workItemStates.set(event.aggregate.id, { lifecycle, since: event.occurredAt });
    }
  }
  const workActivity = workItemActivityObservation(event);
  if (workActivity !== undefined) {
    state.workItemActivity.push(workActivity);
    if (state.workItemActivity.length > 32) {
      state.workItemActivity = state.workItemActivity.slice(-32);
      state.workItemActivityTruncated = true;
    }
  }
  if (event.aggregate.type === "workItem" && event.payload["action"] === "create") {
    const candidate = event.payload["state"];
    if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)
      && (candidate as JsonObject)["kind"] === "epic") state.iterationCreations.set(event.aggregate.id, event);
  }
  if (
    event.aggregate.type === "workItem"
    && typeof event.payload["action"] === "string"
    && ["assign", "claim", "handover"].includes(event.payload["action"])
  ) {
    state.latestAssignments.set(event.aggregate.id, event);
  }
}

/** Deduplicate retained state events and combine them with the requested activity tail in project-feed order. */
function snapshotEventPage(
  state: ProjectSnapshotFoldState,
  activityLimit: number,
): ProjectSnapshotEventPage {
  const retained = new Map<string, CommittedDomainEvent>();
  for (const event of state.latest.values()) retained.set(event.id, event);
  for (const event of state.iterationCreations.values()) retained.set(event.id, event);
  for (const event of state.latestAssignments.values()) retained.set(event.id, event);
  for (const history of state.channelHistories.values()) {
    for (const event of history) retained.set(event.id, event);
  }
  const activity = state.activity.slice(-activityLimit);
  return {
    events: [...retained.values(), ...activity].sort(
      (left, right) =>
        Number(left.projectFeed?.position ?? 0) -
        Number(right.projectFeed?.position ?? 0),
    ),
    ...(state.nextAfter === undefined ? {} : { nextAfter: state.nextAfter }),
    activityTruncated:
      state.activityTruncated || state.activity.length > activityLimit,
    workItemActivity: [...state.workItemActivity],
    workItemActivityTruncated: state.workItemActivityTruncated,
    workItemStateSince: Object.fromEntries([...state.workItemStates].map(([id, { since }]) => [id, since])),
  };
}

/** Estimate serialized candidate cost at four characters per token, including identity/trust metadata and a minimum per candidate. */
function exactContextCandidateTokens(
  candidates: readonly ContextCandidate[],
): number {
  return Math.max(1, candidates.reduce((total, candidate) =>
    total + Math.max(1, Math.ceil(canonicalize({
      content: candidate.content,
      epistemicState: candidate.epistemicState,
      recordId: candidate.recordId,
      version: candidate.version,
      ...(candidate.trust === undefined ? {} : { trust: candidate.trust }),
      ...(candidate.itemKind === undefined ? {} : { itemKind: candidate.itemKind }),
    }).length / 4)), 0));
}

/** Choose a fixed presentation label from the typed consultant update kind. */
function agentUpdateLabel(
  kind: "progress" | "blocked" | "question" | "proposal" | "submission",
): string {
  switch (kind) {
    case "progress":
      return "Progress";
    case "blocked":
      return "Blocked";
    case "question":
      return "Question for Agent";
    case "proposal":
      return "Follow-up proposal for Agent";
    case "submission":
      return "Candidate result submitted";
  }
}

/** Prefix an ordinary Manager reply with exact addressed consultant names; status answers require their authoritative projection path. */
export function managerResponseContent(
  project: RegisteredProject,
  decision: ManagerTurnDecision,
): string {
  if (decision.kind === "statusAnswer") {
    throw new Error("MANAGER_STATUS_ANSWER_REQUIRES_PROJECTION");
  }
  const responses = decision.consultantResponses ?? [];
  if (responses.length === 0) return decision.reply;
  const names = [...new Set(responses.flatMap(({ agentId }) => {
    if (project.team.manager?.id === agentId) return [];
    const consultant = resolveSubagent(project.team, agentId);
    if (consultant === undefined) {
      throw new Error("MANAGER_CONSULTANT_RESPONSE_AGENT_NOT_FOUND");
    }
    return [consultant.name];
  }))];
  const address = names.map((name) => `@${name}`).join(" ");
  return address.length === 0 ? decision.reply : `${address} ${decision.reply}`;
}

/** Render the authored consultation recommendation, findings, risks, questions and dissent for chat, retaining its response ID. */
function consultationResponseMessage(response: ConsultationResponse): string {
  const sections = [
    `Consultation response: @agent ${response.recommendation}`,
    response.findings.length === 0
      ? undefined
      : `Findings:\n${response.findings.map(({ key, statement }) => `- ${key}: ${statement}`).join("\n")}`,
    response.risks.length === 0
      ? undefined
      : `Risks:\n${response.risks.map(({ key, statement }) => `- ${key}: ${statement}`).join("\n")}`,
    response.openQuestions.length === 0
      ? undefined
      : `Open questions:\n${response.openQuestions.map(({ key, statement }) => `- ${key}: ${statement}`).join("\n")}`,
    response.dissent === undefined
      ? undefined
      : `Material dissent: ${response.dissent.position}\nRationale: ${response.dissent.rationale}`,
    `Response ID: ${response.responseId}`,
  ];
  return sections.filter((section): section is string => section !== undefined).join("\n\n");
}

/** Use the classified execution cause, mapping only an unclassified failure to the generic consultation-runtime code. */
function consultationFailureReason(error: unknown): string {
  const reason = safeReasonCode(error);
  return reason === "EXECUTION_FAILURE_UNCLASSIFIED"
    ? "CONSULTATION_RUNTIME_FAILED"
    : reason;
}

/** Wrap the authored summary with a typed notification label and escaped Task identifiers for project chat. */
export function agentUpdateMessage(input: {
  readonly kind:
    | "progress"
    | "blocked"
    | "question"
    | "proposal"
    | "submission";
  readonly summary: string;
  readonly workItemKey: string;
  readonly workItemId: string;
}): string {
  // UI-121/157: only the typed notification selects this fixed presentation
  // wrapper. The authored summary and separately persisted authority stay intact.
  return `${agentUpdateLabel(input.kind)}: @agent\n---\n\n${input.summary}\n\n` +
    `---\n\n**Task:** ${taskReportCode(input.workItemKey)}\n\n` +
    `**Task ID:** ${taskReportCode(input.workItemId)}`;
}

/** Choose a Markdown code-span delimiter longer than any backtick run in the stored identifier. */
function taskReportCode(value: string): string {
  // A stored identifier cannot terminate its code span and supply Markdown.
  const fence = "`".repeat(Math.max(1, ...[...value.matchAll(/`+/gu)].map(([run]) => run.length + 1)));
  return `${fence} ${value} ${fence}`;
}

/** Keep a valid bounded source-derived provisional ID, hashing source IDs that exceed the presentation contract. */
export function managerActivityProvisionalId(sourceMessageId: string): string {
  const candidate = `manager-turn:${sourceMessageId}`;
  return candidate.length <= 128 &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(candidate)
    ? candidate
    : `manager-turn:${createHash("sha256")
        .update(sourceMessageId, "utf8")
        .digest("hex")}`;
}

/** Bind failure-attention identity to the source, reason and correction count so distinct repair outcomes remain distinguishable. */
/** ADR-373: waits before starting a requested project again after its start failed; the last repeats. */
const PROJECT_ACTIVATION_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const;

/** ADR-344: how long accept_work waits for checks already running, well within an agent's tool call timeout. */
const ACCEPT_CHECK_WAIT_MS = 45_000;

/** ADR-373: tell the Agent a Task can never start on its own, and what it can do about it. */
function taskDependencyEndedNotice(dependencyIds: readonly string[]): string {
  const named = dependencyIds.slice(0, 8).join(", ");
  return `This Task cannot start: ${dependencyIds.length === 1 ? "the Task it depends on" : "Tasks it depends on"} (${named}) ended without completing. `
    + "restart_work that Task to redo it (this one then waits for the new copy), restart_work this Task to file it again without it, or stop_work this one. Otherwise tell the user.";
}

/** ADR-343: each Task's request, by Task id, for the Changes cards. */
function taskRequests(items: readonly { readonly id: string; readonly level: string; readonly request?: { readonly requestId: string } }[]):
  ReadonlyMap<string, string> {
  return new Map(items.flatMap((item) => item.level === "task" && item.request !== undefined ? [[item.id, item.request.requestId] as const] : []));
}

function managerTurnFailureAttentionSourceId(input: {
  readonly projectId: string;
  readonly priorSourceId: string;
  readonly reasonCode: string;
  readonly correctionAttemptsUsed: number;
  readonly failureDetail?: string;
}): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([
      input.projectId,
      input.priorSourceId,
      input.reasonCode,
      input.correctionAttemptsUsed,
      input.failureDetail ?? null,
    ]), "utf8")
    .digest("hex")
    .slice(0, 32);
  return `manager-turn-failure:${input.correctionAttemptsUsed}:${digest}`;
}

/** Prefer typed failure metadata, then inspect at most eight error causes for bounded known codes; unknown failures do not imply retry permission. */
export function safeReasonCode(error: unknown): string {
  const typed = executionFailureOf(error);
  if (typed !== undefined) return executionFailureReason(typed);
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (
      (current instanceof ChannelInvariantError &&
        current.message === "version mismatch") ||
      (current instanceof CollaborationServiceError &&
        current.message === "versionConflict")
    ) {
      return "CHANNEL_VERSION_CONFLICT";
    }
    if (
      (current instanceof WorkItemConflictError ||
        current instanceof WorkItemGateError) &&
      current.reasonCode !== undefined &&
      /^[A-Z][A-Z0-9_]{2,63}$/u.test(current.reasonCode)
    ) {
      return current.reasonCode;
    }
    const processCode = processFailureReasonCode(current);
    if (processCode !== undefined) return processCode;
    // The historical executor code is 65 characters; preserve its cause within
    // the 64-character diagnostic contract rather than dropping the record.
    if (current.message === "LOCAL_CODING_EXECUTION_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR") {
      return "LOCAL_CODING_TERMINAL_NOTIFICATION_MISSING_AFTER_REPAIR";
    }
    if (/^[A-Z][A-Z0-9_]{2,63}$/u.test(current.message)) {
      return current.message;
    }
    current = current.cause;
  }
  // Unknown cause is not evidence of transport loss or permission to retry.
  return "EXECUTION_FAILURE_UNCLASSIFIED";
}

/** Translate missing executable, access denial and invalid process-argument errors into stable runtime causes. */
function processFailureReasonCode(error: Error): string | undefined {

  const code = (error as Error & { readonly code?: unknown }).code;
  if (code === "ENOENT") return "RUNTIME_EXECUTABLE_NOT_FOUND";
  if (code === "EACCES") return "RUNTIME_EXECUTABLE_ACCESS_DENIED";
  if (code === "EINVAL") return "RUNTIME_PROCESS_ARGUMENT_INVALID";
  return undefined;
}

/** Write private JSON to an exclusive temporary file and rename it over the target; this helper does not fsync or create its parent. */
async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** Restore the 32-byte cursor key or create it only when absent; malformed existing keys are not silently replaced. */
async function loadOrCreateCursorKey(dataRoot: string): Promise<Buffer> {
  const path = join(dataRoot, "cursor-key.json");
  try {
    const stored = JSON.parse(await readFile(path, "utf8")) as {
      readonly version?: unknown;
      readonly key?: unknown;
    };
    if (
      stored.version !== "local-1" ||
      typeof stored.key !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(stored.key)
    ) {
      throw new Error("SIDECAR_CURSOR_KEY_INVALID");
    }
    const decoded = Buffer.from(stored.key, "base64url");
    if (decoded.length !== 32) throw new Error("SIDECAR_CURSOR_KEY_INVALID");
    return decoded;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      const created = randomBytes(32);
      await atomicWriteJson(path, {
        version: "local-1",
        key: created.toString("base64url"),
      });
      return created;
    }
    throw error;
  }
}

/** Restore Ed25519 receipt-signing keys or persist a new pair when the key file is absent. */
async function loadOrCreateContextSigningKeys(
  dataRoot: string,
): Promise<{
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly keyId: string;
}> {
  const path = join(dataRoot, "context-signing-key.json");
  try {
    const stored = JSON.parse(await readFile(path, "utf8")) as {
      readonly version?: unknown;
      readonly privateKey?: unknown;
      readonly publicKey?: unknown;
    };
    if (
      stored.version !== "ed25519-v1" ||
      typeof stored.privateKey !== "string" ||
      typeof stored.publicKey !== "string"
    ) {
      throw new Error("SIDECAR_CONTEXT_SIGNING_KEY_INVALID");
    }
    return contextSigningKeyResult(
      createPrivateKey({
        key: Buffer.from(stored.privateKey, "base64url"),
        format: "der",
        type: "pkcs8",
      }),
      createPublicKey({
        key: Buffer.from(stored.publicKey, "base64url"),
        format: "der",
        type: "spki",
      }),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      const created = generateKeyPairSync("ed25519");
      await atomicWriteJson(path, {
        version: "ed25519-v1",
        privateKey: created.privateKey.export({
          format: "der",
          type: "pkcs8",
        }).toString("base64url"),
        publicKey: created.publicKey.export({
          format: "der",
          type: "spki",
        }).toString("base64url"),
      });
      return contextSigningKeyResult(
        created.privateKey,
        created.publicKey,
      );
    }
    throw error;
  }
}

/** Require Ed25519 key types and derive the context key ID from the public DER bytes. */
function contextSigningKeyResult(
  privateKey: KeyObject,
  publicKey: KeyObject,
): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly keyId: string;
} {
  if (
    privateKey.asymmetricKeyType !== "ed25519" ||
    publicKey.asymmetricKeyType !== "ed25519"
  ) {
    throw new Error("SIDECAR_CONTEXT_SIGNING_KEY_INVALID");
  }
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey,
    publicKey,
    keyId:
      `context-key:${createHash("sha256").update(publicDer).digest("hex").slice(0, 24)}`,
  };
}

/** Derive Lead assignment/grant generations from the registered Manager and project revision, retaining the welcome-project seed when unstaffed. */
function projectLeadAssignment(project: RegisteredProject) {
  const manager = project.team.manager;
  if (manager === undefined) {
    return project.id === PROJECT_ID ? PROJECT_LEAD_ASSIGNMENT : undefined;
  }
  const projectKey = safeDigest(project.id);
  const agentKey = safeDigest(manager.id);
  return {
    logicalAgentId: manager.id,
    assignmentId: `assignment:project-lead:${projectKey}:${agentKey}`,
    assignmentGeneration: project.revision,
    responsibilityAssignmentId:
      `responsibility:project-lead:${projectKey}:${agentKey}`,
    responsibilityGeneration: project.revision,
    roleVersion: `project-lead@${project.revision}`,
    grantGeneration: project.revision,
  };
}

/** Use registered agent names/roles where resolvable, otherwise derive a display-only fallback label. */
function registeredProjectAgentPresentation(
  project: RegisteredProject,
  agentId: string,
): {
  readonly displayName: string;
  readonly logicalRole: string;
} {
  const registered = registeredProjectAgent(project, agentId);
  if (registered !== undefined) {
    return {
      displayName: registered.name,
      logicalRole: registered.role,
    };
  }

  const label = agentId.startsWith("agent:")
    ? agentId.slice("agent:".length).replaceAll("-", " ")
    : "Agent";
  return {
    displayName: label.replace(/\b\p{L}/gu, (letter) =>
      letter.toUpperCase()
    ),
    logicalRole: label,
  };
}

/** Resolve roster identities and historical role aliases, excluding internal authors; ambiguous aliases use a sole consultant only when one exists. */
function registeredProjectAgent(
  project: RegisteredProject,
  agentId: string,
): RegisteredProject["team"]["consultants"][number] | undefined {
  if (isInternalProjectRoomAuthor(agentId)) return undefined;

  const manager = project.team.manager;
  if (
    manager !== undefined &&
    (agentId === manager.id || agentId === "agent:project-lead")
  ) {
    return manager;
  }

  const exact = resolveSubagent(project.team, agentId);
  if (exact !== undefined) {
    return exact;
  }

  const roleKeywords =
    agentId === "agent:developer"
      ? ["software", "engineer", "developer"]
      : agentId === "agent:quality"
        ? ["quality", "test", "qa"]
        : agentId === "agent:independent-reviewer"
          ? ["review", "auditor"]
          : agentId === "agent:ux"
            ? ["ux", "design"]
            : agentId === "agent:researcher"
              ? ["research"]
              : agentId === "agent:evidence-verifier"
                ? ["evidence", "verification", "verify"]
                : [];
  const roleMatches = project.team.consultants.filter(({ role }) => {
    const normalized = role.toLowerCase();
    return roleKeywords.some((keyword) => normalized.includes(keyword));
  });
  const consultant =
    roleMatches.length === 1
      ? roleMatches[0]
      : project.team.consultants.length === 1
        ? project.team.consultants[0]
        : undefined;
  return consultant;
}

/** Attach runtime/model attribution only when both values are configured. */
function agentRuntimeAttribution(
  agent:
    | {
        readonly runtimeKind?:
          | "codex-cli"
          | "claude-code-cli"
          | "github-copilot-cli"
          | "gemini-cli"
          | "qwen-code-cli"
          | "grok-build-cli"
          | "muse-code-cli"
          | "openrouter-api" | "custom-api"
          | "nvidia-kimi-api"
          | "ollama-local";
        readonly configuredModel?: string;
      }
    | undefined,
): { readonly agentAttribution?: ChannelAgentAttribution } {
  const configuredModel = agent?.configuredModel?.trim();
  if (
    agent?.runtimeKind === undefined
    || configuredModel === undefined
    || configuredModel.length === 0
  ) {
    return {};
  }
  return {
    agentAttribution: {
      runtimeKind: agent.runtimeKind,
      configuredModel,
    },
  };
}

/** Derive the Lead attempt coordinate from project revision, preserving the unstaffed welcome-project seed. */
function projectLeadAttemptId(project: RegisteredProject): string {
  return project.team.manager === undefined && project.id === PROJECT_ID
    ? PROJECT_LEAD_ATTEMPT_ID
    : `attempt:project-lead:${safeDigest(project.id)}:${project.revision}`;
}

/** Construct the local human authority envelope for project Lead staffing commands. */
function projectLeadHumanAuthority(projectId: string) {
  return {
    tenantId: TENANT_ID,
    projectId,
    actor: { kind: "user" as const, id: SUBJECT_ID },
    correlationId: `correlation-project-lead-${safeDigest(projectId)}`,
    classification: ["internal"],
    permissions: ["projectLead:staff"],
  };
}

/** Recognize recorded managed-execution policy pairs, including the retained Feature-level policy, without inferring eligibility from titles. */
function isManagedCodingActivation(state: WorkItemState): boolean {
  if (
    state.kind === "feature" &&
    state.readyPolicyVersionId === "ready:manager-authored-hierarchy-v1" &&
    state.donePolicyVersionId === "done:agent-owned-hierarchy-v1"
  ) {
    return true;
  }
  if (state.kind === "feature" || state.kind === "epic") return false;
  return (
    state.readyPolicyVersionId === "ready:manager-corrective-task-v1" &&
      state.donePolicyVersionId === "done:agent-owned-task-v1"
  ) || (
    state.readyPolicyVersionId === "ready:consultant-task-v1" &&
      state.donePolicyVersionId === "done:consultant-task-v1"
  );
}

/** Recognize bootstrap and Orchestra-internal authors separately from rostered agents. */
function isInternalProjectRoomAuthor(authorId: string): boolean {
  return authorId === PROJECT_ROOM_BOOTSTRAP_ACTOR_ID ||
    authorId.startsWith(INTERNAL_PROJECT_ROOM_AUTHOR_PREFIX);
}

/** Hash an identifier to a short storage/presentation coordinate. */
function safeDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 20);
}

/** Remove the rendezvous only when its stored instance ID still matches this process; missing or unreadable records are left alone. */
async function removeOwnedRendezvous(
  path: string,
  instanceId: string,
): Promise<void> {
  try {
    const current = JSON.parse(await readFile(path, "utf8")) as {
      readonly instanceId?: unknown;
    };
    if (current.instanceId === instanceId) {
      await rm(path, { force: true });
    }
  } catch {
    // A missing or replaced rendezvous is not ours to remove.
  }
}

/** Reject checkpoint text matching known credential, transcript or bulk-source patterns; this is a heuristic content filter. */
function unsafeWorkingSetContent(value: string):
  | { readonly status: "allowed" }
  | { readonly status: "rejected"; readonly reason: string } {
  const forbidden = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/u,
    /\bAKIA[0-9A-Z]{16}\b/u,
    /\bgh(?:[opsu]_[A-Za-z0-9]{30,}|p_[A-Za-z0-9_]{30,})\b/u,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/u,
    /\bAIza[0-9A-Za-z_-]{35}\b/u,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
    /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/u,
    /\b(?:pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}\b/u,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
    /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*\S+/iu,
    /\bBearer\s+[A-Za-z0-9._~+/-]+=*/u,
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/iu,
    /\b(?:system prompt|hidden reasoning|chain[- ]of[- ]thought|raw tool output|raw terminal output)\b/iu,
    /<\|(?:system|developer|assistant|user|im_start|im_end)[^>]*\|>/iu,
    /\[(?:\/)?INST\]|<<SYS>>|<\/SYS>/iu,
    /(?:^|\n)\s*(?:system|developer|assistant|user)\s*:\s+\S/imu,
    /["'](?:messages|tool_calls|finish_reason|provider_response)["']\s*:/iu,
    /(?:^|\n)\s*(?:Exit code:|Wall time:|Process exited with code|TAP version \d+)\s*/u,
  ];
  return forbidden.some((pattern) => pattern.test(value)) ||
      containsBulkSourceBody(value)
    ? { status: "rejected", reason: "restricted checkpoint content" }
    : { status: "allowed" };
}

/** Detect oversized code fences or long source-like text using bounded size, line-count and syntax-marker heuristics. */
function containsBulkSourceBody(value: string): boolean {
  const fencedBody = /```[^\r\n]*\r?\n([\s\S]*?)```/u.exec(value)?.[1];
  if (fencedBody !== undefined && fencedBody.length > 512) return true;
  if (value.length <= 1_024) return false;
  const lines = value.split(/\r?\n/u);
  if (lines.length > 64) return true;
  const sourceMarkers = value.match(
    /\b(?:import|export|class|function|interface|const|let|var|def|fn|struct|SELECT|CREATE TABLE)\b|=>|[{};]/gu,
  )?.length ?? 0;
  return sourceMarkers >= 12;
}

interface ProcessLease {
  release(): Promise<void>;
}

/** Acquire an exclusive sidecar lease, reclaiming an empty or no-longer-live recorded owner while preserving unreadable existing claims. */
async function acquireProcessLease(
  path: string,
  processId: number,
  instanceId: string,
): Promise<ProcessLease> {
  let handle: FileHandle;
  try {
    handle = await open(path, "wx", 0o600);
  } catch (error) {
    // Only "the lease already exists" is recoverable here. A permission, descriptor, or
    // directory failure says nothing about the owner's liveness, and treating it as a
    // stale lease would delete a live sidecar's claim on the same data root.
    if (errorCode(error) !== "EEXIST") throw error;
    const existing = await readProcessLease(path);
    // An unreadable-but-present lease is held, not stale: only a lease we can read and
    // whose owner is gone -- or an empty one from a crash between create and write --
    // may be reclaimed.
    if (existing === undefined && (await leaseBytes(path)) !== 0) {
      throw new Error("SIDECAR_ALREADY_RUNNING");
    }
    if (existing !== undefined && processAlive(existing.pid)) {
      throw new Error("SIDECAR_ALREADY_RUNNING");
    }
    await rm(path, { force: true });
    handle = await open(path, "wx", 0o600);
  }
  await handle.writeFile(JSON.stringify({ pid: processId, instanceId }), "utf8");
  await handle.sync();
  return {

    /** Close the lease handle and remove the file only if its instance ID still matches. */
    async release() {
      await handle.close();
      const existing = await readProcessLease(path);
      if (existing?.instanceId === instanceId) {
        await rm(path, { force: true });
      }
    },
  };
}

/** Read a string code from an unknown error-shaped object without coercion. */
function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error &&
      typeof (error as { readonly code: unknown }).code === "string"
    ? (error as { readonly code: string }).code
    : undefined;
}

/** Byte length of an existing lease, or -1 when it cannot be measured. */
async function leaseBytes(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

/** Read a positive PID and instance ID, returning undefined when the lease cannot be parsed or read. */
async function readProcessLease(
  path: string,
): Promise<{ readonly pid: number; readonly instanceId: string } | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as {
      readonly pid?: unknown;
      readonly instanceId?: unknown;
    };
    return Number.isSafeInteger(value.pid) &&
      (value.pid as number) > 0 &&
      typeof value.instanceId === "string"
      ? { pid: value.pid as number, instanceId: value.instanceId }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Probe PID existence with signal zero; this helper returns false for any probe error. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop count from a diagnostics port that tracks one (ADR-069 §5/§9).
 *
 * Structural rather than a cast: `OperationalDiagnosticsPort` deliberately does not require
 * this, because a fake sink in a test has nothing to drop. Widening the port would force
 * every implementation to carry a counter it does not need, so the capability is probed and
 * absence simply means "nothing known to be dropped".
 */
function droppedRecordCount(port: unknown): number {
  if (typeof port !== "object" || port === null) return 0;

  const candidate = (port as { droppedRecords?: unknown }).droppedRecords;
  if (typeof candidate !== "function") return 0;
  const value: unknown = candidate.call(port);
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

/** ADR-347: name the dashboard's busiest Tasks as Work shows them; a Task that cannot be read or belongs to another project stays unnamed. */
export function usageDashboardTaskTitles(
  projectId: string,
  read: (taskId: string) => Promise<{ readonly projectId: string; readonly titleRef: string } | undefined>,
): UsageTaskTitles {
  return async (taskIds) => {
    const titles = new Map<string, string>();
    await Promise.all(taskIds.map(async (taskId) => {
      const state = await read(taskId).catch(() => undefined);
      if (state?.projectId === projectId) titles.set(taskId, state.titleRef.replace(/^title:/u, ""));
    }));
    return titles;
  };
}

/** Build account/runtime facts without turning missing provider data into fabricated dashboard usage. Ollama semantics follow https://docs.ollama.com/api/usage and https://docs.ollama.com/api/generate. */
export async function readProviderAccounts(input: {
  readonly request: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly range: "24h" | "7d" | "30d" | "all";
  };
  readonly records: readonly UsageTelemetryRecord[];
  readonly registry: ProjectRegistryState;
  readonly accountService: ProviderAccountService;
  readonly openRouterUsage?: OpenRouterUsageClient;
  readonly now: string;
}): Promise<readonly UsageProviderAccount[] | undefined> {
  const project = input.registry.projects.find(({ id }) => id === input.request.projectId);
  if (project === undefined) return undefined;

  const accounts: UsageProviderAccount[] = [];
  const teamMembers = [project.team.manager, ...project.team.consultants];
  const openRouterProfileIds = [...new Set(
    teamMembers
      .filter((member) => member?.runtimeKind === "openrouter-api" && member.providerProfileId !== undefined)
      .map((member) => member!.providerProfileId!),
  )];

  for (const providerProfileId of openRouterProfileIds) {
    let binding: Awaited<ReturnType<ProviderAccountService["executionCredentialBinding"]>>;
    try {
      binding = await input.accountService.executionCredentialBinding(
        { providerProfileId, runtimeKind: "openrouter-api" },
        { tenantId: input.request.tenantId, subjectId: SUBJECT_ID },
      );
    } catch (error) {
      accounts.push(openRouterUnavailableAccount(providerUsageErrorCode(error)));
      continue;
    }
    if (binding === undefined) {
      accounts.push({
        provider: "openrouter",
        scope: "apiKey",
        status: "notConfigured",
        usageUsd: null,
        usagePeriod: null,
        limitUsd: null,
        remainingUsd: null,
        limitReset: null,
        source: "openrouter.ai/api/v1/key",
        updatedAt: null,
        detail: "OpenRouter API key is not configured or is not ready.",
      });
      continue;
    }
    if (input.openRouterUsage === undefined) {
      accounts.push(openRouterUnavailableAccount("OpenRouter usage reader unavailable."));
      continue;
    }
    try {
      accounts.push(await input.openRouterUsage.read({
        credential: binding,
        authority: {
          tenantId: input.request.tenantId,
          projectId: input.request.projectId,
          runId: `usage-dashboard:${input.request.projectId}`,
          attemptId: `usage-dashboard:${input.request.projectId}`,
          operationId: `usage-dashboard-${randomUUID()}`,
          dispatchFence: `usage-dashboard-${Date.now()}`,
        },
        range: input.request.range,
      }));
    } catch (error) {
      accounts.push(openRouterUnavailableAccount(providerUsageErrorCode(error)));
    }
  }

  const ollamaRecords = input.records.filter(({ provider }) => provider === "ollama");
  if (ollamaRecords.length > 0) {
    accounts.push({
      provider: "ollama",
      scope: "localRuntime",
      status: "available",
      usageUsd: "0.000000",
      usagePeriod: "observed",
      limitUsd: null,
      remainingUsd: null,
      limitReset: null,
      source: "local generation metrics",
      updatedAt: ollamaRecords.reduce((latest, record) => record.measuredAt > latest ? record.measuredAt : latest, ollamaRecords[0]!.measuredAt),
      detail: "Ollama has no account-wide usage endpoint; tokens and timing are from local generation responses.",
    });
  } else if (teamMembers.some((member) => member?.runtimeKind === "ollama-local")) {
    accounts.push({
      provider: "ollama",
      scope: "localRuntime",
      status: "unavailable",
      usageUsd: null,
      usagePeriod: "observed",
      limitUsd: null,
      remainingUsd: null,
      limitReset: null,
      source: "local generation metrics",
      updatedAt: null,
      detail: "No locally captured generation metrics are available in this range; Ollama has no account-wide usage endpoint.",
    });
  }

  return accounts.length === 0 ? undefined : accounts;
}

function openRouterUnavailableAccount(detail: string): UsageProviderAccount {
  return {
    provider: "openrouter",
    scope: "apiKey",
    status: "unavailable",
    usageUsd: null,
    usagePeriod: null,
    limitUsd: null,
    remainingUsd: null,
    limitReset: null,
    source: "openrouter.ai/api/v1/key",
    updatedAt: null,
    detail,
  };
}

/** Keep provider failures content-free while preserving a useful diagnostic code for the dashboard. */
function providerUsageErrorCode(error: unknown): string {
  const candidate = typeof error === "object" && error !== null && "code" in error
    ? (error as { readonly code?: unknown }).code
    : error instanceof Error
      ? error.message
      : undefined;
  return typeof candidate === "string" && /^[A-Z][A-Z0-9_]{0,96}$/u.test(candidate)
    ? candidate
    : "OPENROUTER_USAGE_UNAVAILABLE";
}

/**
 * ADR-389: what a subagent's design save replies: the design's summary, its citation, the links to screens it does not have yet and
 * (ADR-490) the words that will not read.
 */
function savedDesignReply(name: string, result: { readonly state: ProjectDesignState }): object {
  if (!hasProjectDesignDocument(result.state)) throw new ProjectDesignError("DESIGN_NOT_FOUND");
  const warnings = projectDesignWarnings(result.state.document);
  return { design: projectDesignSummary(result.state), cite: `Designs/${name}`, ...(warnings.length === 0 ? {} : { warnings }),
    next: `Check your screens with design_screenshot. To change one screen again, read the design and write it with baseRevision ${result.state.version}.` };
}
