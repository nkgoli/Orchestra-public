/** Checks optional staffing suggestions remain rate-limited advice with no assignee or transition authority. */

import assert from "node:assert/strict";
import {
  DEFAULT_SUGGESTION_POLICY,
  assignFromSuggestion,
  dismissSuggestion,
  emitSuggestion,
} from "../../../dist/domain/staffing-suggestion.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies explicit enablement, separate rate limits, composer prefills, and one-time assign/dismiss transitions. */
export async function verifyContract() {
  // P3-32 — staffing suggestions (STAFF-102, ADR-040 §2, ADR-029 §5).

  const NOW = "2026-07-25T12:00:00.000Z";

  /** Creates an agent-authored role suggestion with case-specific overrides. */
  const command = (overrides = {}) => ({
    suggestionId: "sug-1",
    projectId: "proj-1",
    scopeId: "scope-1",
    emittedByAgentId: "agent-a",
    affectedWorkItemId: "wi-1",
    suggestedRoleVersion: "reviewer@2",
    reason: "Blocked on tax calculation; suggest adding a reviewer.",
    ...overrides,
  });

  /** Creates explicitly enabled per-agent and per-item rate limits. */
  const policy = (overrides = {}) => ({
    enabled: true,
    maxPerAgentPerWindow: 3,
    maxPerWorkItemPerWindow: 5,
    windowMinutes: 60,
    ...overrides,
  });

  /** Supplies policy, observed counters, and server time for the suggestion decision. */
  const context = (overrides = {}) => ({
    policy: policy(),
    counts: { byAgent: 0, byWorkItem: 0 },
    nowIso: NOW,
    ...overrides,
  });

  /** Creates an admitted open suggestion for assign and dismiss cases. */
  const open = () => {
    const result = emitSuggestion(command(), context());
    assert.ok(result.ok);
    return result.suggestion;
  };

  await assertContractCase("STAFF-102: the feature is off by default", () => {
    assert.equal(DEFAULT_SUGGESTION_POLICY.enabled, false);
    const result = emitSuggestion(
      command(),
      context({ policy: DEFAULT_SUGGESTION_POLICY }),
    );
    assert.ok(!result.ok);
    assert.equal(result.rejection, "featureDisabled");
  });

  await assertContractCase("STAFF-102: a project that never considered the question does not get the feature", () => {
    // `enabled` is required, not optional — there is no shape where it is absent and
    // something else decides the default.
    const withoutEnabled = { ...policy() };
    delete withoutEnabled.enabled;
    const result = emitSuggestion(command(), context({ policy: withoutEnabled }));
    assert.ok(!result.ok);
    assert.equal(result.rejection, "featureDisabled");
  });

  await assertContractCase("STAFF-102: per-agent rate limit blocks one agent spraying across items", () => {
    const result = emitSuggestion(
      command(),
      context({ counts: { byAgent: 3, byWorkItem: 0 } }),
    );
    assert.ok(!result.ok);
    assert.equal(result.rejection, "rateLimitedPerAgent");
  });

  await assertContractCase("STAFF-102: per-work-item rate limit blocks many agents converging on one item", () => {
    const result = emitSuggestion(
      command(),
      context({ counts: { byAgent: 0, byWorkItem: 5 } }),
    );
    assert.ok(!result.ok);
    assert.equal(result.rejection, "rateLimitedPerWorkItem");
  });

  await assertContractCase("STAFF-102: both limits are checked; neither alone is sufficient", () => {
    // Under both caps: permitted.
    assert.ok(emitSuggestion(command(), context({ counts: { byAgent: 2, byWorkItem: 4 } })).ok);
    // At either cap: refused. A single combined counter could not express this.
    assert.ok(!emitSuggestion(command(), context({ counts: { byAgent: 3, byWorkItem: 4 } })).ok);
    assert.ok(!emitSuggestion(command(), context({ counts: { byAgent: 2, byWorkItem: 5 } })).ok);
  });

  await assertContractCase("STAFF-102: a suggestion carries a role, and has no assignee field at all", () => {
    const result = emitSuggestion(command(), context());
    assert.ok(result.ok);
    assert.equal(result.suggestion.suggestedRoleVersion, "reviewer@2");
    // The emitted record omits assignee fields even if the input includes them.
    assert.ok(!("assigneeId" in result.suggestion));
    assert.ok(!("suggestedAssignee" in result.suggestion));
  });

  await assertContractCase("STAFF-102: an agent-supplied assignee field is not carried through", () => {
    const smuggled = emitSuggestion(
      command({ assigneeId: "agent-a", suggestedAssignee: "agent-a" }),
      context(),
    );
    assert.ok(smuggled.ok);
    assert.ok(!("assigneeId" in smuggled.suggestion));
    assert.ok(!("suggestedAssignee" in smuggled.suggestion));
  });

  await assertContractCase("a suggestion timestamp is server-assigned, never agent-supplied", () => {
    const result = emitSuggestion(command({ createdAt: "1999-01-01T00:00:00.000Z" }), context());
    assert.ok(result.ok);
    assert.equal(result.suggestion.createdAt, NOW);
  });

  await assertContractCase("a blank reason is refused: attention cost with no information", () => {
    const result = emitSuggestion(command({ reason: "   " }), context());
    assert.ok(!result.ok);
    assert.equal(result.rejection, "emptyReason");
  });

  await assertContractCase("ADR-040 §2: Assign produces a composer prefill, not a transition command", () => {
    const result = assignFromSuggestion(open());
    assert.ok(result.ok);
    assert.equal(result.suggestion.state, "assigned");

    const { prefill } = result;
    assert.equal(prefill.scopeId, "scope-1");
    assert.equal(prefill.suggestedRoleVersion, "reviewer@2");
    assert.equal(prefill.fromSuggestionId, "sug-1");

    // A composer prefill must not carry an executable transition command.
    for (const field of [
      "transitionId",
      "requestedBy",
      "idempotencyKey",
      "expectedVersions",
      "boundary",
      "targetRoleVersion",
    ]) {
      assert.ok(!(field in prefill), `prefill leaked the command field ${field}`);
    }
  });

  await assertContractCase("ADR-040 §2: Dismiss retains the suggestion rather than deleting it", () => {
    const result = dismissSuggestion(open());
    assert.ok(result.ok);
    assert.equal(result.suggestion.state, "dismissed");
    // Still a full record: who suggested what, and why, survives the decline.
    assert.equal(result.suggestion.emittedByAgentId, "agent-a");
    assert.equal(result.suggestion.reason, command().reason);
    assert.equal(result.prefill, undefined, "Dismiss produces nothing to act on");
  });

  await assertContractCase("STAFF-102: a suggestion can be acted on exactly once", () => {
    const assigned = assignFromSuggestion(open());
    assert.ok(assigned.ok);
    // Neither verb applies twice, and Dismiss cannot undo an Assign.
    assert.equal(assignFromSuggestion(assigned.suggestion).rejection, "notOpen");
    assert.equal(dismissSuggestion(assigned.suggestion).rejection, "notOpen");
  });
}
