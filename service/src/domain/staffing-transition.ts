/** ADR-040: pure staffing transition decisions and event replay.
 * The application commits predecessor fencing, successor identity and grant swap together.
 */

export const TRANSITION_STATES = [
  "proposed",
  "evaluating",
  "acceptanceRequired",
  "approvalRequired",
  "scheduled",
  "quiescing",
  "applying",
  "verifying",
  "active",
  "rejected",
  "cancelled",
  "failed",
  "rolledBack",
  "pausedForDecision",
] as const;

export type TransitionState = (typeof TRANSITION_STATES)[number];

/** States after which the predecessor is fenced and cutover has committed. */
const POST_CUTOVER: ReadonlySet<TransitionState> = new Set([
  "verifying",
  "active",
  "failed",
  "rolledBack",
]);

const TERMINAL: ReadonlySet<TransitionState> = new Set([
  "active",
  "rejected",
  "cancelled",
  "failed",
  "rolledBack",
]);

/** Identifies settled transitions that reject further commands. */
export function isTerminal(state: TransitionState): boolean {
  return TERMINAL.has(state);
}

/** The safe point is declared at proposal and persisted, so it replays identically (§3). */
export const SAFE_POINT_BOUNDARIES = [
  "idle",
  "endOfTurn",
  "checkpoint",
  "workItemComplete",
  "timeBoundary",
] as const;

export type SafePointBoundary = (typeof SAFE_POINT_BOUNDARIES)[number];

/** Human-authorized proposal that fixes the predecessor, role versions and safe-point boundary before cutover. */
export interface TransitionProposal {
  readonly transitionId: string;
  readonly scopeId: string;
  /** Must be an authenticated human subject (§2). */
  readonly requestedBy: string;
  /**
   * The attempt currently holding the duty, bound at proposal time.
   *
   * Persisted rather than supplied at cutover: a caller that could name the attempt to
   * revoke at cutover time could revoke an unrelated one (§2's server-derived authority
   * boundary). Binding it here means the revocation target is decided by the same
   * authenticated act that decided the transition.
   */
  readonly predecessorAttemptId: string;
  readonly sourceRoleVersion: string;
  readonly targetRoleVersion: string;
  readonly boundary: SafePointBoundary;
  readonly idempotencyKey: string;
  readonly expectedVersions: Readonly<Record<string, number>>;
}

/** Versioned transition state; grantSwap and predecessorFenced record the committed authority cutover. */
export interface TransitionModel {
  readonly transitionId: string;
  readonly scopeId: string;
  readonly state: TransitionState;
  readonly version: number;
  readonly boundary: SafePointBoundary;
  /**
   * Authority bindings, fixed at proposal and never re-supplied.
   *
   * The cutover derives what it revokes and what it grants from these fields alone. A
   * cutover command carrying its own predecessor or target role would let a later caller
   * revoke a different attempt or grant a wider role than the one approved (§2, ADR-041 §5).
   */
  readonly predecessorAttemptId: string;
  readonly sourceRoleVersion: string;
  readonly targetRoleVersion: string;
  /**
   * Authoritative grant swap committed in the same event as the predecessor fence and
   * successor attempt (ADR-040 §4). External credential removal/creation merely
   * materializes this generation after commit.
   */
  readonly grantSwap: {
    readonly generation: number;
    readonly predecessorAttemptId: string;
    readonly successorAttemptId: string;
    readonly targetRoleVersion: string;
  } | undefined;
  /** Set once cutover commits; the predecessor never resumes afterwards (§6). */
  readonly predecessorFenced: boolean;
  readonly successorAttemptId: string | undefined;
  /** Pre-computed before cutover; rollback proceeds only while it stays valid (§6). */
  readonly rollbackPlanValid: boolean;
  readonly reason: string | undefined;
}

export type TransitionCommand =
  | { readonly kind: "evaluate" }
  | { readonly kind: "evaluated"; readonly outcome: "eligible" | "needsAcceptance" | "needsApproval" | "ineligible"; readonly reason?: string }
  | { readonly kind: "accept" }
  | { readonly kind: "decline"; readonly reason: string }
  | { readonly kind: "approve" }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "boundaryReached" }
  | { readonly kind: "quiesced" }
  | { readonly kind: "quiesceTimeout" }
  /** Re-evaluation immediately before cutover (ADR-041 §6). */
  | { readonly kind: "cutoverRefused"; readonly reason: string }
  | { readonly kind: "cutoverCommitted"; readonly successorAttemptId: string }
  | { readonly kind: "verified" }
  | { readonly kind: "verificationFailed"; readonly reason: string }
  | { readonly kind: "rollbackPlanInvalidated" }
  | { readonly kind: "cancel" };

export type TransitionRejection =
  | "invalidTransition"
  | "versionMismatch"
  | "alreadyTerminal"
  | "cutoverAlreadyCommitted";

export type TransitionResult =
  | { readonly ok: true; readonly model: TransitionModel }
  | { readonly ok: false; readonly rejection: TransitionRejection };

/** Creates version-zero proposal state without fencing the predecessor or inventing a successor. */
export function propose(proposal: TransitionProposal): TransitionModel {
  return {
    transitionId: proposal.transitionId,
    scopeId: proposal.scopeId,
    state: "proposed",
    version: 0,
    boundary: proposal.boundary,
    predecessorAttemptId: proposal.predecessorAttemptId,
    sourceRoleVersion: proposal.sourceRoleVersion,
    targetRoleVersion: proposal.targetRoleVersion,
    grantSwap: undefined,
    predecessorFenced: false,
    successorAttemptId: undefined,
    rollbackPlanValid: true,
    reason: undefined,
  };
}

/** Returns a new model with one version increment while preserving unspecified transition state. */
function advance(
  model: TransitionModel,
  state: TransitionState,
  patch: Partial<TransitionModel> = {},
): TransitionResult {
  return {
    ok: true,
    model: { ...model, ...patch, state, version: model.version + 1 },
  };
}

/** Returns a refusal without changing the model or producing a transition event. */
const reject = (rejection: TransitionRejection): TransitionResult => ({
  ok: false,
  rejection,
});

/** Checks the expected version before lifecycle rules, then returns either one new state or a refusal with no state change. */
export function applyCommand(
  model: TransitionModel,
  command: TransitionCommand,
  expectedVersion: number,
): TransitionResult {
  if (expectedVersion !== model.version) return reject("versionMismatch");
  if (isTerminal(model.state)) return reject("alreadyTerminal");

  switch (command.kind) {
    case "cancel":
      // Cancel is available at every pre-cutover state and fails closed afterwards (§7).
      if (POST_CUTOVER.has(model.state) || model.state === "applying") {
        return reject("cutoverAlreadyCommitted");
      }
      return advance(model, "cancelled");

    case "evaluate":
      return model.state === "proposed"
        ? advance(model, "evaluating")
        : reject("invalidTransition");

    case "evaluated": {
      if (model.state !== "evaluating") return reject("invalidTransition");
      switch (command.outcome) {
        case "eligible":
          return advance(model, "scheduled");
        case "needsAcceptance":
          return advance(model, "acceptanceRequired");
        case "needsApproval":
          return advance(model, "approvalRequired");
        case "ineligible":
          return advance(model, "rejected", { reason: command.reason });
      }
      return reject("invalidTransition");
    }

    case "accept":
      // Acceptance is consent to a duty, never authorization for its grants (§2), so it
      // can only move toward approval or scheduling — never straight to applying.
      return model.state === "acceptanceRequired"
        ? advance(model, "approvalRequired")
        : reject("invalidTransition");

    case "decline":
      return model.state === "acceptanceRequired"
        ? advance(model, "rejected", { reason: command.reason })
        : reject("invalidTransition");

    case "approve":
      return model.state === "approvalRequired"
        ? advance(model, "scheduled")
        : reject("invalidTransition");

    case "deny":
      return model.state === "approvalRequired"
        ? advance(model, "rejected", { reason: command.reason })
        : reject("invalidTransition");

    case "boundaryReached":
      return model.state === "scheduled"
        ? advance(model, "quiescing")
        : reject("invalidTransition");

    case "quiesced":
      return model.state === "quiescing"
        ? advance(model, "applying")
        : reject("invalidTransition");

    case "quiesceTimeout":
      // §3: a timeout pauses. It never partially applies.
      return model.state === "quiescing"
        ? advance(model, "pausedForDecision", { reason: "QUIESCE_TIMEOUT" })
        : reject("invalidTransition");

    case "cutoverRefused":
      // ADR-041 §6: re-evaluation before APPLYING found a material change.
      return model.state === "applying"
        ? advance(model, "pausedForDecision", { reason: command.reason })
        : reject("invalidTransition");

    case "cutoverCommitted":
      // The single transaction committed: predecessor fenced and successor created
      // together, so neither dual authority nor an orphaned owner is representable (§4).
      return model.state === "applying"
        ? advance(model, "verifying", {
            predecessorFenced: true,
            successorAttemptId: command.successorAttemptId,
            grantSwap: {
              generation: model.version + 1,
              predecessorAttemptId: model.predecessorAttemptId,
              successorAttemptId: command.successorAttemptId,
              targetRoleVersion: model.targetRoleVersion,
            },
          })
        : reject("invalidTransition");

    case "verified":
      return model.state === "verifying"
        ? advance(model, "active")
        : reject("invalidTransition");

    case "verificationFailed": {
      if (model.state !== "verifying") return reject("invalidTransition");
      // §6: rollback only while the pre-computed plan is still policy-valid; otherwise
      // pause for a human. The predecessor stays fenced either way.
      return model.rollbackPlanValid
        ? advance(model, "rolledBack", { reason: command.reason })
        : advance(model, "pausedForDecision", { reason: command.reason });
    }

    case "rollbackPlanInvalidated":
      return advance(model, model.state, { rollbackPlanValid: false });
  }
}

/** Admits successor work only after activation and agreement across staffing, context, grants, lease and workflow binding. */
export function admitsWork(
  model: TransitionModel,
  agreement: {
    readonly committedStaffingState: boolean;
    readonly contextReceipt: boolean;
    readonly grants: boolean;
    readonly attemptLease: boolean;
    readonly workflowBinding: boolean;
  },
): boolean {
  return (
    model.state === "active" &&
    agreement.committedStaffingState &&
    agreement.contextReceipt &&
    agreement.grants &&
    agreement.attemptLease &&
    agreement.workflowBinding
  );
}

/** A fenced predecessor stays fenced through verification failure and rollback. */
export function predecessorMayAct(model: TransitionModel): boolean {
  return !model.predecessorFenced;
}

/** Uses transition identity and generation so replay after an uncertain commit names the same successor. */
export function deriveSuccessorAttemptId(
  transitionId: string,
  generation: number,
): string {
  return `${transitionId}:successor:${generation}`;
}

// ---------------------------------------------------------------------------
// Event sourcing (ADR-040 §4/§8, ADR-001)
//
// The pure machine above is the decision; everything below is how that decision
// becomes durable. The two are kept separate so the crash battery can replay a
// log and compare the recovered model against the original run without the
// domain ever touching a store.
// ---------------------------------------------------------------------------

export const STAFFING_EVENT_SCHEMA = "orchestra.staffing.transitioned.v1";

/** Signals a stored transition that cannot be replayed as a contiguous history. */
export class StaffingInvariantError extends Error {}

/** Full resulting model plus previous version for durable append; action is audit metadata rather than replay authority. */
export interface StaffingTransitionEvent {
  readonly type: typeof STAFFING_EVENT_SCHEMA;
  /** Human-readable action, for audit. Never used to reconstruct state. */
  readonly action: string;
  readonly previousVersion: number;
  readonly model: TransitionModel;
}

/** Wraps an already-decided model with its action and prior version for persistence. */
function event(
  action: string,
  previousVersion: number,
  model: TransitionModel,
): StaffingTransitionEvent {
  return { type: STAFFING_EVENT_SCHEMA, action, previousVersion, model };
}

/** Records the initial version-zero model; an empty log is not an implicit proposal. */
export function proposeEvent(proposal: TransitionProposal): StaffingTransitionEvent {
  return event("propose", 0, propose(proposal));
}

export type StaffingCommandResult =
  | { readonly ok: true; readonly event: StaffingTransitionEvent }
  | { readonly ok: false; readonly rejection: TransitionRejection };

/** Produces a durable event only for an accepted state transition. */
export function commandEvent(
  model: TransitionModel,
  command: TransitionCommand,
  expectedVersion: number,
): StaffingCommandResult {
  const result = applyCommand(model, command, expectedVersion);
  if (!result.ok) return result;
  return { ok: true, event: event(command.kind, model.version, result.model) };
}

/** Persisted replay payload; model versions establish transition order. */
interface StoredStaffingPayload {
  readonly action: string;
  readonly model: TransitionModel;
}

/** Replays full models in contiguous version order and rejects an empty or gapped history. */
export function replayStaffingTransition(
  events: readonly { readonly payload: unknown }[],
): TransitionModel {
  if (events.length === 0) {
    throw new StaffingInvariantError("cannot replay an empty staffing transition");
  }
  let expectedVersion = 0;
  let model: TransitionModel | undefined;
  for (const stored of events) {
    const payload = stored.payload as StoredStaffingPayload;
    if (payload.model.version !== expectedVersion) {
      throw new StaffingInvariantError(
        `staffing event version gap: expected ${expectedVersion}, got ${payload.model.version}`,
      );
    }
    model = payload.model;
    expectedVersion += 1;
  }
  return model as TransitionModel;
}

/** JSON-safe payload for one staffing event. */
export function staffingPayload(
  transitionEvent: StaffingTransitionEvent,
): { readonly action: string; readonly model: TransitionModel } {
  return { action: transitionEvent.action, model: transitionEvent.model };
}

/** Detects dual authority, a fenced owner with no successor, or a grant swap inconsistent with the recorded cutover. */
export function cutoverInvariantViolation(
  model: TransitionModel,
): "dualAuthority" | "orphanedOwner" | undefined {
  const cutoverCommitted = model.successorAttemptId !== undefined;
  const grantSwapCommitted = model.grantSwap !== undefined;
  // Dual authority: a successor exists while the predecessor may still act.
  if (cutoverCommitted && !model.predecessorFenced) return "dualAuthority";
  // Orphaned owner: the predecessor is fenced with nobody holding the duty.
  if (model.predecessorFenced && !cutoverCommitted) return "orphanedOwner";
  // The grant generation is part of that same transaction. Any partial shape means the
  // committed authority projection is not the state that the cutover claimed to create.
  if (cutoverCommitted !== grantSwapCommitted) return "orphanedOwner";
  if (
    model.grantSwap !== undefined &&
    (
      model.grantSwap.predecessorAttemptId !== model.predecessorAttemptId ||
      model.grantSwap.successorAttemptId !== model.successorAttemptId ||
      model.grantSwap.targetRoleVersion !== model.targetRoleVersion
    )
  ) {
    return "orphanedOwner";
  }
  return undefined;
}
