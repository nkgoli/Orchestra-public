/**
 * STAFF-120/121/114: pure roster and role-change projections over committed state.
 * The service derives transition status, authority and orphan-duty refusals for the
 * client to render (ADR-023). Pending status depends on state, never elapsed time.
 */

import {
  isTerminal,
  predecessorMayAct,
  type SafePointBoundary,
  type TransitionModel,
} from "../domain/index.js";

/**
 * Roster state for one subject. `switching` retains predecessor authority until
 * cutover commits; `fenced` means that authority has ended (ADR-040 §6).
 */
export type AssignmentState =
  | "unassigned"
  | "active"
  | "pendingAcceptance"
  | "pendingApproval"
  | "scheduled"
  | "quiescing"
  | "switching"
  | "fenced";

/** Identifies the subject and role currently assigned within a staffing scope. */
export interface RosterAssignment {
  readonly subjectId: string;
  readonly displayName: string;
  readonly scopeId: string;
  readonly roleVersion: string;
}

/** Adds server-derived transition state and whether the predecessor still holds authority. */
export interface RosterEntry extends RosterAssignment {
  readonly assignmentState: AssignmentState;
  /** Present only while a transition is in flight for this scope. */
  readonly transitionId?: string;
  /** The declared safe point, so the UI can say what it is waiting for (§3). */
  readonly pendingBoundary?: SafePointBoundary;
  /** True once the predecessor is fenced; renders as an ended assignment, never as idle. */
  readonly mayAct: boolean;
}

/** Maps an in-flight transition to roster wording; predecessor fencing is applied separately by the caller. */
function stateFor(model: TransitionModel): AssignmentState {
  switch (model.state) {
    case "acceptanceRequired":
      return "pendingAcceptance";
    case "approvalRequired":
      return "pendingApproval";
    case "scheduled":
      return "scheduled";
    case "quiescing":
    case "pausedForDecision":
      return "quiescing";
    case "applying":
      return "switching";
    case "verifying":
      return "switching";
    default:
      return "active";
  }
}

/**
 * Adds in-flight transition state to committed assignments. Terminal transitions
 * no longer affect roster presentation (STAFF-120).
 */
export function projectRoster(
  assignments: readonly RosterAssignment[],
  transitions: readonly TransitionModel[],
): readonly RosterEntry[] {
  const live = new Map<string, TransitionModel>();
  for (const model of transitions) {
    if (!isTerminal(model.state)) live.set(model.scopeId, model);
  }

  return assignments.map((assignment) => {
    const model = live.get(assignment.scopeId);
    if (model === undefined) {
      return { ...assignment, assignmentState: "active", mayAct: true };
    }
    const fenced = !predecessorMayAct(model);
    return {
      ...assignment,
      assignmentState: fenced ? "fenced" : stateFor(model),
      transitionId: model.transitionId,
      pendingBoundary: model.boundary,
      mayAct: !fenced,
    };
  });
}

// ---------------------------------------------------------------------------
// Change-role composer preview (STAFF-121, STAFF-114)
// ---------------------------------------------------------------------------

export interface RoleChangeRequest {
  readonly scopeId: string;
  readonly subjectId: string;
  /**
   * Optimistic concurrency only.
   *
   * The delta's `roleBefore` is read from the authoritative assignment, never from here.
   * When this is present and disagrees, the request is stale and is refused rather than
   * previewed against a role the subject does not hold.
   */
  readonly expectedFromRoleVersion?: string;
  readonly toRoleVersion: string;
  /** Absent means "vacate this assignment", which is where orphaning becomes possible. */
  readonly successorSubjectId?: string;
  readonly boundary: SafePointBoundary;
}

export type PreviewRefusal =
  | "wouldOrphanDuty"
  | "transitionAlreadyInFlight"
  | "noSuchAssignment"
  | "roleUnchanged"
  | "successorIsPredecessor"
  | "staleRoleVersion";

export interface RoleChangeDelta {
  readonly scopeId: string;
  /**
   * Who holds the duty before and after.
   *
   * On a vacate with co-owners, `ownerAfter` is absent and `remainingOwners` carries who
   * is left. Substituting the vacating subject would tell the human the opposite of what
   * the operation does.
   */
  readonly ownerBefore: string;
  readonly ownerAfter?: string;
  /** Who holds the duty once this completes. Empty is not reachable: it is refused. */
  readonly remainingOwners: readonly string[];
  /** True when this assignment ends without a named successor. */
  readonly vacates: boolean;
  /** Read from the authoritative assignment, never echoed from the request. */
  readonly roleBefore: string;
  readonly roleAfter: string;
  readonly boundary: SafePointBoundary;
  /**
   * Grants are re-issued from the target role, never carried across (ADR-041 §5). Stated
   * in the preview because "keeps their access" is the assumption a reviewer would
   * otherwise make.
   */
  readonly grantsReissued: true;
}

export type RoleChangePreview =
  | { readonly permitted: true; readonly delta: RoleChangeDelta }
  | { readonly permitted: false; readonly refusal: PreviewRefusal };

/**
 * Previews a role change against current assignments and transitions. Orphaned
 * duties, stale roles and conflicting transitions return refusals, not overridable
 * warnings (STAFF-121/114, ADR-040 §4).
 */
export function previewRoleChange(
  request: RoleChangeRequest,
  context: {
    readonly assignments: readonly RosterAssignment[];
    readonly transitions: readonly TransitionModel[];
    /** Other subjects who hold the same duty; an empty list means this is the last owner. */
    readonly coOwnerSubjectIds: readonly string[];
  },
): RoleChangePreview {
  const assignment = context.assignments.find(
    (candidate) =>
      candidate.scopeId === request.scopeId && candidate.subjectId === request.subjectId,
  );
  if (assignment === undefined) return { permitted: false, refusal: "noSuchAssignment" };

  const inFlight = context.transitions.some(
    (model) => model.scopeId === request.scopeId && !isTerminal(model.state),
  );
  if (inFlight) return { permitted: false, refusal: "transitionAlreadyInFlight" };

  // Compare the request with the current role before deriving the preview.
  const roleBefore = assignment.roleVersion;
  if (
    request.expectedFromRoleVersion !== undefined &&
    request.expectedFromRoleVersion !== roleBefore
  ) {
    return { permitted: false, refusal: "staleRoleVersion" };
  }

  if (request.successorSubjectId === request.subjectId) {
    return { permitted: false, refusal: "successorIsPredecessor" };
  }

  const vacates = request.successorSubjectId === undefined;

  if (vacates && roleBefore === request.toRoleVersion) {
    return { permitted: false, refusal: "roleUnchanged" };
  }

  // STAFF-114. Vacating without a successor is safe only when someone else already holds
  // the duty; otherwise the assignment ends with nobody owning it.
  if (vacates && context.coOwnerSubjectIds.length === 0) {
    return { permitted: false, refusal: "wouldOrphanDuty" };
  }

  // Vacating leaves the co-owners; replacement leaves the named successor.
  const remainingOwners = vacates
    ? [...context.coOwnerSubjectIds]
    : [request.successorSubjectId as string];

  return {
    permitted: true,
    delta: {
      scopeId: request.scopeId,
      ownerBefore: request.subjectId,
      ...(vacates ? {} : { ownerAfter: request.successorSubjectId as string }),
      remainingOwners,
      vacates,
      roleBefore,
      roleAfter: request.toRoleVersion,
      boundary: request.boundary,
      grantsReissued: true,
    },
  };
}
