/** Checks the pure staffing transition model; persisted crash recovery is tested separately in the kill battery. */

import assert from "node:assert/strict";
import {
  admitsWork,
  applyCommand,
  deriveSuccessorAttemptId,
  isTerminal,
  predecessorMayAct,
  propose,
} from "../../../dist/domain/staffing-transition.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies cutover fencing, deterministic successors, rollback limits, and agreement of all activation inputs. */
export async function verifyContract() {
  const proposal = {
    transitionId: "tr-1",
    scopeId: "scope-1",
    requestedBy: "human:alex",
    sourceRoleVersion: "role:backend@1",
    targetRoleVersion: "role:reviewer@2",
    boundary: "endOfTurn",
    idempotencyKey: "idem-1",
    expectedVersions: { assignment: 3 },
  };

  /** Drive the happy path to a named state, returning the model. */
  function driveTo(target) {
    let model = propose(proposal);
    const steps = [
      { kind: "evaluate" },
      { kind: "evaluated", outcome: "eligible" },
      { kind: "boundaryReached" },
      { kind: "quiesced" },
      { kind: "cutoverCommitted", successorAttemptId: deriveSuccessorAttemptId("tr-1", 1) },
      { kind: "verified" },
    ];
    if (model.state === target) return model;
    for (const step of steps) {
      const result = applyCommand(model, step, model.version);
      assert.ok(result.ok, `step ${step.kind} failed`);
      model = result.model;
      if (model.state === target) return model;
    }
    return model;
  }

  await assertContractCase("ADR-040: the happy path reaches active with the predecessor fenced", () => {
    const model = driveTo("active");
    assert.equal(model.state, "active");
    assert.equal(model.predecessorFenced, true);
    assert.equal(model.successorAttemptId, "tr-1:successor:1");
  });

  await assertContractCase("ADR-040 §4: no state has both parties admitted or the source ended with no successor", () => {
    // Walk every reachable state and assert the two forbidden shapes never occur.
    for (const target of [
      "proposed",
      "evaluating",
      "scheduled",
      "quiescing",
      "applying",
      "verifying",
      "active",
    ]) {
      const model = driveTo(target);
      const dualAuthority =
        predecessorMayAct(model) && model.successorAttemptId !== undefined;
      assert.ok(!dualAuthority, `dual authority at ${target}`);

      const orphaned =
        model.predecessorFenced && model.successorAttemptId === undefined;
      assert.ok(!orphaned, `orphaned owner at ${target}`);
    }
  });

  await assertContractCase("ADR-040 §4: the pre-cutover state carries no successor and no fence", () => {
    const model = driveTo("applying");
    // The state a crash would recover *to*. Proving recovery actually reaches it needs the
    // persisted aggregate and a real process kill (P3-23).
    assert.equal(model.successorAttemptId, undefined);
    assert.equal(model.predecessorFenced, false);
    assert.ok(predecessorMayAct(model));
  });

  await assertContractCase("ADR-040 §4: re-running the cutover produces the identical successor id", () => {
    const first = deriveSuccessorAttemptId("tr-1", 1);
    const replay = deriveSuccessorAttemptId("tr-1", 1);
    assert.equal(first, replay);
    // A different generation is a different successor, by construction.
    assert.notEqual(deriveSuccessorAttemptId("tr-1", 2), first);
  });

  await assertContractCase("ADR-040 §3: a quiesce timeout pauses and never applies", () => {
    let model = driveTo("quiescing");
    const result = applyCommand(model, { kind: "quiesceTimeout" }, model.version);
    assert.ok(result.ok);
    assert.equal(result.model.state, "pausedForDecision");
    assert.equal(result.model.successorAttemptId, undefined);
    assert.equal(result.model.predecessorFenced, false);
  });

  await assertContractCase("ADR-041 §6: re-evaluation before cutover can refuse and pause", () => {
    const model = driveTo("applying");
    const result = applyCommand(
      model,
      { kind: "cutoverRefused", reason: "LINEAGE_CHANGED" },
      model.version,
    );
    assert.ok(result.ok);
    assert.equal(result.model.state, "pausedForDecision");
    assert.equal(result.model.reason, "LINEAGE_CHANGED");
    assert.equal(result.model.successorAttemptId, undefined);
  });

  await assertContractCase("ADR-040 §6: a failed verification rolls back only while the plan is valid", () => {
    const valid = driveTo("verifying");
    const rolled = applyCommand(
      valid,
      { kind: "verificationFailed", reason: "READINESS_FAILED" },
      valid.version,
    );
    assert.equal(rolled.model.state, "rolledBack");
    // The predecessor stays fenced either way.
    assert.ok(!predecessorMayAct(rolled.model));

    const invalidated = applyCommand(
      driveTo("verifying"),
      { kind: "rollbackPlanInvalidated" },
      driveTo("verifying").version,
    ).model;
    const paused = applyCommand(
      invalidated,
      { kind: "verificationFailed", reason: "READINESS_FAILED" },
      invalidated.version,
    );
    assert.equal(paused.model.state, "pausedForDecision");
    assert.ok(!predecessorMayAct(paused.model));
  });

  await assertContractCase("ADR-040 §6: a recovered predecessor stays fenced after cutover", () => {
    for (const state of ["verifying", "active"]) {
      assert.ok(!predecessorMayAct(driveTo(state)));
    }
  });

  await assertContractCase("ADR-040 §7: cancel works before cutover and fails closed afterwards", () => {
    const scheduled = driveTo("scheduled");
    assert.equal(
      applyCommand(scheduled, { kind: "cancel" }, scheduled.version).model.state,
      "cancelled",
    );

    const verifying = driveTo("verifying");
    const late = applyCommand(verifying, { kind: "cancel" }, verifying.version);
    assert.ok(!late.ok);
    assert.equal(late.rejection, "cutoverAlreadyCommitted");
  });

  await assertContractCase("ADR-040 §8: a stale or competing command is rejected on version", () => {
    const model = driveTo("scheduled");
    const stale = applyCommand(model, { kind: "boundaryReached" }, model.version - 1);
    assert.ok(!stale.ok);
    assert.equal(stale.rejection, "versionMismatch");
  });

  await assertContractCase("ADR-040 §5: activation requires every input to agree", () => {
    const model = driveTo("active");
    const allAgree = {
      committedStaffingState: true,
      contextReceipt: true,
      grants: true,
      attemptLease: true,
      workflowBinding: true,
    };
    assert.ok(admitsWork(model, allAgree));

    // Any single disagreement means not-yet-active. A self-report is not an input at all.
    for (const key of Object.keys(allAgree)) {
      assert.ok(!admitsWork(model, { ...allAgree, [key]: false }), key);
    }
    // And a transition short of active admits nothing even when everything agrees.
    assert.ok(!admitsWork(driveTo("verifying"), allAgree));
  });

  await assertContractCase("ADR-040 §2: acceptance never jumps straight to applying", () => {
    let model = propose(proposal);
    model = applyCommand(model, { kind: "evaluate" }, model.version).model;
    model = applyCommand(
      model,
      { kind: "evaluated", outcome: "needsAcceptance" },
      model.version,
    ).model;
    assert.equal(model.state, "acceptanceRequired");

    const accepted = applyCommand(model, { kind: "accept" }, model.version).model;
    // Consent to a duty is not authorization for its grants.
    assert.equal(accepted.state, "approvalRequired");
  });

  await assertContractCase("terminal states reject further commands", () => {
    const cancelled = applyCommand(
      driveTo("scheduled"),
      { kind: "cancel" },
      driveTo("scheduled").version,
    ).model;
    assert.ok(isTerminal(cancelled.state));
    const after = applyCommand(cancelled, { kind: "evaluate" }, cancelled.version);
    assert.ok(!after.ok);
    assert.equal(after.rejection, "alreadyTerminal");
  });
}
