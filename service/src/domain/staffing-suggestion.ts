/**
 * STAFF-102 — agent staffing suggestions.
 *
 * ADR-040 §2 states the whole of Amendment A4 in one sentence: a suggestion is an input to
 * a human decision, never a decision with a human notification attached. Everything here
 * exists to keep that true under pressure, because the convenience path — "the agent
 * already knows who should take this, just let Assign do it" — is exactly the path that
 * turns a suggestion into agent staffing authority.
 *
 * Two structural defences, neither relying on caller discipline:
 *
 * 1. A suggestion carries a suggested **role**, never an assignee identity. There is no
 *    field through which an agent could name itself, so "bypass eligibility by suggesting
 *    yourself" is not expressible rather than merely forbidden.
 * 2. `AssignPrefill` is deliberately *not* a `TransitionProposal` and cannot be widened
 *    into one: it has no transitionId, no requestedBy, and no idempotency key. Assign
 *    opens the human composer; the human's own submission is what constructs a command.
 */

/** What an agent may say. Free-form prose is carried as `reason` and never interpreted. */
export interface SuggestionCommand {
  readonly suggestionId: string;
  readonly projectId: string;
  readonly scopeId: string;
  /** The agent emitting it. Recorded for rate limiting and audit. */
  readonly emittedByAgentId: string;
  readonly affectedWorkItemId: string;
  /**
   * A role, not a person.
   *
   * STAFF-102 forbids "a self-selected assignee identity for itself that bypasses
   * eligibility". Rather than validate an assignee field, there is no assignee field.
   */
  readonly suggestedRoleVersion: string;
  readonly reason: string;
}

export interface SuggestionPolicy {
  /**
   * Default-off at project level (STAFF-102). The absent case is `false` at every call
   * site because this is a required field, not an optional one — a project that has never
   * considered the question does not get the feature.
   */
  readonly enabled: boolean;
  readonly maxPerAgentPerWindow: number;
  readonly maxPerWorkItemPerWindow: number;
  readonly windowMinutes: number;
}

export interface SuggestionCounts {
  /** Suggestions already emitted by this agent inside the window. */
  readonly byAgent: number;
  /** Suggestions already attached to this work item inside the window, from all agents. */
  readonly byWorkItem: number;
}

export type SuggestionRejection =
  | "featureDisabled"
  | "rateLimitedPerAgent"
  | "rateLimitedPerWorkItem"
  | "emptyReason";

export interface StaffingSuggestion {
  readonly suggestionId: string;
  readonly projectId: string;
  readonly scopeId: string;
  readonly emittedByAgentId: string;
  readonly affectedWorkItemId: string;
  readonly suggestedRoleVersion: string;
  readonly reason: string;
  /** Server-assigned. A suggestion never carries an agent-supplied timestamp. */
  readonly createdAt: string;
  readonly state: SuggestionState;
}

export type SuggestionState = "open" | "assigned" | "dismissed";

export type SuggestionResult =
  | { readonly ok: true; readonly suggestion: StaffingSuggestion }
  | { readonly ok: false; readonly rejection: SuggestionRejection };

/**
 * Emit a suggestion (STAFF-102).
 *
 * Both rate limits are checked, and they are separate limits on purpose: a per-agent cap
 * alone lets many agents converge on one work item, and a per-item cap alone lets one
 * agent spray across items. Either pattern turns the attention queue into noise, which is
 * how a non-binding surface becomes ignored — and an ignored suggestion surface is
 * indistinguishable from not having one.
 */
export function emitSuggestion(
  command: SuggestionCommand,
  context: {
    readonly policy: SuggestionPolicy;
    readonly counts: SuggestionCounts;
    /** Server instant. Agents do not supply time. */
    readonly nowIso: string;
  },
): SuggestionResult {
  const { policy, counts } = context;

  if (!policy.enabled) return { ok: false, rejection: "featureDisabled" };

  // A suggestion whose reason is blank cannot be acted on and cannot be judged; it is
  // attention cost with no information.
  if (command.reason.trim().length === 0) return { ok: false, rejection: "emptyReason" };

  if (counts.byAgent >= policy.maxPerAgentPerWindow) {
    return { ok: false, rejection: "rateLimitedPerAgent" };
  }
  if (counts.byWorkItem >= policy.maxPerWorkItemPerWindow) {
    return { ok: false, rejection: "rateLimitedPerWorkItem" };
  }

  return {
    ok: true,
    suggestion: {
      suggestionId: command.suggestionId,
      projectId: command.projectId,
      scopeId: command.scopeId,
      emittedByAgentId: command.emittedByAgentId,
      affectedWorkItemId: command.affectedWorkItemId,
      suggestedRoleVersion: command.suggestedRoleVersion,
      reason: command.reason,
      createdAt: context.nowIso,
      state: "open",
    },
  };
}

/**
 * What Assign produces.
 *
 * This is the load-bearing type of the module. It is a *composer prefill* — the fields a
 * human would otherwise retype — and it is missing every field a transition command
 * requires. Adding `requestedBy` or `transitionId` here would quietly convert Assign from
 * "opens a form" into "proposes a change", which ADR-040 §2 forbids and which no test of
 * behaviour would necessarily catch.
 */
export interface AssignPrefill {
  readonly scopeId: string;
  readonly suggestedRoleVersion: string;
  readonly affectedWorkItemId: string;
  /** Carried so the composer can show what prompted it, and cite it in the audit record. */
  readonly fromSuggestionId: string;
}

export type SuggestionActionRejection = "notOpen";

export type SuggestionActionResult =
  | {
      readonly ok: true;
      readonly suggestion: StaffingSuggestion;
      /** Present only for Assign. Never a command; see `AssignPrefill`. */
      readonly prefill?: AssignPrefill;
    }
  | { readonly ok: false; readonly rejection: SuggestionActionRejection };

/**
 * Assign: open the human composer, pre-filled.
 *
 * It marks the suggestion as acted on and returns what to prefill. It does not create a
 * transition, does not reserve one, and does not pre-commit anything a human would then
 * be confirming rather than deciding.
 */
export function assignFromSuggestion(
  suggestion: StaffingSuggestion,
): SuggestionActionResult {
  if (suggestion.state !== "open") return { ok: false, rejection: "notOpen" };
  return {
    ok: true,
    suggestion: { ...suggestion, state: "assigned" },
    prefill: {
      scopeId: suggestion.scopeId,
      suggestedRoleVersion: suggestion.suggestedRoleVersion,
      affectedWorkItemId: suggestion.affectedWorkItemId,
      fromSuggestionId: suggestion.suggestionId,
    },
  };
}

/** Dismiss: the human declines. The suggestion is retained, not deleted, for the audit. */
export function dismissSuggestion(
  suggestion: StaffingSuggestion,
): SuggestionActionResult {
  if (suggestion.state !== "open") return { ok: false, rejection: "notOpen" };
  return { ok: true, suggestion: { ...suggestion, state: "dismissed" } };
}

/** The policy a project gets before anyone configures one (STAFF-102 default-off). */
export const DEFAULT_SUGGESTION_POLICY: SuggestionPolicy = {
  enabled: false,
  maxPerAgentPerWindow: 3,
  maxPerWorkItemPerWindow: 5,
  windowMinutes: 60,
};
