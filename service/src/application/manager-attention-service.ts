/** Durable Project Lead attention and command receipts. Typed source facts drive delivery; consumed history remains stored but is excluded from ordinary pending context. */
import {
  canonicalize,
  ADJUSTABLE_LIMITS,
  DEFAULT_ADJUSTABLE_LIMITS,
  validateManagerReplyReconciliation,
  type ActorRef,
  type AdjustableLimitsPort,
  type CommittedDomainEvent,
  type JsonObject,
  type ManagerReplyReconciliation,
  type ProjectJiraProjection,
  type RegisteredProject,
  type WorkItemState,
} from "../domain/index.js";
import type {
  ExecutionFailure,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";
import type { AgentInputDelivery } from "@orchestra/schemas/wire";

export const MANAGER_ATTENTION_EVENT_SCHEMA =
  "orchestra.manager-attention.changed.v1";
export const MANAGER_COMMAND_RECEIPT_EVENT_SCHEMA =
  "orchestra.manager-command-receipt.recorded.v1";

const ATTENTION_AGGREGATE_TYPE = "manager_attention";
const RECEIPT_AGGREGATE_TYPE = "manager_command_receipt";

export type ManagerAttentionSourceKind =
  | "humanMessage"
  /** A human conversation's durable request to its project coordinator. */
  | "projectHandoff"
  /** A completed project reply that the human conversation reconciles before publication. */
  | "replyReconciliation"
  | "consultantUpdate"
  | "commandReceipt"
  | "reconciliation"
  | "managerTurnFailure"
  /** ADR-279: every Task of one Agent-authored request has ended. */
  | "requestSettled"
  /** ADR-326: Tasks of an Agent-authored request finished while its other Tasks still work. */
  | "taskSettled"
  /** ADR-288: a merge the Agent performs in its own session is ready. */
  | "agentMerge";

/** ADR-288: the merge checkout prepared for the Agent; it advances no work. */
export interface ManagerAgentMerge {
  readonly workItemId: string;
  readonly workItemVersion: number;
  readonly assignmentGeneration: number;
  readonly ownerId: string;
  readonly attemptId: string;
  readonly fence: number;
  readonly workspace: string;
  readonly sources: readonly { readonly candidateId: string; readonly commitSha: string }[];
  readonly sourceWorkItemIds: readonly string[];
}

/** ADR-279: one join fact per Agent-authored request; it advances no work. */
export interface ManagerRequestSettlement {
  /** The authored command's source message, which identifies the request. */
  readonly sourceMessageId: string;
  readonly requestId?: string;
  readonly title?: string;
  readonly completedWorkItemIds: readonly string[];
  readonly cancelledWorkItemIds: readonly string[];
  /** Closed with another resolution, such as a failure the owner reported. */
  readonly otherWorkItemIds: readonly string[];
  /** ADR-385: the request whose one fix this request was; it gets no review of its own. */
  readonly fixOf?: string;
}

/**
 * ADR-326: Tasks of one Agent-authored request finished while its other Tasks still work, so
 * subagent slots are free. It wakes the Agent to start independent work; it advances no work.
 */
export interface ManagerTaskSettlement {
  /** The authored command's source message, which identifies the request. */
  readonly sourceMessageId: string;
  readonly requestId?: string;
  readonly title?: string;
  /** Closed as submitted, or with batched review submitted for the Agent's review. The Agent reads what still works from current state. */
  readonly finishedWorkItemIds: readonly string[];
}

export interface ManagerConsultantUpdate {
  readonly authorId: string;
  readonly workItemId: string;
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
  /** Question-only hint; no assignment or runtime activation follows from it. */
  readonly suggestedRespondent?: string;
  readonly committedAt: string;
}

export interface ManagerConsultantResponseFailure {
  readonly executionFailure?: ExecutionFailure;
  /** Delivery failed before invocation; continuation may have executed; settlement lost its receipt after completion. */
  readonly stage: "delivery" | "continuation" | "settlement";
  readonly sourceMessageId: string;
  readonly clientRef: string;
  readonly agentId: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly reasonCode: string;
}

export interface ManagerTurnFailure {
  readonly executionFailure?: ExecutionFailure;
  /** Exact prepared review that this failure stopped; later continuations keep their own coverage. */
  readonly reviewCoverage?: ManagerReviewCoverage;
  readonly attentionSourceId: string;
  readonly sourceMessageId: string;
  readonly reasonCode: string;
  /** Content-safe parser detail; never contains the rejected response. */
  readonly failureDetail?: string;
  /** Number of separately addressed correction turns already consumed. */
  readonly correctionAttemptsUsed?: number;
  /** ADR-373: automatic continuations of this wake-up scheduled so far, the one `continueAt` names included. */
  readonly continuationAttemptsUsed?: number;
  /** ADR-373: when the turn continues on its own; absent once none is left and the failure waits for the human's Retry. */
  readonly continueAt?: string;
  /** ADR-379: the human waits on this wake-up (their message woke it, or one was steered into it); absent otherwise. */
  readonly answersHuman?: true;
  /** The conversation that failed; answering a human never changes its runtime identity. */
  readonly sessionKind?: "human" | "project";
  readonly failedAt: string;
}

/** The original human message remains the authority and request provenance of a coordinator handoff. */
export interface ManagerProjectHandoff {
  readonly sourceMessageId: string;
  readonly summary?: string;
}

export interface ManagerWorkActivationFailure {
  readonly executionFailure?: ExecutionFailure;
  readonly attentionSourceId: string;
  readonly workItemId: string;
  readonly workItemVersion: number;
  readonly agentId: string;
  readonly reasonCode: string;
  readonly failedAt: string;
}

export interface ManagerAttentionState {
  /** Durable human input delivery; independent of attention consumption/version. */
  readonly agentInput?: AgentInputDelivery;
  /** Trusted turn source captured before native steering; survives delivery and recovery without a wire grant. */
  readonly parentTurnSourceId?: string;
  readonly attentionId: string;
  readonly projectId: string;
  readonly sourceId: string;
  readonly sourceKind: ManagerAttentionSourceKind;
  /** ADR-393: the Agent session this wake-up belongs to when its kind alone does not say: a human decision the coordinator acts on is "project". */
  readonly sessionKind?: "human" | "project";
  readonly status: "pending" | "consumed";
  readonly version: number;
  readonly recordedAt: string;
  readonly consumedAt?: string;
  /** Typed source metadata; manager context never reconstructs this from prose. */
  readonly consultantUpdate?: ManagerConsultantUpdate;
  /** Typed failed delivery fact; never reconstructed from a chat mention. */
  readonly consultantResponseFailure?: ManagerConsultantResponseFailure;
  /** Durable runtime failure exposed to the next Project Lead turn. */
  readonly managerTurnFailure?: ManagerTurnFailure;
  readonly projectHandoff?: ManagerProjectHandoff;
  readonly replyReconciliation?: ManagerReplyReconciliation;
  /** Typed failed work activation; recovery remains a Project Lead decision. */
  readonly workActivationFailure?: ManagerWorkActivationFailure;
  /** ADR-279: the request whose Tasks have all ended. */
  readonly requestSettlement?: ManagerRequestSettlement;
  /** ADR-326: the Tasks that finished while their request still works. */
  readonly taskSettlement?: ManagerTaskSettlement;
  /** ADR-288: the merge checkout prepared for the Agent. */
  readonly agentMerge?: ManagerAgentMerge;
  /** Exact result notifications shown by one prepared batched review; delivery bookkeeping, never Task acceptance. */
  readonly reviewCoverage?: ManagerReviewCoverage;
  /** Delivery budget only: never changes Task authority, custody or lifecycle. */
  readonly automaticRecovery?: {
    readonly episodeKey: string;
    readonly workItemId: string;
    readonly ordinal: number;
    readonly delivery: "wake" | "held";
  };
}

/** A prepared review consumes only these immutable submissions, including notifications delivered after its reply. */
export interface ManagerReviewCoverage {
  readonly contextReceiptId: string;
  readonly contextReceiptHash: string;
  readonly sources: readonly {
    readonly sourceId: string;
    readonly workItemId: string;
    readonly workItemVersion: number;
    readonly submissionId: string;
  }[];
}

export interface ManagerCommandReceipt {
  readonly decisionAuthority?: "human";
  readonly receiptId: string;
  readonly projectId: string;
  readonly sourceId: string;
  readonly clientRef: string;
  readonly action:
    /** The receipt of a directly filed flat Task (ADR-270). */
    | "createTask"
    | "update"
    | "assign"
    | "start"
    | "handover"
    | "block"
    | "clearBlock"
    /** ADR-319/358: the Agent asked the human to let a fresh subagent take a stalled Task over; since ADR-358 only its own rescue asks. */
    | "requestTakeover"
    | "link"
    | "requestChanges"
    | "reopen"
    | "cancel"
    | "close"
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
  /** Observed lifecycle at settlement; additive context for safe recovery. */
  readonly currentLifecycle?: string;
  readonly reasonCode?: string;
  readonly reason: string;
  readonly committedAt: string;
}

export interface ManagerAttentionProjection {
  /** Internal delivery reconciliation only; consumed history is not Manager prompt input. */
  readonly states: readonly ManagerAttentionState[];
  /** Immutable coordinates for grouping delivery; never sent as historical prompt input. */
  readonly receiptHistory: readonly ManagerCommandReceipt[];
  readonly pending: readonly ManagerAttentionState[];
  readonly consultantUpdates: readonly ManagerConsultantUpdate[];
  readonly commandReceipts: readonly ManagerCommandReceipt[];
  readonly consultantResponseFailures: readonly ManagerConsultantResponseFailure[];
  readonly managerTurnFailures: readonly ManagerTurnFailure[];
  readonly workActivationFailures: readonly ManagerWorkActivationFailure[];
  readonly requestSettlements: readonly ManagerRequestSettlement[];
  readonly taskSettlements: readonly ManagerTaskSettlement[];
  /** Every prepared Agent merge, consumed or not; open Tasks decide which still matter. */
  readonly agentMerges: readonly ManagerAgentMerge[];
}

/** Only the exact most recently failed prepared review owns a sibling's delivery; unproven legacy relations stay independent. */
export function managerReviewFailureAttentionOwner(attention: Pick<ManagerAttentionProjection, "pending">, sourceId: string): string | undefined {
  return attention.pending.find(item => item.status === "pending" && item.managerTurnFailure?.reviewCoverage
    ?.sources.some(observed => observed.sourceId === sourceId))?.managerTurnFailure?.attentionSourceId;
}

/**
 * Fold the retained project snapshot once for every Project Lead input.
 *
 * `readProjectSnapshotEvents` retains the current event for each attention aggregate and
 * each immutable command receipt, so no consumer needs another raw-feed walk.
 */
export function projectManagerAttention(
  events: readonly CommittedDomainEvent[],
): ManagerAttentionProjection {
  const attention = new Map<string, ManagerAttentionState>();
  const receipts = new Map<string, ManagerCommandReceipt>();
  for (const event of events) {
    if (event.aggregate.type === ATTENTION_AGGREGATE_TYPE) {
      attention.set(event.aggregate.id, readAttention(event.payload));
    } else if (event.aggregate.type === RECEIPT_AGGREGATE_TYPE) {
      receipts.set(event.aggregate.id, readCommandReceipt(event.payload));
    }
  }
  const pending = [...attention.values()].filter(({ status }) => status === "pending");
  const pendingReceiptIds = new Set(
    pending
      .flatMap(({ sourceId, sourceKind, managerTurnFailure }) => sourceKind === "commandReceipt"
        ? [sourceId] : managerTurnFailure === undefined ? [] : [managerTurnFailure.sourceMessageId]),
  );
  return {
    states: [...attention.values()],
    receiptHistory: [...receipts.values()],
    pending,
    consultantUpdates: pending.flatMap(({ consultantUpdate }) =>
      consultantUpdate === undefined ? [] : [consultantUpdate]
    ),
    commandReceipts: [...receipts.entries()]
      .filter(([aggregateId, receipt]) => pendingReceiptIds.has(aggregateId) || receipt.decisionAuthority === "human")
      .map(([, receipt]) => receipt),
    consultantResponseFailures: pending.flatMap(({ consultantResponseFailure }) =>
      consultantResponseFailure === undefined ? [] : [consultantResponseFailure]
    ),
    managerTurnFailures: pending.flatMap(({ managerTurnFailure }) =>
      managerTurnFailure === undefined ? [] : [managerTurnFailure]
    ),
    workActivationFailures: pending.flatMap(({ workActivationFailure }) =>
      workActivationFailure === undefined ? [] : [workActivationFailure]
    ),
    requestSettlements: pending.flatMap(({ requestSettlement }) =>
      requestSettlement === undefined ? [] : [requestSettlement]
    ),
    taskSettlements: pending.flatMap(({ taskSettlement }) => taskSettlement === undefined ? [] : [taskSettlement]),
    agentMerges: [...attention.values()].flatMap(({ agentMerge }) => agentMerge === undefined ? [] : [agentMerge]),
  };
}

/**
 * ADR-374: the pending notices that would point the Agent at a Task a restart tombstoned: its failed start or
 * delivery, and a blocker or question from its subagent. Retiring them keeps every later wake-up on the copy.
 */
export function restartRetiredNotices(projection: Pick<ManagerAttentionProjection, "pending">,
  workItemId: string): readonly ManagerAttentionState[] {
  return projection.pending.filter(({ workActivationFailure, consultantResponseFailure, consultantUpdate }) =>
    workActivationFailure?.workItemId === workItemId || consultantResponseFailure?.workItemId === workItemId ||
    (consultantUpdate?.workItemId === workItemId && (consultantUpdate.kind === "blocked" || consultantUpdate.kind === "question")));
}

/** PM-124/125: coalesce delivery from one authored decision, without settling any work. */
export function managerCommandReceiptAttentionBatch(
  projection: ManagerAttentionProjection,
  source: ManagerAttentionState,
): { readonly sourceIds: readonly string[]; readonly failurePending: boolean } | undefined {
  if (source.sourceKind !== "commandReceipt") return undefined;
  const receipt = projection.receiptHistory.find(({ receiptId, projectId }) =>
    receiptId === source.sourceId && projectId === source.projectId);
  if (receipt === undefined || receipt.decisionAuthority === "human") return undefined;
  const siblingIds = new Set(projection.receiptHistory.filter((item) =>
    item.projectId === receipt.projectId && item.sourceId === receipt.sourceId &&
    item.decisionAuthority !== "human").map(({ receiptId }) => receiptId));
  return {
    sourceIds: projection.pending.filter((item) => item.projectId === receipt.projectId &&
      item.sourceKind === "commandReceipt" && siblingIds.has(item.sourceId)).map(({ sourceId }) => sourceId),
    failurePending: projection.pending.some((item) => item.projectId === receipt.projectId &&
      item.managerTurnFailure !== undefined && siblingIds.has(item.managerTurnFailure.sourceMessageId)),
  };
}

/**
 * ADR-395: subagents' questions and blockers share one Agent turn. The batch is the waking one and every other subagent question
 * and blocker still pending, except those whose own turn failed (that turn's continuation recovers them). The Agent's own blocked
 * Tasks keep their own turns and recovery budget.
 */
export function managerSubagentUpdateAttentionBatch(
  projection: Pick<ManagerAttentionProjection, "pending">,
  source: ManagerAttentionState,
  managerId: string,
): readonly string[] | undefined {
  const isSubagentUpdate = (state: ManagerAttentionState) => state.consultantUpdate !== undefined &&
    (state.consultantUpdate.kind === "question" || state.consultantUpdate.kind === "blocked") && state.consultantUpdate.authorId !== managerId;
  if (!isSubagentUpdate(source)) return undefined;
  const failed = new Set(projection.pending.flatMap(({ managerTurnFailure }) =>
    managerTurnFailure === undefined ? [] : [managerTurnFailure.sourceMessageId]));
  return projection.pending.filter(item => item.projectId === source.projectId &&
    (item.sourceId === source.sourceId || (isSubagentUpdate(item) && !failed.has(item.sourceId)))).map(({ sourceId }) => sourceId);
}

export interface ManagerAttentionAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

export interface ManagerAttentionServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
  readonly digest: (preimage: string) => string;
  /** ADR-327: the human-set limits; the wake-ups per recovery episode are read at each admission. */
  readonly limits?: AdjustableLimitsPort;
}

/**
 * Decide whether a committed receipt exposes Project Lead work in the final
 * post-decision Jira projection. The receipt stays durable even when no
 * provider turn is necessary.
 */
export function managerCommandReceiptNeedsDecision(
  receipt: Pick<
    ManagerCommandReceipt,
    "action" | "status" | "workItemId" | "decisionAuthority"
  >,
  jira: ProjectJiraProjection,
): boolean {
  if (receipt.decisionAuthority === "human") return false;
  if (receipt.status !== "committed") return true;
  // A durable successful close already settled this command. A bounded view may
  // omit its old Task; omission cannot turn that known outcome into new work.
  if (receipt.action === "close") return false;
  // Return the selected output's committed coordinates to the Lead so it can
  // decide the next action. This receipt never starts a dependent Task itself.
  if (receipt.action === "outputPromote") return true;
  if (
    receipt.action === "requirementCreate" ||
    receipt.action === "requirementRevise" ||
    receipt.action === "planMaterialize"
  ) return true;
  if (
    receipt.action.startsWith("requirement") ||
    receipt.action.startsWith("plan") ||
    receipt.action === "consultationStart" ||
    receipt.action === "planningStudioStart"
  ) return false;
  // A bounded projection must fail toward another Manager read, never hide a
  // potentially actionable parent or dependency transition.
  if (jira.truncated) return true;
  if (["requestChanges", "reopen"].includes(receipt.action)) {
    return true;
  }
  if (receipt.action === "cancel") {
    const item = jira.items.find(({ id }) => id === receipt.workItemId);
    return item === undefined || item.state === "CANCELLED";
  }
  return false;
}

/**
 * Durable inbox and command-result ledger for the Project Lead (ADR-078).
 *
 * Project Chat remains the source of message truth and atomically carries the
 * typed Task fact. This recoverable projection records delivery/consumption
 * state and a bounded copy of typed source metadata; it never
 * derives Task facts by parsing prose. Reconciliation may recreate a missing
 * pending entry from the committed message after a crash without inventing
 * project work.
 */
export class ManagerAttentionService {
  readonly #dependencies: ManagerAttentionServiceDependencies;

  /** Retain durable event storage, server time and deterministic delivery identity helpers. */
  constructor(dependencies: ManagerAttentionServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Create one pending attention record per source; strict payload comparison preserves consumed state on a matching retry or concurrent creation. */
  async recordPending(
    input: {
      readonly sourceId: string;
      readonly sourceKind: ManagerAttentionSourceKind;
      readonly consultantUpdate?: ManagerConsultantUpdate;
      readonly consultantResponseFailure?: ManagerConsultantResponseFailure;
      readonly managerTurnFailure?: ManagerTurnFailure;
      readonly projectHandoff?: ManagerProjectHandoff;
      readonly replyReconciliation?: ManagerReplyReconciliation;
      readonly workActivationFailure?: ManagerWorkActivationFailure;
      readonly requestSettlement?: ManagerRequestSettlement;
      readonly taskSettlement?: ManagerTaskSettlement;
      readonly agentMerge?: ManagerAgentMerge;
      readonly agentInput?: AgentInputDelivery;
      readonly sessionKind?: "human" | "project";
    },
    authority: ManagerAttentionAuthority,
  ): Promise<ManagerAttentionState> {
    validateSuggestedRespondent(input.consultantUpdate);
    validateReplyReconciliationAttention(input);
    const aggregateId = this.#attentionId(authority.projectId, input.sourceId);
    const existing = await this.#loadAttention(authority.tenantId, aggregateId);
    if (existing !== undefined) {
      if (!samePendingAttention(existing, input, authority.projectId)) {
        throw new Error("MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT");
      }
      return existing;
    }
    const recordedAt = this.#dependencies.clock.now();
    const state: ManagerAttentionState = {
      attentionId: aggregateId,
      projectId: authority.projectId,
      sourceId: input.sourceId,
      sourceKind: input.sourceKind,
      ...(input.sessionKind === undefined ? {} : { sessionKind: input.sessionKind }),
      status: "pending",
      version: 1,
      recordedAt,
      ...(input.agentInput === undefined ? {} : { agentInput: input.agentInput }),
      ...(input.consultantUpdate === undefined
        ? {}
        : { consultantUpdate: input.consultantUpdate }),
      ...(input.consultantResponseFailure === undefined
        ? {}
         : { consultantResponseFailure: input.consultantResponseFailure }),
      ...(input.managerTurnFailure === undefined
        ? {}
        : { managerTurnFailure: input.managerTurnFailure }),
      ...(input.projectHandoff === undefined ? {} : { projectHandoff: input.projectHandoff }),
      ...(input.replyReconciliation === undefined ? {} : { replyReconciliation: { ...input.replyReconciliation } }),
      ...(input.workActivationFailure === undefined
        ? {}
        : { workActivationFailure: input.workActivationFailure }),
      ...(input.requestSettlement === undefined
        ? {}
        : { requestSettlement: input.requestSettlement }),
      ...(input.taskSettlement === undefined ? {} : { taskSettlement: input.taskSettlement }),
      ...(input.agentMerge === undefined ? {} : { agentMerge: input.agentMerge }),
    };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${aggregateId}:pending`,
      idempotencyFingerprint: this.#dependencies.digest(
        JSON.stringify(["manager-attention-pending-v1", state]),
      ),
      expectedVersion: 0,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: MANAGER_ATTENTION_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: ATTENTION_AGGREGATE_TYPE,
        aggregateId,
        projectId: authority.projectId,
        occurredAt: recordedAt,
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: toJsonObject({
          type: MANAGER_ATTENTION_EVENT_SCHEMA,
          snapshot: state,
        }),
      },
    });
    if (
      append.status === "idempotencyConflict" ||
      append.status === "versionConflict"
    ) {
      const raced = await this.#loadAttention(authority.tenantId, aggregateId);
      if (
        raced !== undefined &&
        samePendingAttention(raced, input, authority.projectId)
      ) {
        return raced;
      }
      throw new Error(append.status === "idempotencyConflict"
        ? "MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT"
        : "MANAGER_ATTENTION_VERSION_CONFLICT");
    }
    return readAttention(append.event.payload);
  }

  /**
   * Recreate a missing attention projection from its committed source fact.
   *
   * A preserved database may contain an attention snapshot written by an
   * older projection shape. Once the source identity and kind agree, that
   * persisted snapshot remains authoritative for delivery state; restart
   * reconciliation must not reinterpret representation-only payload changes
   * as a new command. Live command retries continue to use recordPending and
   * retain its strict payload idempotency check.
   */
  async reconcilePending(
    input: {
      readonly sourceId: string;
      readonly sourceKind: ManagerAttentionSourceKind;
      readonly consultantUpdate?: ManagerConsultantUpdate;
      readonly consultantResponseFailure?: ManagerConsultantResponseFailure;
      readonly managerTurnFailure?: ManagerTurnFailure;
      readonly projectHandoff?: ManagerProjectHandoff;
      readonly replyReconciliation?: ManagerReplyReconciliation;
      readonly workActivationFailure?: ManagerWorkActivationFailure;
      readonly requestSettlement?: ManagerRequestSettlement;
      readonly taskSettlement?: ManagerTaskSettlement;
      readonly agentMerge?: ManagerAgentMerge;
      readonly agentInput?: AgentInputDelivery;
      readonly sessionKind?: "human" | "project";
    },
    authority: ManagerAttentionAuthority,
  ): Promise<{
    readonly state: ManagerAttentionState;
    readonly outcome: "existing" | "recreated";
  }> {
    validateReplyReconciliationAttention(input);
    const aggregateId = this.#attentionId(authority.projectId, input.sourceId);
    const existing = await this.#loadAttention(authority.tenantId, aggregateId);
    if (existing !== undefined) {
      if (
        existing.projectId !== authority.projectId ||
        existing.sourceId !== input.sourceId ||
        existing.sourceKind !== input.sourceKind ||
        !sameReplyReconciliation(existing.replyReconciliation, input.replyReconciliation)
      ) {
        throw new Error("MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT");
      }
      return { state: existing, outcome: "existing" };
    }
    return {
      state: await this.recordPending(input, authority),
      outcome: "recreated",
    };
  }

  /** Called under the serialized Manager queue: persist at most the human-set number of wake deliveries per recovery episode (two by default), holding later ones across restart without changing Task authority. */
  async admitSelfRecovery(sourceId: string, workItemId: string, episodeKey: string,
    authority: ManagerAttentionAuthority): Promise<ManagerAttentionState> {
    const aggregateId = this.#attentionId(authority.projectId, sourceId);
    const current = await this.#loadAttention(authority.tenantId, aggregateId);
    if (!current) throw new Error("MANAGER_ATTENTION_NOT_FOUND");
    if (current.automaticRecovery || current.status === "consumed") return current;
    const history = await this.#latestAttentionStates(authority);
    const previous = [...history.values()].filter(value => value.automaticRecovery?.episodeKey === episodeKey);
    const ordinal = 1 + Math.max(0, ...previous.map(value => value.automaticRecovery!.ordinal));
    const state: ManagerAttentionState = { ...current, version: current.version + 1,
      automaticRecovery: { episodeKey, workItemId, ordinal,
        delivery: ordinal <= (this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS).value("agentRecoveryWakeups") ? "wake" : "held" } };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${aggregateId}:automatic-recovery`,
      idempotencyFingerprint: this.#dependencies.digest(JSON.stringify(["self-recovery-v1", state])),
      expectedVersion: current.version,
      event: { id: this.#dependencies.eventIds.nextId(), schema: MANAGER_ATTENTION_EVENT_SCHEMA,
        tenantId: authority.tenantId, aggregateType: ATTENTION_AGGREGATE_TYPE, aggregateId,
        projectId: authority.projectId, occurredAt: this.#dependencies.clock.now(), actor: authority.actor,
        correlationId: authority.correlationId, causationId: sourceId, classification: authority.classification,
        payload: toJsonObject({ type: MANAGER_ATTENTION_EVENT_SCHEMA, snapshot: state }) },
    });
    if (append.status === "versionConflict" || append.status === "idempotencyConflict") {
      const raced = await this.#loadAttention(authority.tenantId, aggregateId);
      if (raced?.automaticRecovery || raced?.status === "consumed") return raced;
      throw new Error("MANAGER_ATTENTION_VERSION_CONFLICT");
    }
    return readAttention(append.event.payload);
  }

  /** Persist exact shown-result coverage before dispatch; a recovered committed reply must not consume a later result. */
  async recordReviewCoverage(sourceId: string, coverage: ManagerReviewCoverage,
    authority: ManagerAttentionAuthority): Promise<ManagerAttentionState> {
    const identifier = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/u.test(value);
    if (coverage === null || typeof coverage !== "object" || !identifier(coverage.contextReceiptId) ||
        typeof coverage.contextReceiptHash !== "string" || !/^[a-f0-9]{64}$/u.test(coverage.contextReceiptHash) || !Array.isArray(coverage.sources) ||
        coverage.sources.length > ADJUSTABLE_LIMITS.agentOverviewReviewResults.maximum ||
        coverage.sources.some(item => item === null || typeof item !== "object" || !identifier(item.sourceId) || !identifier(item.workItemId) || !identifier(item.submissionId) ||
          !Number.isSafeInteger(item.workItemVersion) || item.workItemVersion < 1) ||
        new Set(coverage.sources.map(item => item.sourceId)).size !== coverage.sources.length) throw new Error("MANAGER_REVIEW_COVERAGE_INVALID");
    const aggregateId = this.#attentionId(authority.projectId, sourceId);
    const current = await this.#loadAttention(authority.tenantId, aggregateId);
    if (current === undefined) throw new Error("MANAGER_ATTENTION_NOT_FOUND");
    const original = current.sourceKind !== "managerTurnFailure" || current.managerTurnFailure === undefined ? current
      : await this.#loadAttention(authority.tenantId, this.#attentionId(authority.projectId, current.managerTurnFailure.sourceMessageId));
    if (original?.sourceKind !== "consultantUpdate" || original.consultantUpdate?.kind !== "submission") throw new Error("MANAGER_REVIEW_COVERAGE_INVALID");
    // An explicit Retry addresses the consumed original wake-up while its pending failure still owns recovery.
    // Successful consumed replies have no such failure and their original coverage remains immutable.
    const recoveringConsumed = current.status === "consumed" && (await this.pendingManagerTurnFailures(authority))
      .some(failure => failure.sourceMessageId === sourceId);
    if (current.status === "consumed" && !recoveringConsumed ||
        canonicalize(current.reviewCoverage === undefined ? null : toJsonObject(current.reviewCoverage)) === canonicalize(toJsonObject(coverage))) return current;
    const state: ManagerAttentionState = { ...current, version: current.version + 1, reviewCoverage: structuredClone(coverage) };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${aggregateId}:review-coverage:${coverage.contextReceiptId}`,
      idempotencyFingerprint: this.#dependencies.digest(JSON.stringify(["manager-review-coverage-v1", state])), expectedVersion: current.version,
      event: { id: this.#dependencies.eventIds.nextId(), schema: MANAGER_ATTENTION_EVENT_SCHEMA,
        tenantId: authority.tenantId, aggregateType: ATTENTION_AGGREGATE_TYPE, aggregateId, projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(), actor: authority.actor, correlationId: authority.correlationId,
        causationId: sourceId, classification: authority.classification,
        payload: toJsonObject({ type: MANAGER_ATTENTION_EVENT_SCHEMA, snapshot: state }) },
    });
    if (append.status === "versionConflict" || append.status === "idempotencyConflict") {
      const raced = await this.#loadAttention(authority.tenantId, aggregateId);
      if (raced?.status === "consumed" || canonicalize(raced?.reviewCoverage === undefined ? null : toJsonObject(raced.reviewCoverage)) === canonicalize(toJsonObject(coverage))) return raced!;
      throw new Error("MANAGER_ATTENTION_VERSION_CONFLICT");
    }
    return readAttention(append.event.payload);
  }

  /** Persist completion of source delivery without changing Task state; a concurrent consumed state can satisfy a version conflict. */
  async consume(
    sourceId: string,
    authority: ManagerAttentionAuthority,
  ): Promise<ManagerAttentionState> {
    const aggregateId = this.#attentionId(authority.projectId, sourceId);
    const current = await this.#loadAttention(authority.tenantId, aggregateId);
    if (current === undefined) throw new Error("MANAGER_ATTENTION_NOT_FOUND");
    if (current.status === "consumed") return current;
    const consumedAt = this.#dependencies.clock.now();
    const state: ManagerAttentionState = {
      ...current,
      status: "consumed",
      version: current.version + 1,
      consumedAt,
    };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${aggregateId}:consumed`,
      idempotencyFingerprint: this.#dependencies.digest(
        JSON.stringify(["manager-attention-consumed-v1", state]),
      ),
      expectedVersion: current.version,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: MANAGER_ATTENTION_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: ATTENTION_AGGREGATE_TYPE,
        aggregateId,
        projectId: authority.projectId,
        occurredAt: consumedAt,
        actor: authority.actor,
        correlationId: authority.correlationId,
        causationId: sourceId,
        classification: authority.classification,
        payload: toJsonObject({
          type: MANAGER_ATTENTION_EVENT_SCHEMA,
          snapshot: state,
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new Error("MANAGER_ATTENTION_IDEMPOTENCY_CONFLICT");
    }
    if (append.status === "versionConflict") {
      const raced = await this.#loadAttention(authority.tenantId, aggregateId);
      if (raced?.status === "consumed") return raced;
      throw new Error("MANAGER_ATTENTION_VERSION_CONFLICT");
    }
    return readAttention(append.event.payload);
  }

  /** Persist admission before native effects; only queued input can be cancelled. */
  async updateAgentInput(input: { readonly sourceId: string; readonly expectedVersion: number;
    readonly state: AgentInputDelivery["state"]; readonly idempotencyKey: string; readonly delivery?: "prompt" | "steered";
    readonly parentTurnSourceId?: string },
    authority: ManagerAttentionAuthority): Promise<AgentInputDelivery> {
    const aggregateId = this.#attentionId(authority.projectId, input.sourceId);
    const current = await this.#loadAttention(authority.tenantId, aggregateId);
    if (current?.sourceKind !== "humanMessage" || current.agentInput === undefined) throw new Error("AGENT_INPUT_NOT_FOUND");
    if (input.parentTurnSourceId !== undefined && (input.state !== "dispatching" || input.delivery !== "steered" ||
        !input.parentTurnSourceId.trim() || input.parentTurnSourceId.length > 128 || input.parentTurnSourceId.includes("\0") ||
        input.parentTurnSourceId === input.sourceId || current.parentTurnSourceId !== undefined && current.parentTurnSourceId !== input.parentTurnSourceId)) {
      throw new Error("AGENT_INPUT_PARENT_TURN_INVALID");
    }
    const delivery = current.agentInput;
    // The transition identity remains deterministic across response loss and restart.
    const key = `${aggregateId}:input:${input.idempotencyKey}`;
    const fingerprint = this.#dependencies.digest(JSON.stringify(["agent-input-v1", input]));
    const receiptRequest = { tenantId: authority.tenantId, aggregateType: ATTENTION_AGGREGATE_TYPE, aggregateId,
      idempotencyKey: key, idempotencyFingerprint: fingerprint };
    const prior = await this.#dependencies.events.readIdempotencyReceipt(receiptRequest);
    if (prior.status === "deduplicated") return readAttention(prior.event.payload).agentInput!;
    if (prior.status === "idempotencyConflict") throw new Error("AGENT_INPUT_IDEMPOTENCY_CONFLICT");
    const confirmingDelivery = input.state === "delivered" && input.delivery !== undefined && delivery.state === "failed";
    const transitionAllowed = delivery.state === "queued"
      ? input.state !== "queued"
      : delivery.state === "dispatching"
        ? input.state === "delivered" || input.state === "failed" || input.state === "queued"
        : confirmingDelivery;
    if (delivery.version !== input.expectedVersion || !transitionAllowed || (current.status === "consumed" && !confirmingDelivery)) throw new Error("AGENT_INPUT_VERSION_CONFLICT");
    const next: AgentInputDelivery = { ...delivery, version: delivery.version + 1, state: input.state,
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }) };
    if (input.state === "queued") delete (next as { delivery?: string }).delivery;
    const settled = input.state === "cancelled" || input.state === "failed";
    const at = this.#dependencies.clock.now();
    const state: ManagerAttentionState = { ...current, version: current.version + 1, agentInput: next,
      ...(input.parentTurnSourceId === undefined ? {} : { parentTurnSourceId: input.parentTurnSourceId }),
      ...(settled ? { status: "consumed", consumedAt: at } : {}) };
    // A definite unsupported acknowledgement returns to the queue without borrowing the turn it never joined.
    if (input.state === "queued") delete (state as { parentTurnSourceId?: string }).parentTurnSourceId;
    const append = await this.#dependencies.events.append({ idempotencyKey: key, idempotencyFingerprint: fingerprint,
      expectedVersion: current.version, event: { id: this.#dependencies.eventIds.nextId(), schema: MANAGER_ATTENTION_EVENT_SCHEMA,
        tenantId: authority.tenantId, aggregateType: ATTENTION_AGGREGATE_TYPE, aggregateId, projectId: authority.projectId,
        occurredAt: at, actor: authority.actor, correlationId: authority.correlationId, causationId: input.sourceId,
        classification: authority.classification, payload: toJsonObject({ type: MANAGER_ATTENTION_EVENT_SCHEMA, snapshot: state }) } });
    if (append.status === "idempotencyConflict" || append.status === "versionConflict") {
      const raced = await this.#loadAttention(authority.tenantId, aggregateId);
      const prior = await this.#dependencies.events.readIdempotencyReceipt(receiptRequest);
      if (prior.status === "deduplicated" && raced?.agentInput?.state === input.state) return raced.agentInput;
      throw new Error("AGENT_INPUT_VERSION_CONFLICT");
    }
    return readAttention(append.event.payload).agentInput!;
  }

  /** Read exact durable delivery state without treating absent attention as consumed. */
  async read(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly sourceId: string;
  }): Promise<ManagerAttentionState | undefined> {
    return this.#loadAttention(
      input.tenantId,
      this.#attentionId(input.projectId, input.sourceId),
    );
  }

  /** Select unconsumed sources from the latest state of every project attention aggregate. */
  async pending(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<readonly ManagerAttentionState[]> {
    return [...(await this.#latestAttentionStates(input)).values()]
      .filter(({ status }) => status === "pending");
  }

  /** Return the tail of stored consultant facts, including consumed entries, for callers explicitly requesting history. */
  async recentConsultantUpdates(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit: number;
  }): Promise<readonly ManagerConsultantUpdate[]> {
    return [...(await this.#latestAttentionStates(input)).values()]
      .flatMap(({ consultantUpdate }) =>
        consultantUpdate === undefined ? [] : [consultantUpdate]
      )
      .slice(-input.limit);
  }

  /**
   * Decision-bearing consultant facts still awaiting a completed Project Lead turn.
   * Consumed history remains durable in Project Chat/Jira and is not replayed in every
   * provider prompt merely because it is recent.
   */
  async pendingConsultantUpdates(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerConsultantUpdate[]> {

    const values = (await this.pending(input))
      .flatMap(({ consultantUpdate }) =>
        consultantUpdate === undefined ? [] : [consultantUpdate]
      );
    return input.limit === undefined ? values : values.slice(-input.limit);
  }

  /** Select undelivered consultant-response failure facts, optionally limiting the returned tail. */
  async pendingConsultantResponseFailures(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerConsultantResponseFailure[]> {

    const values = (await this.pending(input))
      .flatMap(({ consultantResponseFailure }) =>
        consultantResponseFailure === undefined
          ? []
          : [consultantResponseFailure]
      );
    return input.limit === undefined ? values : values.slice(-input.limit);
  }

  /** Select unconsumed Manager-turn failures for subsequent decision context. */
  async pendingManagerTurnFailures(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerTurnFailure[]> {

    const values = (await this.pending(input))
      .flatMap(({ managerTurnFailure }) =>
        managerTurnFailure === undefined ? [] : [managerTurnFailure]
      );
    return input.limit === undefined ? values : values.slice(-input.limit);
  }

  /** Select unconsumed work-start failures without choosing a recovery action. */
  async pendingWorkActivationFailures(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerWorkActivationFailure[]> {

    const values = (await this.pending(input))
      .flatMap(({ workActivationFailure }) =>
        workActivationFailure === undefined ? [] : [workActivationFailure]
      );
    return input.limit === undefined ? values : values.slice(-input.limit);
  }

  /** Persist the command outcome under source/client identity, comparing an existing receipt’s meaning before returning it. */
  async recordCommandReceipt(
    input: Omit<ManagerCommandReceipt, "receiptId" | "projectId" | "committedAt">,
    authority: ManagerAttentionAuthority,
  ): Promise<ManagerCommandReceipt> {
    if (!input.reason.trim()) {
      throw new Error("MANAGER_COMMAND_RECEIPT_REASON_REQUIRED");
    }
    const receiptId = this.#receiptId(
      authority.projectId,
      input.sourceId,
      input.clientRef,
    );
    const existing = await this.#dependencies.events.loadAggregate({
      tenantId: authority.tenantId,
      aggregateType: RECEIPT_AGGREGATE_TYPE,
      aggregateId: receiptId,
      limit: 1,
    });
    const prior = existing.at(-1);
    if (prior !== undefined) {
      const recorded = readCommandReceipt(prior.payload);
      const repeated = {
        receiptId,
        projectId: authority.projectId,
        ...input,
      };
      const priorMeaning = {
        receiptId: recorded.receiptId,
        projectId: recorded.projectId,
        sourceId: recorded.sourceId,
        clientRef: recorded.clientRef,
        action: recorded.action,
        workItemId: recorded.workItemId,
        status: recorded.status,
        expectedVersion: recorded.expectedVersion,
        ...(recorded.currentVersion === undefined
          ? {}
          : { currentVersion: recorded.currentVersion }),
        ...(recorded.currentLifecycle === undefined
          ? {}
          : { currentLifecycle: recorded.currentLifecycle }),
        ...(recorded.reasonCode === undefined
          ? {}
           : { reasonCode: recorded.reasonCode }),
        reason: recorded.reason,
        ...(recorded.decisionAuthority === undefined ? {} : { decisionAuthority: recorded.decisionAuthority }),
      };
      if (canonicalize(priorMeaning) !== canonicalize(repeated)) {
        throw new Error("MANAGER_COMMAND_RECEIPT_IDEMPOTENCY_CONFLICT");
      }
      return recorded;
    }
    const receipt: ManagerCommandReceipt = {
      receiptId,
      projectId: authority.projectId,
      ...input,
      committedAt: this.#dependencies.clock.now(),
    };
    const append = await this.#dependencies.events.append({
      idempotencyKey: `${receiptId}:recorded`,
      idempotencyFingerprint: this.#dependencies.digest(
        JSON.stringify(["manager-command-receipt-v1", receipt]),
      ),
      expectedVersion: 0,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: MANAGER_COMMAND_RECEIPT_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: RECEIPT_AGGREGATE_TYPE,
        aggregateId: receiptId,
        projectId: authority.projectId,
        occurredAt: receipt.committedAt,
        actor: authority.actor,
        correlationId: authority.correlationId,
        causationId: input.sourceId,
        classification: authority.classification,
        payload: toJsonObject({
          type: MANAGER_COMMAND_RECEIPT_EVENT_SCHEMA,
          receipt,
        }),
      },
    });
    if (append.status === "idempotencyConflict") {
      throw new Error("MANAGER_COMMAND_RECEIPT_IDEMPOTENCY_CONFLICT");
    }
    if (append.status === "versionConflict") {
      const raced = await this.#dependencies.events.loadAggregate({
        tenantId: authority.tenantId,
        aggregateType: RECEIPT_AGGREGATE_TYPE,
        aggregateId: receiptId,
        limit: 1,
      });
      const event = raced.at(-1);
      if (event !== undefined) return readCommandReceipt(event.payload);
      throw new Error("MANAGER_COMMAND_RECEIPT_VERSION_CONFLICT");
    }
    return readCommandReceipt(append.event.payload);
  }

  /** Look up one authored command by its stable coordinates, even after its notification was consumed. */
  async readSourceReceipt(tenantId: string, projectId: string, sourceId: string, clientRef: string): Promise<ManagerCommandReceipt | undefined> {
    const receipt = await this.readCommandReceipt({ tenantId, projectId, receiptId: this.#receiptId(projectId, sourceId, clientRef) });
    return receipt?.sourceId === sourceId && receipt.clientRef === clientRef ? receipt : undefined;
  }

  /** Read one immutable outcome without walking the project's receipt history. */
  async readCommandReceipt(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly receiptId: string;
  }): Promise<ManagerCommandReceipt | undefined> {
    const events = await this.#dependencies.events.loadAggregate({ tenantId: input.tenantId,
      aggregateType: RECEIPT_AGGREGATE_TYPE, aggregateId: input.receiptId, limit: 1 });
    const event = events.at(-1);
    if (event === undefined || event.projectFeed?.projectId !== input.projectId) return undefined;
    const receipt = readCommandReceipt(event.payload);
    return receipt.projectId === input.projectId ? receipt : undefined;
  }

  /** Walk project history and retain the requested tail of immutable command outcomes. */
  async recentCommandReceipts(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerCommandReceipt[]> {
    const recent: ManagerCommandReceipt[] = [];
    await this.#visitProjectFeed(input, RECEIPT_AGGREGATE_TYPE, (event) => {
      if (event.aggregate.type !== RECEIPT_AGGREGATE_TYPE) return;
      recent.push(readCommandReceipt(event.payload));
      if (input.limit !== undefined && recent.length > input.limit) {
        recent.shift();
      }
    });
    return recent;
  }

  /** Return only durable receipts that still have unconsumed Project Lead attention. */
  async pendingCommandReceipts(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly limit?: number;
  }): Promise<readonly ManagerCommandReceipt[]> {
    const pendingReceiptIds = new Set(
      (await this.pending(input))
        .filter(({ sourceKind }) => sourceKind === "commandReceipt")
        .map(({ sourceId }) => sourceId),
    );
    if (pendingReceiptIds.size === 0) return [];
    const receipts: ManagerCommandReceipt[] = [];
    await this.#visitProjectFeed(input, RECEIPT_AGGREGATE_TYPE, (event) => {
      if (
        event.aggregate.type !== RECEIPT_AGGREGATE_TYPE ||
        !pendingReceiptIds.has(event.aggregate.id)
      ) return;
      receipts.push(readCommandReceipt(event.payload));
      if (input.limit !== undefined && receipts.length > input.limit) {
        receipts.shift();
      }
    });
    return receipts;
  }

  /** Fold delivery events by aggregate ID so later consumption/recovery updates replace earlier snapshots. */
  async #latestAttentionStates(input: {
    readonly tenantId: string;
    readonly projectId: string;
  }): Promise<ReadonlyMap<string, ManagerAttentionState>> {
    const latest = new Map<string, ManagerAttentionState>();
    await this.#visitProjectFeed(input, ATTENTION_AGGREGATE_TYPE, (event) => {
      if (event.aggregate.type !== ATTENTION_AGGREGATE_TYPE) return;
      latest.set(event.aggregate.id, readAttention(event.payload));
    });
    return latest;
  }

  /** Visit only this reader's aggregate type; keep global feed positions and complete pagination. */
  async #visitProjectFeed(
    input: { readonly tenantId: string; readonly projectId: string },
    aggregateType: string,
    visit: (event: CommittedDomainEvent) => void,
  ): Promise<void> {
    const limit = 512;
    let after: string | undefined;
    while (true) {
      const page = await this.#dependencies.events.readProjectFeed({
        tenantId: input.tenantId,
        projectId: input.projectId,
        aggregateType,
        ...(after === undefined ? {} : { after }),
        limit,
      });
      for (const event of page.events) visit(event);
      if (page.events.length < limit) return;
      if (page.nextAfter === undefined || page.nextAfter === after) {
        throw new Error("MANAGER_ATTENTION_PROJECT_FEED_CURSOR_INVALID");
      }
      after = page.nextAfter;
    }
  }

  /** Derive a stable attention identity from project and committed source coordinates. */
  #attentionId(projectId: string, sourceId: string): string {
    return `manager-attention:${this.#dependencies.digest(
      JSON.stringify([projectId, sourceId]),
    ).slice(0, 32)}`;
  }

  /** Derive a stable receipt identity for one client command within an authored source decision. */
  #receiptId(projectId: string, sourceId: string, clientRef: string): string {
    return `manager-command-receipt:${this.#dependencies.digest(
      JSON.stringify([projectId, sourceId, clientRef]),
    ).slice(0, 32)}`;
  }

  /** Read the latest durable attention snapshot, preserving absence as distinct from consumption. */
  async #loadAttention(
    tenantId: string,
    aggregateId: string,
  ): Promise<ManagerAttentionState | undefined> {
    const events = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: ATTENTION_AGGREGATE_TYPE,
      aggregateId,
      limit: 1,
    });
    const event = events.at(-1);
    return event === undefined ? undefined : readAttention(event.payload);
  }
}

/** Compare source meaning without resetting delivery state or requiring the original recording timestamp. */
function samePendingAttention(
  existing: ManagerAttentionState,
  input: Pick<
    ManagerAttentionState,
    | "sourceId"
    | "sourceKind"
    | "consultantUpdate"
    | "consultantResponseFailure"
    | "managerTurnFailure"
    | "projectHandoff"
    | "replyReconciliation"
    | "workActivationFailure"
    | "requestSettlement"
    | "taskSettlement"
    | "agentMerge"
    | "agentInput"
    | "sessionKind"
  >,
  projectId: string,
): boolean {
  return existing.projectId === projectId &&
    existing.sourceId === input.sourceId &&
    existing.sourceKind === input.sourceKind &&
    // A record kept before ADR-393, or a caller that does not name a session, still matches.
    (input.sessionKind === undefined || existing.sessionKind === undefined || existing.sessionKind === input.sessionKind) &&
    (input.agentInput === undefined || existing.agentInput === undefined ||
      (existing.agentInput.agentId === input.agentInput.agentId && existing.agentInput.agentAttemptId === input.agentInput.agentAttemptId)) &&
    JSON.stringify(existing.consultantUpdate) ===
      JSON.stringify(input.consultantUpdate) &&
    JSON.stringify(existing.consultantResponseFailure) ===
      JSON.stringify(input.consultantResponseFailure) &&
    sameManagerTurnFailure(existing.managerTurnFailure, input.managerTurnFailure) &&
    JSON.stringify(existing.projectHandoff) === JSON.stringify(input.projectHandoff) &&
    sameReplyReconciliation(existing.replyReconciliation, input.replyReconciliation) &&
    JSON.stringify(existing.workActivationFailure) ===
      JSON.stringify(input.workActivationFailure) &&
    JSON.stringify(existing.requestSettlement) ===
      JSON.stringify(input.requestSettlement) &&
    JSON.stringify(existing.taskSettlement) === JSON.stringify(input.taskSettlement) &&
    JSON.stringify(existing.agentMerge) === JSON.stringify(input.agentMerge);
}

/** A reply checkpoint belongs only to the human session; replay cannot redirect its completed result. */
function validateReplyReconciliationAttention(
  input: Pick<ManagerAttentionState, "sourceKind" | "sessionKind" | "replyReconciliation">,
): void {
  if (input.sourceKind !== "replyReconciliation" && input.replyReconciliation === undefined) return;
  if (input.sourceKind !== "replyReconciliation" || input.sessionKind !== "human" || input.replyReconciliation === undefined) {
    throw new Error("MANAGER_ATTENTION_REPLY_RECONCILIATION_INVALID");
  }
  try {
    validateManagerReplyReconciliation(input.replyReconciliation);
  } catch {
    throw new Error("MANAGER_ATTENTION_REPLY_RECONCILIATION_INVALID");
  }
}

/** Match immutable result custody independently of object property order. */
function sameReplyReconciliation(left: ManagerReplyReconciliation | undefined, right: ManagerReplyReconciliation | undefined): boolean {
  return left === undefined || right === undefined ? left === right :
    left.rootSourceMessageId === right.rootSourceMessageId && left.resultMessageId === right.resultMessageId &&
    left.afterHumanMessageId === right.afterHumanMessageId && left.afterConversationMessageId === right.afterConversationMessageId;
}

/** Ignore observation time when matching the same logical failure; retain reason, context and correction-budget checks. */
function sameManagerTurnFailure(
  left: ManagerTurnFailure | undefined,
  right: ManagerTurnFailure | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  // The source ID already binds the logical failure and correction ordinal.
  // A replay observes it at a later time; preserve the first committed timestamp
  // (and consumed state), while still rejecting changed reason/context/budget.
  return JSON.stringify({ ...left, failedAt: undefined }) ===
    JSON.stringify({ ...right, failedAt: undefined });
}

/** Allow a portable different-agent suggestion only on a question; the hint grants no assignment authority. */
function validateSuggestedRespondent(
  update: ManagerConsultantUpdate | undefined,
): void {
  if (update?.suggestedRespondent === undefined) return;
  if (
    update.kind !== "question" ||
    update.suggestedRespondent === update.authorId ||
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(
      update.suggestedRespondent,
    )
  ) {
    throw new Error("MANAGER_ATTENTION_SUGGESTED_RESPONDENT_INVALID");
  }
}

/** Require the typed attention payload envelope before reading its stored snapshot. */
function readAttention(payload: object): ManagerAttentionState {
  const record = payload as { readonly type?: unknown; readonly snapshot?: unknown };
  if (
    record.type !== MANAGER_ATTENTION_EVENT_SCHEMA ||
    typeof record.snapshot !== "object" ||
    record.snapshot === null ||
    Array.isArray(record.snapshot)
  ) {
    throw new Error("MANAGER_ATTENTION_EVENT_INVALID");
  }
  const state = record.snapshot as ManagerAttentionState;
  validateReplyReconciliationAttention(state);
  return state;
}

/** Decode a typed receipt and supply an explicit missing-reason label for historical records. */
function readCommandReceipt(payload: object): ManagerCommandReceipt {
  const record = payload as { readonly type?: unknown; readonly receipt?: unknown };
  if (
    record.type !== MANAGER_COMMAND_RECEIPT_EVENT_SCHEMA ||
    typeof record.receipt !== "object" ||
    record.receipt === null ||
    Array.isArray(record.receipt)
  ) {
    throw new Error("MANAGER_COMMAND_RECEIPT_EVENT_INVALID");
  }
  const receipt = record.receipt as Omit<ManagerCommandReceipt, "reason"> & {
    readonly reason?: unknown;
  };
  return {
    ...receipt,
    reason: typeof receipt.reason === "string" && receipt.reason.trim()
      ? receipt.reason
      : "Legacy receipt: author reason was not recorded.",
  };
}

/** Materialize event-safe JSON, omitting undefined optional fields. */
function toJsonObject(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** A changed attempt ID, generation, prose or tool activity is not evidence of progress. */
export function managerSelfRecoveryEpisode(input: {
  readonly attention: ManagerAttentionState; readonly project: RegisteredProject;
  readonly task: WorkItemState; readonly humanSourceId?: string | undefined; readonly headCommit?: string | undefined;
}): string | undefined {
  const { attention, project, task } = input;
  const manager = project.team.manager;
  const owner = task.assignments.findLast(value => value.active)?.owner;
  const failure = attention.workActivationFailure ?? attention.consultantResponseFailure;
  const blocked = attention.consultantUpdate?.kind === "blocked" ? attention.consultantUpdate : undefined;
  if (!manager || task.projectId !== project.id || attention.projectId !== project.id ||
      owner?.kind !== "agent" || owner.id !== manager.id || task.executionContract?.humanDirection ||
      ["CLOSED", "CANCELLED"].includes(task.lifecycle) ||
      (failure?.agentId ?? blocked?.authorId) !== manager.id ||
      (failure?.workItemId ?? blocked?.workItemId) !== task.id) return undefined;
  return JSON.stringify(["self-recovery-v1", project.id, task.id, manager.id,
    manager.runtimeKind, manager.configuredModel, manager.providerProfileId, manager.executionBackendId,
    input.humanSourceId, input.headCommit, task.submissions.at(-1)?.id,
    task.evidence, failure?.reasonCode ?? "owner-blocked"]);
}
