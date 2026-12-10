/** Approval state parks an exact action and records one decision, expiry or cancellation; callers persist transitions and enforce actor permissions. */
import type { CommittedDomainEvent, JsonObject } from "./platform-event.js";

export const APPROVAL_EVENT_SCHEMA = "orchestra.approval.transitioned.v1";

export type ApprovalWireDecision = "approve" | "deny" | "request_changes";
export type ApprovalOutcome =
  | "APPROVE_ONCE"
  | "DENY"
  | "REQUEST_CHANGES"
  | "EXPIRED"
  | "CANCELLED";
export type TimeoutOutcome = "deny" | "pause" | "fail";
export type ApprovalStatus = "PENDING" | "DECIDED" | "EXPIRED" | "CANCELLED";

/** Opaque reason or requested-change reference retained with a decision. */
export interface ApprovalResourceRef {
  readonly type: string;
  readonly id: string;
  readonly version?: number;
}

const WIRE_TO_OUTCOME: Readonly<Record<ApprovalWireDecision, ApprovalOutcome>> = {
  approve: "APPROVE_ONCE",
  deny: "DENY",
  request_changes: "REQUEST_CHANGES",
};

/** Signals invalid lifecycle, expiry or replay state. */
export class ApprovalInvariantError extends Error {
  override readonly name = "ApprovalInvariantError";
}

/** Rejects a decision presented for different action content than the parked request. */
export class ApprovalHashMismatchError extends Error {
  override readonly name = "ApprovalHashMismatchError";

  /** Explains that approval cannot be transferred to changed action content. */
  constructor() {
    super("the presented action hash does not match the parked approval action");
  }
}

/** Prevents the requesting principal from deciding its own approval. */
export class SelfApprovalError extends Error {
  override readonly name = "SelfApprovalError";

  /** Reports the requester/decider identity conflict. */
  constructor() {
    super("the requester cannot decide its own approval");
  }
}

/** Versioned parked action and decision metadata; the action remains unchanged across settlement. */
export interface ApprovalState {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly version: number;
  readonly status: ApprovalStatus;
  readonly actionHash: string;
  /** Exact normalized, resumable action. Orchestra never edits or substitutes it. */
  readonly parkedAction: JsonObject;
  readonly resourceVersion: number;
  readonly requesterId: string;
  readonly riskClass: "low" | "medium" | "high" | "critical";
  readonly policyDecisionRef: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly timeoutOutcome: TimeoutOutcome;
  readonly outcome?: ApprovalOutcome;
  readonly deciderId?: string;
  readonly decidedAt?: string;
  readonly decisionIdempotencyKey?: string;
  readonly reasonRef?: ApprovalResourceRef;
  readonly changesRef?: ApprovalResourceRef;
  readonly cancellationReasonRef?: string;
}

/** Full next approval state and prior version for a durable conditional append. */
export interface ApprovalTransition {
  readonly type: typeof APPROVAL_EVENT_SCHEMA;
  readonly action: string;
  readonly previousVersion: number;
  readonly state: ApprovalState;
}

/** Exact action/hash and timeout policy supplied after application policy evaluation. */
export interface RequestApprovalInput {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly actionHash: string;
  readonly parkedAction: JsonObject;
  readonly resourceVersion: number;
  readonly requesterId: string;
  readonly riskClass: ApprovalState["riskClass"];
  readonly policyDecisionRef: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly timeoutOutcome: TimeoutOutcome;
}

/** Validates timeout policy and request/expiry ordering, then clones the parked action into pending state. */
export function requestApproval(input: RequestApprovalInput): ApprovalTransition {
  if (!(["deny", "pause", "fail"] as const).includes(input.timeoutOutcome)) {
    throw new ApprovalInvariantError("invalid approval timeout outcome");
  }
  const requestedAt = Date.parse(input.requestedAt);
  const expiresAt = Date.parse(input.expiresAt);
  if (
    !Number.isFinite(requestedAt) ||
    !Number.isFinite(expiresAt) ||
    requestedAt >= expiresAt
  ) {
    throw new ApprovalInvariantError("approval expiry must follow its request time");
  }
  const state: ApprovalState = {
    aggregateId: input.aggregateId,
    tenantId: input.tenantId,
    projectId: input.projectId,
    version: 1,
    status: "PENDING",
    actionHash: input.actionHash,
    parkedAction: structuredClone(input.parkedAction),
    resourceVersion: input.resourceVersion,
    requesterId: input.requesterId,
    riskClass: input.riskClass,
    policyDecisionRef: input.policyDecisionRef,
    requestedAt: input.requestedAt,
    expiresAt: input.expiresAt,
    timeoutOutcome: input.timeoutOutcome,
  };
  return transition("requested", 0, state);
}

/** Decision bound to the presented action hash and an authenticated decider with a retry identity. */
export interface DecideApprovalInput {
  readonly decision: ApprovalWireDecision;
  readonly presentedActionHash: string;
  readonly deciderId: string;
  readonly decidedAt: string;
  readonly decisionIdempotencyKey: string;
  readonly reasonRef?: ApprovalResourceRef;
  readonly changesRef?: ApprovalResourceRef;
}

/** Requires pending state, exact action hash, a pre-expiry decision time and a different principal from the requester. */
export function decideApproval(
  state: ApprovalState,
  input: DecideApprovalInput,
): ApprovalTransition {
  if (state.status !== "PENDING") {
    throw new ApprovalInvariantError(`cannot decide a ${state.status} approval`);
  }
  if (input.presentedActionHash !== state.actionHash) {
    throw new ApprovalHashMismatchError();
  }
  const decidedAt = Date.parse(input.decidedAt);
  if (!Number.isFinite(decidedAt) || decidedAt >= Date.parse(state.expiresAt)) {
    throw new ApprovalInvariantError("an expired approval cannot be decided");
  }
  if (input.deciderId === state.requesterId) throw new SelfApprovalError();
  return transition(`decided:${input.decision}`, state.version, {
    ...state,
    version: state.version + 1,
    status: "DECIDED",
    outcome: WIRE_TO_OUTCOME[input.decision],
    deciderId: input.deciderId,
    decidedAt: input.decidedAt,
    decisionIdempotencyKey: input.decisionIdempotencyKey,
    ...(input.reasonRef === undefined ? {} : { reasonRef: input.reasonRef }),
    ...(input.changesRef === undefined ? {} : { changesRef: input.changesRef }),
  });
}

/** Records expiry of a pending request and retains the configured timeout consequence for the application. */
export function expireApproval(
  state: ApprovalState,
  currentTime: string,
): ApprovalTransition {
  if (state.status !== "PENDING") {
    throw new ApprovalInvariantError(`cannot expire a ${state.status} approval`);
  }
  if (Date.parse(currentTime) < Date.parse(state.expiresAt)) {
    throw new ApprovalInvariantError("approval has not reached its expiry");
  }
  return transition(`expired:${state.timeoutOutcome}`, state.version, {
    ...state,
    version: state.version + 1,
    status: "EXPIRED",
    outcome: "EXPIRED",
  });
}

/** Records cancellation of a pending request; authorization of the cancelling principal belongs to the caller. */
export function cancelApproval(
  state: ApprovalState,
  cancelledBy: string,
  reasonRef: string,
): ApprovalTransition {
  if (state.status !== "PENDING") {
    throw new ApprovalInvariantError(`cannot cancel a ${state.status} approval`);
  }
  return transition("cancelled", state.version, {
    ...state,
    version: state.version + 1,
    status: "CANCELLED",
    outcome: "CANCELLED",
    deciderId: cancelledBy,
    cancellationReasonRef: reasonRef,
  });
}

/** Replays detached state snapshots from a nonempty history with positive, contiguous versions. */
export function replayApproval(
  events: readonly Pick<CommittedDomainEvent, "schema" | "payload">[],
): ApprovalState {
  if (events.length === 0) {
    throw new ApprovalInvariantError("cannot replay an empty approval");
  }
  let expectedVersion: number | undefined;
  let state: ApprovalState | undefined;
  for (const event of events) {
    if (event.schema !== APPROVAL_EVENT_SCHEMA) {
      throw new ApprovalInvariantError("unexpected approval event schema");
    }
    const payload = event.payload as unknown as {
      readonly action?: unknown;
      readonly state?: ApprovalState;
    };
    if (typeof payload.action !== "string" || payload.state === undefined) {
      throw new ApprovalInvariantError("invalid approval event payload");
    }
    if (
      !Number.isSafeInteger(payload.state.version) ||
      payload.state.version < 1 ||
      (expectedVersion !== undefined && payload.state.version !== expectedVersion)
    ) {
      throw new ApprovalInvariantError(
        `approval event version gap: expected ${expectedVersion ?? "a positive version"}, got ${payload.state.version}`,
      );
    }
    state = structuredClone(payload.state);
    expectedVersion = payload.state.version + 1;
  }
  return state!;
}

/** Persists action and full state; the event store provides aggregate identity and sequencing. */
export function approvalPayload(transitionValue: ApprovalTransition): JsonObject {
  return {
    action: transitionValue.action,
    state: transitionValue.state as unknown as JsonObject,
  };
}

/** Constructs the common typed event envelope for accepted approval transitions. */
function transition(
  action: string,
  previousVersion: number,
  state: ApprovalState,
): ApprovalTransition {
  return { type: APPROVAL_EVENT_SCHEMA, action, previousVersion, state };
}
