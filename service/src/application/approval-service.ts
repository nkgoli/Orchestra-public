/** Persist approval transitions with optimistic versions and idempotency receipts. Domain rules decide the approval outcome; this service records it and does not execute the parked action. */
import {
  APPROVAL_EVENT_SCHEMA,
  approvalPayload,
  cancelApproval,
  decideApproval,
  expireApproval,
  replayApproval,
  requestApproval,
  type ActorRef,
  type ApprovalState,
  type ApprovalResourceRef,
  type ApprovalTransition,
  type ApprovalWireDecision,
  type JsonObject,
  type TimeoutOutcome,
} from "../domain/index.js";
import type {
  AppendDomainEventResult,
  ClockPort,
  EventStorePort,
  IdGeneratorPort,
} from "../ports/index.js";

export interface ApprovalServiceDependencies {
  readonly events: EventStorePort;
  readonly clock: ClockPort;
  readonly eventIds: IdGeneratorPort;
}

export interface ApprovalAuthority {
  readonly tenantId: string;
  readonly projectId: string;
  readonly actor: ActorRef;
  readonly correlationId: string;
  readonly classification: readonly string[];
}

interface ApprovalCommand {
  readonly aggregateId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly idempotencyFingerprint: string;
}

export interface RequestApprovalCommand extends ApprovalCommand {
  readonly actionHash: string;
  readonly parkedAction: JsonObject;
  readonly resourceVersion: number;
  readonly riskClass: ApprovalState["riskClass"];
  readonly policyDecisionRef: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly timeoutOutcome: TimeoutOutcome;
}

export interface DecideApprovalCommand extends ApprovalCommand {
  readonly decision: ApprovalWireDecision;
  readonly actionHash: string;
  readonly reasonRef?: ApprovalResourceRef;
  readonly changesRef?: ApprovalResourceRef;
}

export interface ExpireApprovalCommand extends ApprovalCommand {}

export interface CancelApprovalCommand extends ApprovalCommand {
  readonly reasonRef: string;
}

export interface ApprovalCommandResult {
  readonly append: AppendDomainEventResult;
  readonly state: ApprovalState;
}

/** Hide missing approvals and cross-project mutation targets behind the same lookup error. */
export class ApprovalNotFoundError extends Error {
  override readonly name = "ApprovalNotFoundError";
}

/** Report stale versions or reuse of an idempotency key for different approval input. */
export class ApprovalConflictError extends Error {
  override readonly name = "ApprovalConflictError";
}

/** Replay approval aggregates and persist their requested, decided, expired or cancelled transitions. */
export class ApprovalService {
  readonly #dependencies: ApprovalServiceDependencies;

  /** Inject event persistence, authoritative time and event identity generation. */
  constructor(dependencies: ApprovalServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** Replay the tenant-scoped approval history, failing when no aggregate exists. */
  async load(tenantId: string, aggregateId: string): Promise<ApprovalState> {
    const history = await this.#dependencies.events.loadAggregate({
      tenantId,
      aggregateType: "approval",
      aggregateId,
    });
    if (history.length === 0) throw new ApprovalNotFoundError(aggregateId);
    return replayApproval(history);
  }

  /** Create an approval only at version zero, returning the existing aggregate for a matching committed request. */
  async request(
    command: RequestApprovalCommand,
    authority: ApprovalAuthority,
  ): Promise<ApprovalCommandResult> {
    if (command.expectedVersion !== 0) {
      throw new ApprovalConflictError("approval request requires expected version zero");
    }
    const receipt = await this.#receipt(command, authority);
    if (receipt !== undefined) {
      return { append: receipt, state: await this.load(authority.tenantId, command.aggregateId) };
    }
    const transitionValue = requestApproval({
      aggregateId: command.aggregateId,
      tenantId: authority.tenantId,
      projectId: authority.projectId,
      actionHash: command.actionHash,
      parkedAction: command.parkedAction,
      resourceVersion: command.resourceVersion,
      requesterId: authority.actor.id,
      riskClass: command.riskClass,
      policyDecisionRef: command.policyDecisionRef,
      requestedAt: command.requestedAt,
      expiresAt: command.expiresAt,
      timeoutOutcome: command.timeoutOutcome,
    });
    return this.#commit(command, authority, transitionValue);
  }

  /** Apply a decision against the presented action hash using server time and the command’s actor. */
  async decide(
    command: DecideApprovalCommand,
    authority: ApprovalAuthority,
  ): Promise<ApprovalCommandResult> {
    return this.#mutate(command, authority, (state) => decideApproval(state, {
      decision: command.decision,
      presentedActionHash: command.actionHash,
      deciderId: authority.actor.id,
      decidedAt: this.#dependencies.clock.now(),
      decisionIdempotencyKey: command.idempotencyKey,
      ...(command.reasonRef === undefined ? {} : { reasonRef: command.reasonRef }),
      ...(command.changesRef === undefined ? {} : { changesRef: command.changesRef }),
    }));
  }

  /** Ask the domain to apply the stored timeout policy at the current server time. */
  async expire(
    command: ExpireApprovalCommand,
    authority: ApprovalAuthority,
  ): Promise<ApprovalCommandResult> {
    return this.#mutate(command, authority, (state) =>
      expireApproval(state, this.#dependencies.clock.now()));
  }

  /** Record cancellation with its actor and reason, subject to the domain lifecycle rules. */
  async cancel(
    command: CancelApprovalCommand,
    authority: ApprovalAuthority,
  ): Promise<ApprovalCommandResult> {
    return this.#mutate(command, authority, (state) =>
      cancelApproval(state, authority.actor.id, command.reasonRef));
  }

  /** Check project scope, reuse committed receipts and require the expected version before evaluating a new transition. */
  async #mutate(
    command: ApprovalCommand,
    authority: ApprovalAuthority,
    apply: (state: ApprovalState) => ApprovalTransition,
  ): Promise<ApprovalCommandResult> {
    const receipt = await this.#receipt(command, authority);
    const state = await this.load(authority.tenantId, command.aggregateId);
    this.#assertProject(state, authority);
    if (receipt !== undefined) return { append: receipt, state };
    if (state.version !== command.expectedVersion) {
      throw new ApprovalConflictError("approval version changed");
    }
    return this.#commit(command, authority, apply(state));
  }

  /** Distinguish an absent request from a committed replay or conflicting reuse of its key. */
  async #receipt(
    command: ApprovalCommand,
    authority: ApprovalAuthority,
  ): Promise<Exclude<AppendDomainEventResult, { readonly status: "appended" | "versionConflict" }> | undefined> {
    const receipt = await this.#dependencies.events.readIdempotencyReceipt({
      tenantId: authority.tenantId,
      aggregateType: "approval",
      aggregateId: command.aggregateId,
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
    });
    if (receipt.status === "absent") return undefined;
    if (receipt.status === "idempotencyConflict") {
      throw new ApprovalConflictError("approval idempotency key conflict");
    }
    return receipt;
  }

  /** Append the transition at its prior version; reload durable state on deduplication and surface concurrent-write conflicts. */
  async #commit(
    command: ApprovalCommand,
    authority: ApprovalAuthority,
    transitionValue: ApprovalTransition,
  ): Promise<ApprovalCommandResult> {
    const append = await this.#dependencies.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: command.idempotencyFingerprint,
      expectedVersion: transitionValue.previousVersion,
      event: {
        id: this.#dependencies.eventIds.nextId(),
        schema: APPROVAL_EVENT_SCHEMA,
        tenantId: authority.tenantId,
        aggregateType: "approval",
        aggregateId: transitionValue.state.aggregateId,
        projectId: authority.projectId,
        occurredAt: this.#dependencies.clock.now(),
        actor: authority.actor,
        correlationId: authority.correlationId,
        classification: authority.classification,
        payload: approvalPayload(transitionValue),
      },
    });
    if (append.status === "versionConflict") {
      throw new ApprovalConflictError("approval version changed");
    }
    if (append.status === "idempotencyConflict") {
      throw new ApprovalConflictError("approval idempotency key conflict");
    }
    return {
      append,
      state: append.status === "deduplicated"
        ? await this.load(authority.tenantId, command.aggregateId)
        : transitionValue.state,
    };
  }

  /** Prevent a mutation from revealing an approval belonging to another project. */
  #assertProject(state: ApprovalState, authority: ApprovalAuthority): void {
    if (state.projectId !== authority.projectId) {
      throw new ApprovalNotFoundError(state.aggregateId);
    }
  }
}
