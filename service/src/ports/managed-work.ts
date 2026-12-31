/** Defines exact-owner Task execution and continuation. Runtime assignment, committed attention, submitted evidence and ephemeral provider interruption have distinct contracts. */
import type {
  PlanVersionRecord,
  ProjectDesignTokens,
  ProjectEngineeringStandards,
  TaskReviewDigestDelivery,
  TaskWorkingSetContextBinding,
  TaskWorkingSetRehydratedProjection,
  WorkItemState,
  WorkItemExecutionContract,
  WorkItemKind,
  JsonObject,
} from "../domain/index.js";
import type {
  AgentWorkspaceInputAttachment,
  ProjectInputAttachmentReference,
} from "./project-input-attachment.js";
import type { ManagerProjectContinuityContext } from "./manager-turn.js";
import type { ExecutionFailure } from "./execution-failure.js";

/** Binds submitted evidence hashes and artifacts to the execution lineage and fence. */
export interface ManagedWorkSubmittedResult {
  readonly lineageId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly executorId: string;
  readonly fence: number;
  readonly effectiveIsolation: string;
  readonly subjectHash: string;
  readonly actionHash: string;
  readonly environmentFingerprint: string;
  readonly contentHash: string;
  readonly artifactRefs: readonly string[];
  readonly logArtifactRefs: readonly string[];
  /** Bounded provider-authored handoff text; never completion authority. */
  readonly summary?: string;
  readonly disposition?: "submission";
}

/** Reports a committed question or blocker with the Task context that actually authored it. */
export interface ManagedWorkAttentionResult {
  readonly lineageId: string;
  readonly agentId: string;
  readonly attemptId: string;
  readonly executorId: string;
  readonly fence: number;
  readonly disposition: "blocked" | "question";
  /** Bounded typed update already committed through the agent bridge. */
  readonly summary: string;
  /** Server-derived Task coordinate that actually authored the update. */
  readonly taskContext: ManagedWorkTaskContext;
}

/** Separates evidence submission from committed attention that pauses dependent work. */
export type ManagedWorkExecutionResult =
  | ManagedWorkSubmittedResult
  | ManagedWorkAttentionResult;

/** Exact Jira work kind authored by the Project Lead for an executable item. */
export type ManagedWorkKind = Exclude<WorkItemKind, "epic" | "feature">;

/** Adds the exact assigning agent, executable work kind and admitted inputs to the Task contract. */
export interface ManagerAuthoredTask extends WorkItemExecutionContract {
  readonly assignedByAgentId: string;
  readonly kind: ManagedWorkKind;
  readonly summary: string;
  readonly inputAttachments?: readonly ProjectInputAttachmentReference[];
}

/** Retains execution lineage and exact agent/attempt/executor custody for later dispatch or continuation. */
export type ManagedWorkAssignment = Pick<
  ManagedWorkExecutionResult,
  "lineageId" | "agentId" | "attemptId" | "executorId" | "fence"
> & {
  readonly managerTask?: ManagerAuthoredTask;
};

/** Submission coordinates only. A findings reader receives no repository write grant. */
export interface FindingsSource {
  readonly workItemId: string;
  readonly candidateId: string;
  readonly commitSha: string;
}

/**
 * The self-contained Jira-like dispatch packet handed to an agent only after its
 * canonical Work Item is IN_PROGRESS (REQ-106/110/111).
 */
export interface ManagedWorkTaskContext {
  readonly findingsSources?: readonly FindingsSource[];
  readonly workItemId: string;
  readonly workItemKey: string;
  readonly lifecycle: "IN_PROGRESS";
  readonly workItemVersion: number;
  /** Exact current assignment authority generation for this attempt. */
  readonly assignmentGeneration?: number;
  readonly outcomeRef: string;
  readonly scope: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly journeyId: string;
    readonly planVersionId: string;
    readonly taskId: string;
    readonly workKind: ManagedWorkKind;
  };
  readonly requirementRefs: readonly string[];
  readonly acceptanceCriteriaRefs: readonly string[];
  readonly dependencyWorkItemIds: readonly string[];
  readonly decisionAndSourceRefs: readonly string[];
  readonly expectedArtifactKinds: readonly string[];
  readonly requiredCheckKeys: readonly string[];
  readonly constraints: readonly string[];
  readonly escalationRef: string;
  /**
   * Fresh-session project baseline compiled from canonical state at dispatch.
   * It is scoped to this assigned Feature hierarchy and accepted Plan binding;
   * provider conversation state is never required for reconstruction.
   */
  readonly projectBaseline?: ManagerProjectContinuityContext;
  /** Rendered ADR-056 declarations/digests; every entry is separately receipted. */
  readonly reviewDigests?: readonly TaskReviewDigestDelivery[];
  /** Exact executable contract on the current Work Item snapshot. */
  readonly executionContract?: WorkItemExecutionContract;
  /** Identifies who authored the executable contract without changing authority. */
  readonly executionContractAuthor?: "projectManager" | "human" | "consultant";
  readonly managerTask?: ManagerAuthoredTask;
  readonly inputAttachments?: readonly AgentWorkspaceInputAttachment[];
  /** ADR-280: the human-set role and instructions of the profile this subagent was spawned from. */
  readonly profileRole?: { readonly instructions?: string };
  /** ADR-315: the diagrams this Task's words cite, each as its outline at its latest revision when the Task starts. */
  readonly diagrams?: readonly { readonly cite: string; readonly revision: number; readonly outline: string }[];
  /** ADR-360 step 3: the designs this Task's words cite, each as its outline at its latest revision when the Task starts, the screens it names first. */
  readonly designs?: readonly { readonly cite: string; readonly revision: number; readonly outline: string }[];
  /** The project's saved look for this UI Task. This reference confers no design-writing authority. */
  readonly visualDirection?: { readonly cite: string; readonly revision: number; readonly summary?: string; readonly tokens: ProjectDesignTokens };
  /** ADR-319: this subagent took the Task over from another that stopped without a result; the earlier work stays in the Task's checkout. */
  readonly takenOver?: boolean;
  /** Per-activation project guidance. Does not change Task authority or the merge policy. */
  readonly engineering?: ProjectEngineeringStandards;
  /** Discovery hint from the written brief. Carries no chat text or tool authority. */
  readonly sceneBrief?: true;
  /** Assignment-scoped projection refreshed on handoff. Does not grant access to tools or project files. */
  readonly creativeRequirements?: readonly import("../domain/index.js").CreativeRequirement[];
  readonly creativeKinds?: readonly import("../domain/index.js").CreativeKind[];
  /** Relevant provider identities only. Every actual call still requires live authorization. */
  readonly taskTools?: readonly {
    readonly component: import("../domain/index.js").McpComponentId;
    readonly provider: "builtin" | "selected" | "unavailable";
    readonly connectionId?: string;
    readonly revision?: number;
  }[];
  /** Carry selected checks from a clarification without putting its text in the bridge. */
  readonly creativeFollowup?: {
    readonly motion: boolean; readonly reference: boolean; readonly integration: boolean;
    readonly tools: readonly import("../domain/index.js").CreativeRequirement[];
  };
  /** ADR-344: the human's checks that run on this Task's submitted result, and whether a failure holds its merge. */
  readonly projectChecks?: { readonly commands: readonly { readonly name: string; readonly command: string }[]; readonly holdMerge: boolean };
  /** ADR-354: where this research Task's run stands when the turn starts, read from its journal. */
  readonly research?: ResearchTaskContext;
  /** Current-authority-first ADR-115 continuity compiled for this exact Task turn. */
  readonly workingSet?: {
    readonly schemaVersion: "orchestra.task-working-set-delivery.v1";
    readonly binding: TaskWorkingSetContextBinding;
    readonly projection: TaskWorkingSetRehydratedProjection;
  };
}

/** ADR-354: a research run as its Task's turn carries it: where it stands, its best result and what is unfinished. */
export interface ResearchTaskContext {
  readonly method: import("../domain/index.js").ResearchMethod;
  readonly objective: string;
  readonly status: import("../domain/index.js").ResearchRunState["status"];
  readonly pauseReason?: import("../domain/index.js").ResearchPauseReason;
  readonly finishRequested: boolean;
  readonly minutes: { readonly used: number; readonly limit: number };
  readonly attempts: { readonly used: number; readonly limit: number };
  /** The latest journal step; earlier steps are read with get_current_task_context(section=research). */
  readonly cursor: number;
  readonly brief?: NonNullable<import("../domain/index.js").ResearchRunState["brief"]> & { readonly version: number };
  readonly evaluator?: NonNullable<import("../domain/index.js").ResearchRunState["evaluator"]> & { readonly series: number };
  readonly baseline?: import("../domain/index.js").ResearchMeasured;
  readonly best?: import("../domain/index.js").ResearchMeasured;
  readonly openAttempts: import("../domain/index.js").ResearchRunState["open"];
  readonly questions: import("../domain/index.js").ResearchRunState["questions"];
  readonly latest?: string;
  readonly counts: { readonly findings: number; readonly sources: import("../domain/index.js").ResearchRunState["sources"];
    readonly results: import("../domain/index.js").ResearchRunState["results"] };
}

/** Carries an addressed Manager reply with its source identity and expected Task version. */
export interface ManagedWorkManagerResponse {
  readonly sourceMessageId: string;
  readonly clientRef: string;
  readonly content: string;
  readonly expectedWorkItemVersion: number;
}

/** The application resolves these coordinates from a hard dependency, never from model text. */
export type DependencyOutput = DependencyOutputSource | { readonly sources: readonly DependencyOutputSource[] };

export interface DependencyOutputSource {
  readonly workItemId: string;
  readonly submissionId: string;
  readonly revision: string;
  readonly files: readonly {
    readonly path: string;
    readonly digest: string;
    /** Producer's bound Blender check for this exact managed file. Not part of the selection digest. */
    readonly sceneReceipt?: string;
  }[];
}

/** Executes explicitly assigned work and restores retained attempts only through admitted continuation paths. */
export interface ManagedWorkExecutorPort {
  /** Allocates execution custody for the exact selected owner and authored Task contract. */
  assign(input: {
    /** Current Task generation for observing assignment preparation before its attempt exists. */
    readonly assignmentGeneration?: number;
    readonly tenantId: string;
    readonly projectId: string;
    readonly journeyId: string;
    readonly taskId: string;
    readonly workKind: ManagedWorkKind;
    readonly workItemId: string;
    readonly planVersion: PlanVersionRecord;
    /** Exact manager-selected owner. Orchestra never selects an owner. */
    readonly targetAgentId: string;
    /** Exact manager-authored packet copied into the agent workspace. */
    readonly managerTask: ManagerAuthoredTask;
    /** Read-only canonical subject metadata, resolved by the application at dispatch. */
    readonly reviewSubject?: {
      readonly workItemId: string;
      readonly version: number;
      readonly artifactRefs: readonly string[];
    };
  }): Promise<ManagedWorkAssignment>;
  /** Executes the addressed Task with its assignment, optional refreshed context and explicit continuation mode. */
  execute(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly journeyId: string;
    readonly taskId: string;
    readonly workKind: ManagedWorkKind;
    readonly workItemId: string;
    readonly planVersion: PlanVersionRecord;
    readonly assignment?: ManagedWorkAssignment;
    readonly taskContext?: ManagedWorkTaskContext;
    /** Compact Project Manager reply for the same live Work Item attempt. */
    readonly managerResponse?: ManagedWorkManagerResponse;
    /** Internal recovery delivery, admitted only from the unchanged current Task. */
    readonly recovery?: "reconnect" | "continuation";
    /** Delivery time for this in-process dispatch's latency trace. Omitted from retained recovery input. */
    readonly assignmentDeliveredAtMs?: number;
  }): Promise<ManagedWorkExecutionResult>;
  /** Verify the retained workspace and quiesce its writer before an explicit same-Task retry. */
  prepareRetry?(input: { readonly projectId: string; readonly workItem: WorkItemState; readonly executionStarted: boolean;
    /** Only an explicitly selected handover target changes readiness admission; custody still belongs to the current owner. */
    readonly targetAgentId?: string;
    /** Only an authenticated explicit human operator command supplies this capability; startup and ordinary continuations do not. */
    readonly operatorRetry?: { readonly projectRevision: number; readonly commandId: string; readonly clientRef: string;
      readonly activationObservationDigest: string; readonly assertCurrent: () => Promise<void> };
  }): Promise<void>;
  /** ADR-382: settles once the agent has no queued or running Task turn, so a decision that waited for its turn can apply. */
  whenIdle?(input: { readonly projectId: string; readonly agentId: string }): Promise<void>;
  /** Release only an idle exact current Task runtime, preserving its packet, checkout and lifecycle for an explicit repair. */
  repairTaskRuntime?(input: { readonly projectId: string; readonly workItem: WorkItemState; readonly operationId: string;
    readonly validate: () => Promise<void> }): Promise<{ readonly attemptId: string }>;
  /** Read completed historical stop proof without operating on the Task's possibly newer runtime. */
  readTaskRuntimeRepair?(input: { readonly projectId: string; readonly operationId: string }): Promise<{
    readonly workItemId: string; readonly attemptId: string } | undefined>;
  /** Hold the addressed Task's dispatch reservation across an explicit validated repair and its native effects. */
  withTaskRepair?<T>(input: { readonly projectId: string; readonly workItemId: string;
    readonly validate: () => Promise<void> }, use: () => Promise<T>): Promise<T>;
  /** Read private custody before redelivering a committed activation after restart. */
  taskActivationState?(input: { readonly projectId: string; readonly workItemId: string; readonly assignmentGeneration: number }): Promise<"notStarted" | "started" | "unknown">;
  /**
   * Read the bounded durable recovery coordinate without inspecting project files.
   * Startup and runtime-readiness recovery use this to select one exact retained
   * attempt per owner before any execution is queued.
   */
  taskRecoveryObservation?(input: {
    readonly projectId: string;
    readonly workItemId: string;
    readonly assignmentGeneration: number;
    readonly targetAgentId: string;
  }): Promise<{
    readonly status: "absent" | "current" | "stale" | "unknown";
    readonly phase?: "prepared" | "executing" | "waiting" | "terminal" | "failed";
    readonly attemptId?: string;
    readonly recordedAt?: string;
    readonly failureReasonCode?: string;
    readonly failureRetryable?: boolean;
    /** Reconciliation eligibility is separate from permission to replay a failed request. */
    readonly failure?: ExecutionFailure;
  }>;
  /** Recorded runtime and activity facts for an authorized Task status read. */
  taskExecutionObservation?(input: { readonly projectId: string; readonly workItemId: string; readonly assignmentGeneration: number; readonly workItem?: WorkItemState }): Promise<JsonObject | undefined>;
  /** Inspect the authorized Task's retained checkout on demand. Self-recovery needs only its HEAD. */
  taskCheckoutObservation?(input: { readonly projectId: string; readonly workItem: WorkItemState; readonly headOnly?: boolean }): Promise<JsonObject | undefined>;
  /** ADR-461: read a linked text report only through this project's retained Task workspace custody; never restore or execute it. */
  readLinkedTaskFile?(input: { readonly projectId: string; readonly reference: string }): Promise<{
    readonly relativePath: string;
    readonly content: string;
    readonly mediaType: "text/markdown" | "text/plain";
    readonly language: "markdown" | "text";
    readonly byteLength: number;
    readonly truncated: false;
  } | undefined>;
  /** Recovers retained work for the specified owner using the supplied current-authority predicate. */
  recover?(input: {
    readonly projectId: string;
    readonly targetAgentId: string;
    readonly workItem: WorkItemState;
    readonly isCurrent: () => Promise<boolean>;
    readonly resumeAfterPause?: boolean;
    readonly terminalUpdate?: { readonly kind: "question" | "blocked" | "submission"; readonly committedAt: string };
  }): Promise<ManagedWorkExecutionResult | undefined>;
  /**
   * Delivers a committed Project Manager reply to a consultant attempt that
   * previously stopped on a typed question or blocker. Implementations must
   * fail closed rather than allocate a new attempt or infer another owner.
   */
  continue?(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceMessageId: string;
    readonly clientRef: string;
    readonly workItemId: string;
    readonly expectedVersion: number;
    readonly targetAgentId: string;
    readonly content: string;
    /** Exact committed Jira snapshot used to refresh the resumed Task packet. */
    readonly workItem: WorkItemState;
  }): Promise<ManagedWorkExecutionResult>;
}

/**
 * Ephemeral, exact-address control for one provider turn. Interrupting a turn
 * does not mutate Jira or select a recovery action (ADR-009/071/072).
 */
export interface ActiveAgentAttemptControl {
  readonly agentId: string;
  readonly agentAttemptId: string;
  /** Exact executable Task for consultant turns; absent for Manager conversation turns. */
  readonly workItemId?: string;
  readonly version: 1;
  readonly state: "running" | "interruptRequested";
  /** Provider-neutral observed turn phase; absent on older compatible controls. */
  readonly phase?: "recovering" | "starting" | "working";
}

/** Reports recovery progress for presentation without deciding Task lifecycle or ownership. */
export interface AgentRecoveryObservation {
  readonly agentId: string;
  readonly workItemId: string;
  readonly step: "checking" | "reconnecting" | "stopping" | "copying" | "restoring" | "resuming" | "reconnected" | "blocked";
  readonly observedAt: string;
  readonly reasonCode?: string;
}

/** Observes and interrupts exact live provider attempts independently of Jira mutations. */
export interface AgentAttemptControlPort {
  /** Native steering of the exact captured Agent turn; unsupported runtimes return false without dispatch. */
  steer?(input: { readonly projectId: string; readonly agentId: string; readonly agentAttemptId: string;
    readonly inputId: string; readonly content: string }): Promise<boolean>;
  /** Reads current project recovery progress for the client. */
  observeRecovery?(projectId: string): readonly AgentRecoveryObservation[];
  /** Lists the project's live provider-turn controls. */
  observeActiveAttempts(projectId: string): readonly ActiveAgentAttemptControl[];
  /** Requests interruption of the exact agent attempt under the caller's control version and idempotency identity. */
  interrupt(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly agentId: string;
    readonly agentAttemptId: string;
    readonly expectedVersion: 1;
    readonly idempotencyKey: string;
  }): Promise<ActiveAgentAttemptControl>;
}
