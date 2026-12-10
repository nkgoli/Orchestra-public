/** Consultation event state records each selected participant's response or failure and advances only the authored discussion rounds. */
import type { CommittedDomainEvent } from "./platform-event.js";
import { parseHumanTaskFollowupDecision, type HumanTaskFollowupDecision } from "./human-task-followup.js";
import type {
  ConsultationSpecification,
} from "./project-lead.js";

export const CONSULTATION_EVENT_SCHEMA = "orchestra.consultation.changed.v1";

/** Attributable finding and evidence references; the consultation does not independently verify the cited material. */
export interface ConsultationFinding {
  readonly key: string;
  readonly statement: string;
  readonly evidenceRefs: readonly string[];
}

/** Preserves a participant's differing position and supporting rationale alongside the recommendation. */
export interface ConsultationDissent {
  readonly position: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
}

/** One participant's typed contribution, optional usage and inert Task-follow-up recommendation. */
export interface ConsultationResponse {
  /** ADR-183: inert outside the matching authenticated human Task-reply envelope. */
  readonly taskFollowup?: HumanTaskFollowupDecision;
  readonly responseId: string;
  readonly participantId: string;
  readonly round: number;
  readonly recommendation: string;
  readonly findings: readonly ConsultationFinding[];
  readonly risks: readonly ConsultationFinding[];
  readonly openQuestions: readonly ConsultationFinding[];
  readonly dissent?: ConsultationDissent;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costMinor?: number;
  readonly completedAt: string;
}

/** Records a participant failure for a particular round without fabricating a response. */
export interface ConsultationFailure {
  readonly participantId: string;
  /** Missing only on pre-Planning-Studio v1 records, which are round one. */
  readonly round?: number;
  readonly reasonCode: string;
  readonly failedAt: string;
}

/** Versioned run history bound to a source message, context receipt and exact authored participant specification. */
export interface ConsultationRunState {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly contextReceiptId: string;
  readonly version: number;
  readonly status: "active" | "completed" | "needsDecision";
  /** Missing only on pre-Planning-Studio v1 records, which are round one. */
  readonly currentRound?: number;
  readonly specification: ConsultationSpecification;
  readonly responses: readonly ConsultationResponse[];
  readonly failures: readonly ConsultationFailure[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
}

export type ConsultationRunAction = "created" | "responseRecorded" | "failureRecorded";

/** Full next state and previous version for optimistic append to the consultation stream. */
export interface ConsultationRunTransition {
  readonly type: typeof CONSULTATION_EVENT_SCHEMA;
  readonly action: ConsultationRunAction;
  readonly previousVersion: number;
  readonly state: ConsultationRunState;
}

/** Signals invalid consultation bindings, participant updates or replay history. */
export class ConsultationInvariantError extends Error {
  override readonly name = "ConsultationInvariantError";
}

/** Starts round one after validating run/project bindings and a nonempty participant list; the specification is cloned for durable state. */
export function createConsultationRun(input: {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly sourceMessageId: string;
  readonly contextReceiptId: string;
  readonly specification: ConsultationSpecification;
  readonly createdAt: string;
}): ConsultationRunTransition {
  for (const value of [
    input.id,
    input.tenantId,
    input.projectId,
    input.sourceMessageId,
    input.contextReceiptId,
    input.createdAt,
  ]) requireText(value);
  requireInstant(input.createdAt);
  if (
    input.specification.consultationId !== input.id ||
    input.specification.projectId !== input.projectId ||
    input.specification.participants.length === 0
  ) {
    throw new ConsultationInvariantError("consultation specification binding is invalid");
  }
  return {
    type: CONSULTATION_EVENT_SCHEMA,
    action: "created",
    previousVersion: 0,
    state: {
      id: input.id,
      tenantId: input.tenantId,
      projectId: input.projectId,
      sourceMessageId: input.sourceMessageId,
      contextReceiptId: input.contextReceiptId,
      version: 1,
      status: "active",
      currentRound: 1,
      specification: structuredClone(input.specification),
      responses: [],
      failures: [],
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    },
  };
}

/** Appends one unsettled participant response; Planning Studio advances a fully successful round within the authored round limit. */
export function recordConsultationResponse(
  state: ConsultationRunState,
  response: ConsultationResponse,
): ConsultationRunTransition {
  expectActive(state);
  validateResponse(state, response);
  const responses = [...state.responses, structuredClone(response)];
  const round = state.currentRound ?? 1;
  const planningStudio = state.specification.interactionMode === "planningStudio";
  const settled = planningStudio
    ? settledParticipantsForRound(responses, state.failures, round)
    : new Set([
        ...responses.map(({ participantId }) => participantId),
        ...state.failures.map(({ participantId }) => participantId),
      ]);
  const completedRound = settled.size === state.specification.participants.length;
  const roundFailed = state.failures.some((failure) => (failure.round ?? 1) === round);
  const advance = planningStudio && completedRound && !roundFailed &&
    round < state.specification.bounds.maxRounds;
  const terminal = completedRound && !advance;
  const status = terminal
    ? roundFailed ? "needsDecision" : "completed"
    : "active";
  return {
    type: CONSULTATION_EVENT_SCHEMA,
    action: "responseRecorded",
    previousVersion: state.version,
    state: {
      ...state,
      version: state.version + 1,
      status,
      currentRound: advance ? round + 1 : round,
      responses,
      updatedAt: response.completedAt,
      ...(terminal
        ? { completedAt: response.completedAt }
        : {}),
    },
  };
}

/** Settles one participant as failed in the current round; once all settle, the run needs a decision instead of advancing. */
export function recordConsultationFailure(
  state: ConsultationRunState,
  failure: ConsultationFailure,
): ConsultationRunTransition {
  expectActive(state);
  requireParticipant(state, failure.participantId);
  const round = state.currentRound ?? 1;
  if ((failure.round ?? round) !== round) {
    throw new ConsultationInvariantError("consultation failure round is out of bounds");
  }
  requireText(failure.reasonCode);
  requireInstant(failure.failedAt);
  if (
    state.responses.some(({ participantId, round: responseRound }) =>
      participantId === failure.participantId && responseRound === round) ||
    state.failures.some(({ participantId, round: failureRound }) =>
      participantId === failure.participantId && (failureRound ?? 1) === round)
  ) {
    throw new ConsultationInvariantError("consultation participant is already settled");
  }
  const failures = [...state.failures, structuredClone({ ...failure, round })];
  const planningStudio = state.specification.interactionMode === "planningStudio";
  const settled = planningStudio
    ? settledParticipantsForRound(state.responses, failures, round)
    : new Set([
        ...state.responses.map(({ participantId }) => participantId),
        ...failures.map(({ participantId }) => participantId),
      ]);
  const completed = settled.size === state.specification.participants.length;
  return {
    type: CONSULTATION_EVENT_SCHEMA,
    action: "failureRecorded",
    previousVersion: state.version,
    state: {
      ...state,
      version: state.version + 1,
      status: completed ? "needsDecision" : "active",
      currentRound: round,
      failures,
      updatedAt: failure.failedAt,
      ...(completed ? { completedAt: failure.failedAt } : {}),
    },
  };
}

/** Serializes the state-bearing event fields; aggregate sequencing supplies the previous version during replay. */
export function consultationPayload(transition: ConsultationRunTransition) {
  return {
    type: transition.type,
    action: transition.action,
    state: transition.state,
  };
}

/** Rejects empty or noncontiguous histories and restores default round-one metadata for older stored records. */
export function replayConsultationRun(
  events: readonly CommittedDomainEvent[],
): ConsultationRunState {
  if (events.length === 0) {
    throw new ConsultationInvariantError("consultation history is empty");
  }
  let state: ConsultationRunState | undefined;
  for (const event of events) {
    const transition = readTransition(event);
    if (transition.previousVersion !== (state?.version ?? 0)) {
      throw new ConsultationInvariantError("consultation history version is invalid");
    }
    state = normalizeLegacyState(transition.state);
  }
  return state!;
}

/** Validates the event envelope and derives its prior version from the committed aggregate sequence. */
function readTransition(event: CommittedDomainEvent): ConsultationRunTransition {
  const payload = event.payload as unknown as {
    readonly type?: unknown;
    readonly action?: unknown;
    readonly state?: unknown;
  };
  if (
    payload.type !== CONSULTATION_EVENT_SCHEMA ||
    !["created", "responseRecorded", "failureRecorded"].includes(String(payload.action)) ||
    typeof payload.state !== "object" ||
    payload.state === null
  ) {
    throw new ConsultationInvariantError("consultation event payload is invalid");
  }
  return {
    type: CONSULTATION_EVENT_SCHEMA,
    action: payload.action as ConsultationRunAction,
    previousVersion: event.aggregate.sequence - 1,
    state: payload.state as ConsultationRunState,
  };
}

/** Checks authorized participation, round limits, duplicate settlement, bounded response text and optional nonnegative usage. */
function validateResponse(
  state: ConsultationRunState,
  response: ConsultationResponse,
): void {
  if (response.taskFollowup !== undefined) parseHumanTaskFollowupDecision(response.taskFollowup);
  requireParticipant(state, response.participantId);
  for (const value of [response.responseId, response.recommendation, response.completedAt]) {
    requireText(value);
  }
  requireInstant(response.completedAt);
  if (response.round < 1 || response.round > state.specification.bounds.maxRounds) {
    throw new ConsultationInvariantError("consultation response round is out of bounds");
  }
  if (
    state.specification.interactionMode === "planningStudio" &&
    response.round !== (state.currentRound ?? 1)
  ) {
    throw new ConsultationInvariantError("consultation response round is not current");
  }
  if (
    state.responses.some(
      ({ participantId, round }) =>
        participantId === response.participantId && round === response.round,
    ) ||
    state.failures.some(({ participantId, round }) =>
      participantId === response.participantId && (round ?? 1) === response.round)
  ) {
    throw new ConsultationInvariantError("consultation participant is already settled");
  }
  for (const finding of [
    ...response.findings,
    ...response.risks,
    ...response.openQuestions,
  ]) {
    requireText(finding.key);
    requireText(finding.statement);
    finding.evidenceRefs.forEach(requireText);
  }
  if (response.dissent !== undefined) {
    requireText(response.dissent.position);
    requireText(response.dissent.rationale);
    response.dissent.evidenceRefs.forEach(requireText);
  }
  for (const usage of [response.inputTokens, response.outputTokens, response.costMinor]) {
    if (usage !== undefined && (!Number.isSafeInteger(usage) || usage < 0)) {
      throw new ConsultationInvariantError("consultation usage is invalid");
    }
  }
}

/** Counts distinct responding or failed participants only within the selected Planning Studio round. */
function settledParticipantsForRound(
  responses: readonly ConsultationResponse[],
  failures: readonly ConsultationFailure[],
  round: number,
): Set<string> {
  return new Set([
    ...responses.filter((response) => response.round === round)
      .map(({ participantId }) => participantId),
    ...failures.filter((failure) => (failure.round ?? 1) === round)
      .map(({ participantId }) => participantId),
  ]);
}

/** Makes omitted pre-Planning-Studio round fields explicit without altering stored response content. */
function normalizeLegacyState(state: ConsultationRunState): ConsultationRunState {
  return {
    ...state,
    currentRound: state.currentRound ?? 1,
    failures: state.failures.map((failure) => ({
      ...failure,
      round: failure.round ?? 1,
    })),
  };
}

/** Prevents updates after the run has completed or reached a decision boundary. */
function expectActive(state: ConsultationRunState): void {
  if (state.status !== "active") {
    throw new ConsultationInvariantError("consultation is not active");
  }
}

/** Allows contributions only from logical agent IDs explicitly named in the run specification. */
function requireParticipant(state: ConsultationRunState, participantId: string): void {
  if (
    !state.specification.participants.some(
      ({ logicalAgentId }) => logicalAgentId === participantId,
    )
  ) {
    throw new ConsultationInvariantError("consultation participant is not authorized");
  }
}

/** Bounds nonblank consultation text to 12000 characters without changing its content. */
function requireText(value: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 12_000) {
    throw new ConsultationInvariantError("consultation text is invalid");
  }
}

/** Requires a parseable timestamp; canonical timestamp formatting is not enforced by this helper. */
function requireInstant(value: string): void {
  if (!Number.isFinite(Date.parse(value))) {
    throw new ConsultationInvariantError("consultation instant is invalid");
  }
}
