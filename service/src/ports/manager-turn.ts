/** Defines Manager input snapshots, authored decisions and runtime readiness. Committed project facts and typed commands carry authority; conversational prose alone does not. */
import type {
  JsonObject,
  AgentDeliberationContract,
  ConsultationBounds,
  ConsultationRunState,
  ForecastScenario,
  ObservedStatusClaim,
  ProjectStatusView,
  ProjectJiraProjection,
  RequirementImpactAssessment,
  RequirementSetContent,
  RequirementSetState,
  PlanVersionState,
  RemoteTaskExecutionPlacement,
  TaskDesignSkill,
  TaskGitContract,
  ReviewTaskContract,
  WorkArtifactPolicy,
  WorkItemKind,
  WorkItemWaitKind,
} from "../domain/index.js";
import type {
  AgentWorkspaceInputAttachment,
  ProjectInputAttachmentReference,
} from "./project-input-attachment.js";
import type { DeliveryPreviewLifecycle } from "./delivery-preview.js";

/**
 * Stable structured-decision failures that the Project Lead can correct by
 * returning a fresh decision. Runtime failures use separate recovery policy.
 */
export const MANAGER_DECISION_FEEDBACK_REASON_CODES = [
  "MANAGER_TURN_DECISION_INVALID_JSON",
  "MANAGER_TURN_DECISION_INVALID",
  "MANAGER_TURN_REPLY_INVALID",
  "MANAGER_TURN_INTENT_INVALID",
  "MANAGER_TURN_ASSIGNMENTS_INVALID",
  "MANAGER_TURN_JIRA_ACTIONS_INVALID",
  "MANAGER_TURN_REVIEW_CONTRACT_INVALID",
  "MANAGER_TURN_REVIEW_AUTHORIZATION_INVALID",
  "MANAGER_TURN_REQUIREMENT_ACTIONS_INVALID",
  "MANAGER_TURN_CONSULTATION_ACTIONS_INVALID",
  "MANAGER_TURN_PLAN_ACTIONS_INVALID",
  "MANAGER_TURN_CONSULTANT_RESPONSES_INVALID",
  "MANAGER_MEMORY_WRITES_INVALID",
  "MANAGER_STATUS_ANSWER_INVALID",
] as const;

/** ADR-498: an element the human pointed at: its place in the page, its tag, and the words and label it shows. */
export interface PointedElementForAgent {
  readonly path: string;
  readonly tag: string;
  readonly text?: string;
  readonly label?: string;
}

/** Carries one committed human or agent message and any admitted input references. */
export interface ManagerTurnConversationMessage {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorKind: "human" | "agent";
  readonly content: string;
  /** ADR-323: the message a reply answers, such as the Agent's question, which fresh turns do not otherwise carry. */
  readonly replyTo?: { readonly messageId: string; readonly excerpt: string };
  /** ADR-360 step 2: the design the human had in view in Design mode when they wrote; ADR-498: and the element they pointed at. */
  readonly design?: { readonly cite: string; readonly revision: number; readonly screen: string; readonly block?: string;
    readonly element?: PointedElementForAgent };
  /** ADR-498: the running app's page the human had in view in the Preview, and the element they pointed at in it. */
  readonly preview?: { readonly page: string; readonly element: PointedElementForAgent };
  readonly attachments?: readonly (
    | ProjectInputAttachmentReference
    | AgentWorkspaceInputAttachment
  )[];
}

/** Projects an authored work update with evidence references and its commit time. */
export interface ManagerProjectUpdate {
  readonly authorId: string;
  readonly workItemId: string | null;
  readonly kind:
    | "progress"
    | "blocked"
    | "question"
    | "proposal"
    | "submission";
  readonly summary: string;
  readonly artifactRefs?: readonly string[];
  readonly checkRefs?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly risks?: readonly string[];
  /** Consultant-supplied question hint; the Project Lead remains the router. */
  readonly suggestedRespondent?: string;
  readonly committedAt: string;
}

/**
 * Redacted, observed Preview state supplied to the Project Manager.
 *
 * Capability URLs and raw logs stay behind their typed ports. The manager only
 * receives the lifecycle facts required to route publish/recovery/verification
 * work without guessing from conversation text (ADR-069/074).
 */
export interface ManagerDeliveryPreviewContext {
  readonly state: DeliveryPreviewLifecycle;
  readonly sessionGeneration: number;
  readonly descriptorKind?: "staticWeb" | "nodeWeb";
  readonly outputRevision?: string;
  readonly reasonCode?: string;
  readonly diagnosticId?: string;
}

/** Canonical Git coordinates only: never paths, remote URLs, or credentials. */
export interface ManagerProjectRepositoryContext {
  readonly setupInspection?: import("./project-git-workspace.js").ProjectWorkspaceInspection;
  readonly repositoryId: string;
  readonly repositoryGeneration: number;
  readonly integrationRef: string;
  readonly headCommit: string;
  /** Local-source observations and admission receipts, never implicit integration. */
  readonly upstream?: import("../domain/index.js").ProjectGitUpstreamSummary;
  readonly candidates: readonly {
    readonly candidateId: string;
    readonly workItemId: string;
    readonly agentId: string;
    readonly attemptId: string;
    readonly baseCommit: string;
    readonly commitSha: string;
    readonly treeSha: string;
    /** Actual branch at immutable submission; absent only in older contexts. */
    readonly branch?: string;
    /** Canonical seal time; legacy contexts may omit it. */
    readonly sealedAt?: string;
  }[];
  /** Startup projection metadata only. The canonical repository retrieval stays complete. */
  readonly candidateIndex?: {
    readonly totalCandidates: number;
    readonly omittedCandidates: number;
    readonly order: "sealedAtDescendingThenCandidateId";
    readonly fullSection: "projectRepository";
    readonly sourceHash: string;
  };
}

/** Scheduling hints from comparable closed Tasks, in milliseconds. No historical Task content. */
export interface TaskDurationHistory {
  readonly typicalMs: number;
  readonly matches: Readonly<Record<string, { readonly ms: number; readonly samples: number }>>;
}

/** Supplies current project projections, receipts and failures for Manager decisions, with explicit truncation state. */
export interface ManagerProjectContext {
  /** Context for reconciling follow-ups only. Mentioning a tool never authorizes its use. */
  readonly assetToolMention?: "Blender";
  /** Current human tool directions by asset. Recomputed from active room messages even on a new turn. */
  readonly creativeRequirements?: readonly import("../domain/index.js").CreativeRequirement[];
  /** The human's writing mentions a game or 3D topic. This never selects an engine. */
  readonly sceneBrief?: true;
  /** The latest saved project workflow preference, independent of tool permissions and approval decisions. */
  readonly journeyMode?: NonNullable<import("../domain/index.js").ChannelMessage["journeyMode"]>;
  /** Historical workspace origin and saved inputs from the same project snapshot. No Git or file reads. */
  readonly sourceAtSetup?: "empty" | "files" | "git";
  readonly inputCount?: number;
  /** Sections not loaded for this overview; their absence is not evidence of an empty project. */
  readonly deferredSections?: readonly ("requirements" | "plans" | "outputs" | "memory" | "repository")[];
  /** ADR-393: the Agent session this context is built for; the human session's overview carries the coordinator's facts, not its instructions. */
  readonly sessionKind?: "human" | "project";
  /** Automatic self-recovery delivery is bounded; explicit human direction remains available. */
  readonly recoveryNotifications?: readonly { readonly workItemId: string; readonly delivery: "wake" | "held";
    readonly automaticWakeupsUsed: number; readonly automaticWakeupLimit: number }[];
  /** Current reconciliation failures; exact command receipts remain retrievable. */
  readonly recoveryFailures?: readonly { readonly commandId: string; readonly reasonCode: string }[];
  readonly projectOutputs?: import("../domain/index.js").ProjectOutputContext;
  readonly projectRepository?: ManagerProjectRepositoryContext;
  readonly chatrooms?: readonly JsonObject[];
  readonly chatroomObservedAt?: string;
  readonly technicalCollaboration?: JsonObject;
  readonly truncated: boolean;
  readonly jira: ProjectJiraProjection;
  /** Current submitted Tasks under recorded Manager review policy; creator identity and retired team settings do not revoke the current Lead's authority. */
  readonly managerReviewWorkItemIds?: readonly string[];
  /** Completed Manager-authored initial plans; never reconstructed from chat. */
  readonly projectPlans: readonly ManagerProjectPlanContext[];
  /** Canonical immutable Requirement Set aggregates; never reconstructed from chat. */
  readonly requirementSets: readonly RequirementSetState[];
  /** Canonical immutable reviewable Plan Version aggregates. */
  readonly planVersions: readonly PlanVersionState[];
  /** Exact Manager-authored bounded consultations and their durable findings. */
  readonly consultations: readonly ConsultationRunState[];
  readonly materialUpdates: readonly ManagerProjectUpdate[];
  readonly commandReceipts: readonly ManagerCommandReceiptContext[];
  readonly consultantResponseFailures: readonly ManagerConsultantResponseFailureContext[];
  readonly managerTurnFailures: readonly ManagerTurnFailureContext[];
  readonly workActivationFailures: readonly ManagerWorkActivationFailureContext[];
  readonly outputFiles: readonly string[];
  readonly deliveryPreview: ManagerDeliveryPreviewContext;
  /** Current admitted project-local memory, selected mechanically from exact heads. */
  readonly projectMemory?: readonly ManagerProjectMemoryItem[];
  /** One evidence-bearing server boundary available to typed status answers (PM-107). */
  readonly statusView?: ProjectStatusView;
  /** Bounded prior answers retained as typed state, never reconstructed from chat prose. */
  readonly statusAnswers?: readonly ManagerProjectStatusAnswerContext[];
  /** ADR-276: this project's running subagent Task turns; queued Tasks wait for a free slot. */
  readonly subagentTurns?: { readonly limit: number; readonly running: number; readonly queued: readonly string[];
    /** Saved project activity and per-Task launch holds for advisory execution planning. */
    readonly planning?: { readonly active: boolean; readonly budget?: "open" | "reached" | "unknown"; readonly holds: Readonly<Record<string, string>>;
      readonly durations?: TaskDurationHistory | undefined };
    readonly attempts?: readonly import("./managed-work.js").ActiveAgentAttemptControl[];
    readonly progress?: Readonly<Record<string, { readonly kind: "projectSlot" | "localModel" | "resource" | "admitted"; readonly since: string }>> };
  /** ADR-344: the human's checks that run on every submitted result, and whether a failure holds its merge. */
  readonly projectChecks?: { readonly names: readonly string[]; readonly holdMerge: boolean };
  /** ADR-311: the project's shared plan, when it has one. */
  readonly projectPlan?: import("../domain/index.js").ProjectPlanState;
  /** ADR-315: the project's current diagrams, newest first; the Agent builds from them and reads each with diagram_read. */
  readonly projectDiagrams?: readonly import("../domain/index.js").ProjectDiagramState[];
  /** ADR-360: the project's current designs, newest first; the Agent designs them, and they say who saved each last. */
  readonly projectDesigns?: readonly import("../domain/index.js").ProjectDesignState[];
  /** ADR-316: the project's artifacts by type: how many of each, the newest few, and how to list, read and cite them. */
  readonly projectArtifacts?: {
    readonly counts: Readonly<Record<"input" | "design" | "research" | "asset" | "deliverable" | "evidence", number>>;
    readonly newest: readonly { readonly cite: string; readonly type: string; readonly title: string }[];
    readonly guidance: string;
  };
  /** ADR-279: pending join facts; every Task of each listed request has ended. */
  readonly settledRequests?: readonly {
    readonly sourceMessageId: string; readonly requestId?: string; readonly title?: string;
    readonly completedWorkItemIds: readonly string[]; readonly cancelledWorkItemIds: readonly string[];
    readonly otherWorkItemIds: readonly string[];
    /** ADR-385: this request was the fix of that request, so it gets no review of its own. */
    readonly fixOf?: string;
  }[];
  /** ADR-326: pending facts of Tasks that finished while their requests still work; the Agent keeps free subagent slots busy. */
  readonly finishedTasks?: readonly {
    readonly sourceMessageId: string; readonly requestId?: string; readonly title?: string;
    readonly finishedWorkItemIds: readonly string[];
  }[];
}

export interface ManagerProjectStatusAnswerContext {
  readonly messageId: string;
  readonly committedAt: string;
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly statusView: ProjectStatusView;
  readonly observedClaims: readonly ObservedStatusClaim[];
  readonly forecast?: ForecastScenario;
}

export interface ManagerProjectMemoryItem {
  readonly report?: import("./project-report-store.js").ProjectReportReference;
  readonly agentKey?: string;
  readonly recordId: string;
  readonly version: number;
  /** Exact authorship lane; Orchestra-observed facts are deterministic projections. */
  readonly origin: "orchestraObserved" | "agentRecorded" | "humanRecorded";
  readonly factKind: "project" | "requirementSet" | "plan" | "jira" | "communication" | "memoryRecord";
  /** Server-projected display label. Clients never derive one from record contents. */
  readonly title: string;
  readonly contentHash: string;
  readonly content: string;
  readonly provenance: {
    readonly sourceKind: "chatMessage" | "toolResult" | "humanEntry" | "derived";
    readonly sourceRef: string;
    readonly attemptId?: string;
    readonly contextManifestId?: string;
    readonly derivedFrom: readonly string[];
  };
  readonly governance: "accepted";
  readonly epistemic: "unverified" | "verified" | "disputed";
  readonly trust:
    | "trusted_instruction"
    | "authorized_data"
    | "untrusted_data"
    | "quarantined";
  readonly classification: string;
  readonly freshness: string;
}

/**
 * Bounded current-head projection supplied to a provider turn.
 *
 * Canonical aggregates retain their complete immutable histories. This shape
 * carries the current actionable content plus a bounded tail of historical
 * coordinates and exact drill-down routes. A fresh runtime can recover without
 * replaying chat or receiving every superseded artifact body (PM-108/121,
 * REQ-112).
 */
export interface ManagerContinuityRequirementSet {
  readonly id: string;
  readonly version: number;
  readonly headGeneration: number;
  readonly latestVersionId: string;
  readonly heads: readonly RequirementSetState["versions"][number][];
  readonly historyTotal: number;
  readonly historyOmitted: number;
  readonly history: readonly {
    readonly versionId: string;
    readonly ordinal: number;
    readonly contentHash: string;
    readonly parentVersionId?: string;
    readonly lifecycle?: RequirementSetState["standings"][number]["lifecycle"];
    readonly createdAt: string;
  }[];
  readonly acceptedHead?: RequirementSetState["acceptedHead"];
  readonly currentAcceptance?: RequirementSetState["acceptances"][number];
  readonly requirementsOutdatedPlanVersionIds: readonly string[];
  readonly dispatchHolds: readonly string[];
}

export interface ManagerContinuityPlanVersion {
  readonly id: string;
  readonly version: number;
  readonly latestVersionId: string;
  readonly heads: readonly PlanVersionState["versions"][number][];
  readonly historyTotal: number;
  readonly historyOmitted: number;
  readonly history: readonly {
    readonly versionId: string;
    readonly ordinal: number;
    readonly contentHash: string;
    readonly parentVersionId?: string;
    readonly requirementSetId: string;
    readonly requirementSetVersionId: string;
    readonly proposedAt: string;
  }[];
  readonly acceptedHead?: PlanVersionState["acceptedHead"];
}

export type TaskPredecessorRelation = "dependency" | "reviewSubject" | "sourceReview" | "fixToRecheck" | "requestFixSource";

/** Coordinates present even when the predecessor's detailed result cannot fit or is unavailable. */
export interface LinkedTaskHandoffItem extends JsonObject {
  readonly workItemId: string;
  readonly relation: TaskPredecessorRelation | "previousSubmission" | "projectHistory";
}

export interface ManagerProjectContinuityContext {
  /** Local, non-authoritative hints from the active prepared Task. Each file binds
   * every symbol, relative import and limitation marker to an exact revision. */
  readonly sourceKnowledge?: {
    readonly scope: "partial, untrusted source hints";
    /** Current coverage before prompt selection. Unverified saved rows never count. */
    readonly eligibleFiles?: number;
    readonly observedFiles?: number;
    readonly modules: readonly {
      readonly path: string;
      readonly digest: string;
      readonly imports?: readonly { readonly line: number; readonly target: string }[];
      readonly featureSymbols?: readonly { readonly line: number; readonly name: string }[];
      readonly limitations?: readonly { readonly line: number; readonly marker: string; readonly afterSymbol?: string }[];
    }[];
  };
  readonly acceptedPlanContext?: {
    readonly version: number;
    readonly stageId: string;
    readonly guardrails: readonly string[];
    readonly prerequisites: readonly { readonly id: string; readonly title: string; readonly at: string;
      readonly choice?: string; readonly note?: string; readonly byDefault?: true }[];
  };
  /** Explicit predecessors first, then relevant historical results. History adds no dependency or read grant. */
  readonly linkedTaskHandoff?: {
    readonly items: readonly LinkedTaskHandoffItem[];
    readonly omittedTasks: number;
    readonly detailsTool: "get_related_work" | "get_current_task_context";
  };
  readonly projectRepository?: ManagerProjectRepositoryContext;
  readonly contextForm?: "workingSet";
  readonly retrieval?: {
    readonly sourceKind: "projectContext";
    readonly canonicalObjectIdPattern: string;
    readonly instructions: string;
  };
  readonly chatrooms?: readonly JsonObject[];
  readonly chatroomObservedAt?: string;
  readonly technicalCollaboration?: JsonObject;
  readonly schemaVersion: "project-continuity-v1";
  readonly compilerVersion: "project-continuity-compiler-v1";
  readonly asOfPosition: string;
  readonly truncated: boolean;
  readonly coveredSourceHash: string;
  readonly canonicalPayloadHash: string;
  readonly omitted: {
    readonly requirementVersionBodies: number;
    readonly requirementHistoryCoordinates: number;
    readonly planVersionBodies: number;
    readonly planHistoryCoordinates: number;
    readonly completedConsultations: number;
    /** Material consultation bodies remain available through exact corpus retrieval. */
    readonly materialConsultations?: number;
    readonly legacyProjectPlans: number;
    readonly projectMemoryRecords?: number;
    /** Consultant index omits these retrievable Jira bodies and submissions. */
    readonly jiraItemBodies?: number;
    readonly jiraSubmissionBodies?: number;
  };
  /** Deterministic ADR-115/219 selection applied before memory enters a Task packet. */
  readonly projectMemorySelection?: {
    readonly policyVersion: "consultant-project-memory-recency-v1" | "project-memory-on-demand-v1" | "project-memory-relevant-v1";
    readonly recordLimit: number;
    readonly byteLimit: number;
    readonly availableRecords: number;
    readonly deliveredRecords: number;
    readonly omittedRecords: number;
    readonly deliveredBytes: number;
  };
  readonly fullArtifactRoutes: readonly string[];
  readonly jira: ProjectJiraProjection;
  readonly projectPlans: readonly ManagerProjectPlanContext[];
  readonly requirementSets: readonly ManagerContinuityRequirementSet[];
  readonly planVersions: readonly ManagerContinuityPlanVersion[];
  /** Typed bounded consultation results; raw provider/chat transcripts are absent. */
  readonly consultations: readonly ConsultationRunState[];
  readonly materialUpdates: readonly ManagerProjectUpdate[];
  readonly commandReceipts: readonly ManagerCommandReceiptContext[];
  readonly consultantResponseFailures: readonly ManagerConsultantResponseFailureContext[];
  readonly managerTurnFailures: readonly ManagerTurnFailureContext[];
  readonly workActivationFailures: readonly ManagerWorkActivationFailureContext[];
  readonly outputFiles: readonly string[];
  readonly deliveryPreview: ManagerDeliveryPreviewContext;
  readonly projectMemory: readonly ManagerProjectMemoryItem[];
  readonly statusView?: ProjectStatusView;
  readonly statusAnswers: readonly ManagerProjectStatusAnswerContext[];
}

export interface ManagerProjectRequirement {
  /** Stable Manager-authored coordinate referenced by assigned Features. */
  readonly clientRef: string;
  readonly text: string;
  readonly priority: "P0" | "P1" | "P2" | "P3" | "P4";
  readonly priorityRationale: string;
}

export interface ManagerProjectRequirements {
  readonly desiredOutcome: string;
  readonly requirements: readonly ManagerProjectRequirement[];
  readonly assumptions: readonly string[];
  readonly openQuestions: readonly string[];
}

/**
 * Project Lead-authored progressive requirement changes.
 *
 * Orchestra generates aggregate/version identities for create and revise. The
 * Lead copies aggregate versions and target identities from projectContext for
 * every mutation of an existing Requirement Set.
 */
export type ManagerRequirementAction =
  | {
      readonly clientRef: string;
      readonly action: "create";
      readonly content: RequirementSetContent;
    }
  | {
      readonly clientRef: string;
      readonly action: "revise";
      readonly requirementSetId: string;
      readonly expectedVersion: number;
      readonly parentVersionId: string;
      readonly content: RequirementSetContent;
      readonly impactAssessment?: RequirementImpactAssessment;
    }
  | {
      readonly clientRef: string;
      readonly action: "propose";
      readonly requirementSetId: string;
      readonly expectedVersion: number;
      readonly versionId: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "withdraw";
      readonly requirementSetId: string;
      readonly expectedVersion: number;
      readonly versionId: string;
      readonly reasonRef: string;
    };

export interface ManagerPlanContent {
  readonly templateKind: "softwareDelivery" | "research" | "managerAuthored";
  readonly templateVersion: string;
  readonly iterations: readonly {
    readonly clientRef: string;
    readonly title: string;
    readonly description: string;
  }[];
  readonly features: readonly {
    readonly clientRef: string;
    readonly iterationRef: string;
    readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
    readonly action: "work" | "publishPreview" | "verifyPreview";
    readonly designSkill?: TaskDesignSkill;
    readonly artifactPolicy?: WorkArtifactPolicy;
    readonly previewOperationBudget?: number;
    readonly githubOperations?: readonly import("../domain/index.js").GitHubWriteOperation[];
    /** Exact Lead-authored local-source capture command; no shell or integration grant. */
    readonly gitUpstreamRefresh?: import("../domain/index.js").ProjectGitUpstreamRefreshCommand;
    readonly title: string;
    readonly description: string;
    readonly agentId: string;
    readonly requirementRefs: readonly string[];
    readonly acceptanceCriterionRefs: readonly string[];
    readonly acceptanceCriteria: readonly string[];
    readonly evidenceRequirements: readonly string[];
    readonly stopCondition: string;
    readonly reviewTask?: ReviewTaskContract;
    readonly dependsOn?: readonly string[];
    /** Exact closed Feature replaced by this corrective Plan Feature (ADR-079). */
    readonly supersedesFeatureId?: string;
    readonly expectedArtifacts?: readonly string[];
    readonly riskRefs?: readonly string[];
    readonly git?: TaskGitContract;
    readonly remoteExecution?: RemoteTaskExecutionPlacement;
  }[];
  readonly assumptions: readonly string[];
  readonly openQuestions: readonly string[];
  readonly risks: readonly string[];
}

/** Project Lead-authored immutable plan proposal/revision commands. */
export type ManagerPlanAction =
  | {
      readonly clientRef: string;
      readonly action: "propose";
      readonly requirementSetId: string;
      readonly requirementSetVersionId: string;
      readonly expectedRequirementSetVersion: number;
      readonly content: ManagerPlanContent;
    }
  | {
      readonly clientRef: string;
      readonly action: "revise";
      readonly planId: string;
      readonly expectedVersion: number;
      readonly parentVersionId: string;
      readonly requirementSetId: string;
      readonly requirementSetVersionId: string;
      readonly expectedRequirementSetVersion: number;
      readonly content: ManagerPlanContent;
    }
  | {
      readonly clientRef: string;
      readonly action: "materialize";
      readonly planId: string;
      readonly planVersionId: string;
      readonly expectedVersion: number;
    };

export interface ManagerConsultationAction {
  readonly clientRef: string;
  /** startPlanningStudio is legacy receipt/parser vocabulary, rejected by ADR-154. */
  readonly action: "startConsultation" | "startPlanningStudio";
  readonly purpose: string;
  readonly question: string;
  readonly requirementSetId: string;
  readonly requirementSetVersionId: string;
  readonly planVersionId?: string;
  readonly templateKind: "softwareDelivery" | "research" | "managerAuthored";
  readonly requiredPerspectives: readonly string[];
  /** Exact Project Lead-selected roster members; Orchestra never fills this list. */
  readonly participants: readonly {
    readonly agentId: string;
    readonly perspectives: readonly string[];
  }[];
  readonly evidenceRequirements: readonly string[];
  readonly outputSchemaId: string;
  readonly evidenceSchemaId: string;
  readonly bounds: ConsultationBounds;
  readonly stopCondition: string;
  readonly independentResponses: true;
}

export interface ManagerProjectPlanContext {
  readonly sourceMessageId: string;
  readonly requirements: ManagerProjectRequirements;
  readonly iteration: {
    readonly title: string;
    readonly description: string;
  };
  readonly features: readonly ManagerFeatureAssignment[];
}

export interface ManagerTurnFailureContext {
  readonly sessionKind?: "human" | "project";
  readonly executionFailure?: ExecutionFailure;
  readonly attentionSourceId: string;
  readonly sourceMessageId: string;
  readonly reasonCode: string;
  /** Content-safe parser detail; never contains the rejected response. */
  readonly failureDetail?: string;
  /** Number of separately addressed correction turns already consumed. */
  readonly correctionAttemptsUsed?: number;
  /** ADR-373: automatic continuations of this wake-up scheduled so far. */
  readonly continuationAttemptsUsed?: number;
  /** ADR-373: when the turn continues on its own; absent once it waits for the human's Retry. */
  readonly continueAt?: string;
  /** ADR-379: the human waits on this wake-up. */
  readonly answersHuman?: true;
  readonly failedAt: string;
}

export interface ManagerWorkActivationFailureContext {
  readonly executionFailure?: ExecutionFailure;
  readonly attentionSourceId: string;
  readonly workItemId: string;
  readonly workItemVersion: number;
  readonly agentId: string;
  readonly reasonCode: string;
  readonly failedAt: string;
  /** ADR-374: the next recovery step for the failed Task while it is in progress. */
  readonly recovery?: import("../domain/index.js").TaskRecoveryStep;
}

export interface ManagerConsultantResponseFailureContext {
  readonly executionFailure?: ExecutionFailure;
  readonly stage: "delivery" | "continuation" | "settlement";
  readonly sourceMessageId: string;
  readonly clientRef: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly reasonCode: string;
}

export interface ManagerCommandReceiptContext {
  readonly decisionAuthority?: "human";
  readonly receiptId: string;
  readonly sourceId: string;
  readonly clientRef: string;
  readonly action:
    | ManagerJiraAction["action"]
    | "createTask"
    | "requirementCreate"
    | "requirementRevise"
    | "requirementPropose"
    | "requirementWithdraw"
    | "planPropose"
    | "planRevise"
    | "planMaterialize"
    | "consultationStart"
    | "planningStudioStart"
    | "humanDecision"
    | "outputPromote"
    | "humanQuestion"
    | "consultantResponse"
    | "memoryWrite";
  readonly workItemId: string;
  readonly status: "committed" | "rejected";
  readonly expectedVersion: number;
  readonly currentVersion?: number;
  readonly currentLifecycle?: string;
  readonly reasonCode?: string;
  /** Exact Project Lead-authored reason for the attempted command. */
  readonly reason: string;
  readonly committedAt: string;
}

/**
 * An explicit Project Manager response that requires another turn from an
 * already-assigned agent. The frozen field name is retained for compatibility;
 * its target may be a consultant or the Project Lead when that agent owns the
 * executable Task. The Jira Task remains the execution
 * authority; this record only addresses delivery of the committed manager
 * reply to the exact active owner (PM-123/124/125/127).
 */
export interface ManagerConsultantResponse {
  /** Stable within this manager decision for duplicate-free delivery. */
  readonly clientRef: string;
  readonly agentId: string;
  readonly workItemId: string;
  /** Exact Jira version inspected when the Project Manager authored the reply. */
  readonly expectedVersion: number;
}

/**
 * One Project Manager-authored Feature boundary plus its initial executable
 * Task contract. `agentId` is the Task's exact owner; Orchestra keeps the
 * Feature as Manager-owned structural scope and records the Task without
 * inventing fixed implementation/test/research slots.
 */
export interface ManagerFeatureAssignment {
  /** Reserve explicit review; ordinary owner submissions settle automatically. */
  readonly completion?: "ownerSubmission" | "managerReview";
  /** Stable within this decision and used for dependency references. */
  readonly clientRef: string;
  /** Exact Jira work kind selected by the Project Manager for the initial Task. */
  readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
  /**
   * Typed work capability the manager is assigning. `work` covers one bounded
   * same-owner outcome, including required sequential publication/self-checks;
   * the Preview-specific actions remain optional narrow assignments.
   */
  readonly action: "work" | "publishPreview" | "verifyPreview";
  readonly artifactPolicy?: WorkArtifactPolicy;
  readonly designSkill?: TaskDesignSkill;
  /** Only additional profiles explicitly requested as helpers by the human. */
  readonly helperProfileIds?: readonly string[];
  readonly reviewedAssets?: readonly import("../domain/index.js").ReviewedAssetBinding[];
  readonly previewOperationBudget?: number;
  readonly githubOperations?: readonly import("../domain/index.js").GitHubWriteOperation[];
  /** Exact Lead-authored local-source capture command; no shell or integration grant. */
  readonly gitUpstreamRefresh?: import("../domain/index.js").ProjectGitUpstreamRefreshCommand;
  readonly title: string;
  readonly description: string;
  readonly agentId: string;
  readonly acceptanceCriteria: readonly string[];
  /** Manager-authored requirement coordinates satisfied by this Task. */
  readonly requirementRefs: readonly string[];
  /** Manager-authored evidence the consultant must return before stopping. */
  readonly evidenceRequirements: readonly string[];
  /** Explicit boundary after which the consultant must stop or escalate. */
  readonly stopCondition: string;
  readonly reviewTask?: ReviewTaskContract;
  readonly dependsOn?: readonly string[];
  /** Exact existing same-project executable Task prerequisites, including prior Iterations. */
  readonly taskDependencyWorkItemIds?: readonly string[];
  /** Exact accepted Feature replaced by this corrective Feature (ADR-079). */
  readonly supersedesFeatureId?: string;
  readonly attachmentIds?: readonly string[];
  /** Exact Project Lead-selected remote placement; omitted for local execution. */
  readonly git?: TaskGitContract;
  readonly remoteExecution?: RemoteTaskExecutionPlacement;
  /** Exact bounded shared-discussion authority; never inferred by Orchestra. */
  readonly deliberation?: AgentDeliberationContract;
  /** ADR-354: this Task is a research run; only the human's /research command authors one today. */
  readonly research?: import("../domain/index.js").ResearchSpecification;
  /** ADR-311: the planned task of the request's plan phase that this assignment files. */
  readonly planTaskId?: string;
}

/**
 * A Project Manager-authored mutation of an existing Jira item.
 *
 * New work is filed as flat Tasks by projectWork/delegation (ADR-270); these
 * variants mutate existing items.
 * Orchestra validates these commands but never invents them (ADR-071/072/078).
 */
export type ManagerJiraAction =
  | {
      readonly clientRef: string;
      readonly action: "update";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly title?: string;
      readonly description?: string;
      readonly priority?: "P0" | "P1" | "P2" | "P3" | "P4";
      readonly taskAction?: "work" | "publishPreview" | "verifyPreview";
      readonly artifactPolicy?: WorkArtifactPolicy;
      readonly previewOperationBudget?: number;
      readonly githubOperations?: readonly import("../domain/index.js").GitHubWriteOperation[];
      /** Exact Lead-authored local-source capture command; no shell or integration grant. */
      readonly gitUpstreamRefresh?: import("../domain/index.js").ProjectGitUpstreamRefreshCommand;
      readonly acceptanceCriteria?: readonly string[];
      readonly evidenceRequirements?: readonly string[];
      readonly stopCondition?: string;
      readonly reason: string;
      readonly git?: TaskGitContract;
      readonly remoteExecution?: RemoteTaskExecutionPlacement;
    }
  | {
      readonly clientRef: string;
      readonly action: "assign";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly agentId: string;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      /**
       * Explicitly starts and addresses an already-assigned Jira Task.
       *
       * Project plans may assign dependent Tasks without starting them.
       * The Project Lead issues this command after observing that the exact
       * prerequisites it names are CLOSED; Orchestra validates and delivers
       * the command without deciding when downstream work should begin.
       */
      readonly action: "start";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly agentId: string;
      readonly taskAction: "work" | "publishPreview" | "verifyPreview";
      readonly artifactPolicy?: WorkArtifactPolicy;
      readonly previewOperationBudget?: number;
      readonly githubOperations?: readonly import("../domain/index.js").GitHubWriteOperation[];
      /** Exact Lead-authored local-source capture command; no shell or integration grant. */
      readonly gitUpstreamRefresh?: import("../domain/index.js").ProjectGitUpstreamRefreshCommand;
      readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
      readonly acceptanceCriteria: readonly string[];
      readonly evidenceRequirements: readonly string[];
      readonly stopCondition: string;
      readonly dependencyWorkItemIds: readonly string[];
      readonly reason: string;
      readonly git?: TaskGitContract;
      readonly remoteExecution?: RemoteTaskExecutionPlacement;
    }
  | {
      readonly clientRef: string;
      readonly action: "block";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly waitKind: Exclude<WorkItemWaitKind, "NONE">;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "clearBlock";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "link";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly targetWorkItemId: string;
      readonly relationshipKind:
        | "depends_on"
        | "blocks"
        | "relates_to"
        | "duplicates"
        | "produces_for"
        | "reviews"
        | "validates"
        | "supersedes";
      readonly hard: boolean;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "handover";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly agentId: string;
      /** Exact work mode the manager is handing to the named consultant. */
      readonly taskAction: "work" | "publishPreview" | "verifyPreview";
      readonly artifactPolicy?: WorkArtifactPolicy;
      readonly previewOperationBudget?: number;
      readonly githubOperations?: readonly import("../domain/index.js").GitHubWriteOperation[];
      /** Exact Lead-authored local-source capture command; no shell or integration grant. */
      readonly gitUpstreamRefresh?: import("../domain/index.js").ProjectGitUpstreamRefreshCommand;
      readonly kind: Exclude<WorkItemKind, "epic" | "feature">;
      /** Restated, self-contained acceptance criteria for the successor turn. */
      readonly acceptanceCriteria: readonly string[];
      readonly evidenceRequirements: readonly string[];
      readonly stopCondition: string;
      readonly reason: string;
      readonly git?: TaskGitContract;
      readonly remoteExecution?: RemoteTaskExecutionPlacement;
      /** ADR-319: the human's Allow ends the Task's takeover wait in the same handover. */
      readonly clearsTakeoverWait?: true;
    }
  | {
      /** ADR-319: the Task waits for the human to allow a fresh subagent from this profile to take it over. */
      readonly clientRef: string;
      readonly action: "requestTakeover";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly profileId: string;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "requestChanges";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly affectedCheckKeys: readonly string[];
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "reopen";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly target: "READY" | "IN_PROGRESS";
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "cancel";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly effectsReconciled: true;
      readonly reason: string;
    }
  | {
      readonly clientRef: string;
      readonly action: "close";
      readonly workItemId: string;
      readonly expectedVersion: number;
      readonly downstreamAcknowledged: true;
      readonly reason: string;
    };

export interface ManagerTurnRequest {
  readonly projectId: string;
  /** Separate retained conversations of the same Agent; omitted means the project coordinator. */
  readonly sessionKind?: "human" | "project";
  readonly sourceMessageId: string;
  /** Original human message for an asynchronously forwarded project turn with its own wake-up identity. */
  readonly sourceConversationMessageId?: string;
  /** Exact signed canonical context admitted for this provider turn (ADR-043). */
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly trigger:
    | "humanMessage"
    | "projectHandoff"
    | "replyReconciliation"
    | "consultantUpdate"
    | "commandReceipt"
    | "managerTurnFailure"
    | "reconciliation"
    | "requestSettled"
    | "taskSettled";
  /** ADR-377: the human waits on this turn: their message or decision, or a continuation of a turn one woke. */
  readonly answersHuman?: boolean;
  /** ADR-379: the human waits because their message was steered into an earlier run of this wake-up, which is not theirs. */
  readonly humanSteered?: boolean;
  /** A completed project reply to reconcile as data against the latest human conversation, without repeating project work. */
  readonly replyReconciliation?: {
    readonly rootSourceMessageId: string;
    readonly resultMessageId: string;
    readonly draftReply: string;
  };
  readonly conversation: readonly ManagerTurnConversationMessage[];
  /** Durable state as-of the committed project feed; never reconstructed from chat. */
  readonly projectContext: ManagerProjectContext;
  /** Exact bounded native MCP overview already bound into the context receipt. */
  readonly preparedMcpOverview?: string;
}

/**
 * Project-scoped communication readiness for the exact human-staffed roster.
 *
 * This is a mechanical runtime lifecycle observation only. It never selects an
 * agent, starts project work, or claims private model activity. The aggregate is
 * ready only after every configured roster agent has prepared its exact runtime.
 */
export interface ProjectAgentCommunicationReadiness {
  readonly agentId: string;
  readonly name: string;
  readonly role: "manager" | "consultant";
  readonly state: "starting" | "ready" | "failed";
  readonly observedAt: string;
  readonly reasonCode?: string;
}

export interface ManagerCommunicationReadiness {
  readonly state: "starting" | "ready" | "failed";
  readonly observedAt: string;
  readonly reasonCode?: string;
  readonly agents?: readonly ProjectAgentCommunicationReadiness[];
}

export interface ManagerStatusAnswerDecision {
  /** Server-rendered observed status and optional explicitly labeled forecast. */
  readonly kind: "statusAnswer";
  /** Structured-output sentinel; it is never rendered to the user. */
  readonly reply: "renderFromStatusProjection";
  readonly observedClaimKeys: readonly string[];
  readonly forecast?: ForecastScenario;
  readonly memoryWrites?: readonly ManagerMemoryWrite[];
  readonly consultantResponses?: undefined;
}

/** Exact Project Lead-authored project memory; Orchestra never derives this content. */
export interface ManagerMemoryWrite {
  readonly key: string;
  readonly content: string;
  readonly expectedHeadVersion?: number;
}

/** Returns the Manager's typed decision and authored reply; application handlers validate and commit its requested effects. */
export type ManagerTurnDecision =
  | ManagerStatusAnswerDecision
  | {
      readonly kind: "outputActions";
      readonly intent: string;
      readonly reply: string;
      readonly actions: readonly import("../domain/index.js").ProjectOutputPromotion[];
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
    }
  | {
      readonly kind: "conversation";
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
    }
  | {
      readonly kind: "projectWork";
      /** Manager-authored message committed before applying the command. */
      readonly intent: string;
      /** Manager-authored message committed only after the command succeeds. */
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
      /** Exact product facts authored by the Project Lead for this plan. */
      readonly requirements: ManagerProjectRequirements;
      readonly iteration: {
        readonly title: string;
        readonly description: string;
      };
      /** ADR-311: the plan phase this request is filed under; Tasks gain no field. */
      readonly stageId?: string;
      /** ADR-326: filed while the phase's round still had open Tasks, so it continues that round rather than starting another. */
      readonly continuesRound?: boolean;
      /** ADR-385: the request whose one review this request's single fix Task answers. */
      readonly fixOf?: string;
      readonly features: readonly ManagerFeatureAssignment[];
    }
  | {
      /** Manager-authored lifecycle changes to already committed Jira items. */
      readonly kind: "jiraActions";
      /** Manager-authored message committed before applying the commands. */
      readonly intent: string;
      /** Manager-authored message committed only after every command succeeds. */
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
      readonly actions: readonly ManagerJiraAction[];
    }
  | {
      /** Manager-authored progressive Requirement Set version changes. */
      readonly kind: "requirementActions";
      /** Manager-authored message committed before applying the commands. */
      readonly intent: string;
      /** Manager-authored message committed only after every command succeeds. */
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
      readonly actions: readonly ManagerRequirementAction[];
    }
  | {
      /** Exact Project Lead-authored bounded specialist consultations. */
      readonly kind: "consultationActions";
      readonly intent: string;
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
      readonly actions: readonly ManagerConsultationAction[];
    }
  | {
      /** Project Lead-authored Plan Version proposal or immutable revision. */
      readonly kind: "planActions";
      readonly intent: string;
      readonly reply: string;
      readonly memoryWrites?: readonly ManagerMemoryWrite[];
      readonly consultantResponses?: readonly ManagerConsultantResponse[];
      readonly actions: readonly ManagerPlanAction[];
    };

/**
 * The Project Manager is the intent authority for a user turn.
 *
 * The service does not infer task intent from keywords. It supplies committed
 * conversation context to the assigned manager runtime and validates the
 * manager's typed decision before either replying or opening project work.
 */
export interface ManagerTurnPort {
  /** Adapters without this capability retain the original single-conversation contract. */
  readonly supportsConcurrentSessions?: boolean;
  /**
   * Opens the Manager's human session without sending a provider prompt.
   * An explicit roster check also tests the selected subagent profiles.
   * Implementations may omit this when they do not own a persistent lifecycle.
   * With concurrent sessions, a failure of only the human session's conversation rejects with
   * {@link ManagerSessionPreparationError}; any other rejection is shared by both sessions (ADR-393).
   */
  prepare?(projectId: string, consultantIds?: readonly string[] | "roster"): Promise<void>;
  /** Explicit lifecycle checkpoint: observe only this project's selected installed runtimes, without model work. */
  refreshInstalledRuntimes?(projectId: string, agentId?: string, options?: { deferOtherProfiles: true }): Promise<void>;
  /** Latest content-free lifecycle observation for the exact project Manager. */
  observeReadiness?(
    projectId: string,
    sessionKind?: "human" | "project",
  ): ManagerCommunicationReadiness | undefined;
  /** Runs the addressed Manager turn and returns its decision for application validation. */
  decide(input: ManagerTurnRequest, observation?: { readonly onInputDelivered?: (sourceId: string, delivery: "prompt" | "steered",
    identity: { readonly agentId: string; readonly agentAttemptId: string }) => Promise<void> }): Promise<ManagerTurnDecision>;
}

/**
 * ADR-393: the human session's conversation failed to open while the runtime, model and provider both sessions share
 * stayed admitted. Project coordination does not wait on it; the original failure is the cause.
 */
export class ManagerSessionPreparationError extends Error {
  override readonly name = "ManagerSessionPreparationError";
  constructor(readonly reasonCode: string, cause?: unknown) {
    super(reasonCode, cause === undefined ? undefined : { cause });
  }
}
import type { ExecutionFailure } from "./execution-failure.js";
