/** Pure staffing roster and role-change preview contracts. */

import assert from "node:assert/strict";
import { previewRoleChange, projectRoster } from "../../../dist/application/index.js";
import { applyCommand, propose } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify transition display states, orphan prevention and server-derived ownership/role deltas. */
export async function verifyContract() {
  const proposal = {
    transitionId: "stf_1",
    scopeId: "scope-1",
    requestedBy: "human:alex",
    sourceRoleVersion: "role@1",
    predecessorAttemptId: "att-pred",
    targetRoleVersion: "role@2",
    boundary: "checkpoint",
    idempotencyKey: "k",
    expectedVersions: {},
  };

  /** Drive the pure machine through a list of commands. */
  function drive(...commands) {
    let model = propose(proposal);
    for (const command of commands) {
      const result = applyCommand(model, command, model.version);
      assert.ok(result.ok, `command ${command.kind} was rejected`);
      model = result.model;
    }
    return model;
  }

  const assignments = [
    {
      subjectId: "human:alex",
      displayName: "Alex",
      scopeId: "scope-1",
      roleVersion: "role@1",
    },
  ];

  const request = {
    scopeId: "scope-1",
    subjectId: "human:alex",
    toRoleVersion: "role@2",
    boundary: "checkpoint",
  };

  /** Build projection inputs with controlled transitions and co-owner assignments. */
  const context = (overrides = {}) => ({
    assignments,
    transitions: [],
    coOwnerSubjectIds: [],
    ...overrides,
  });

  await assertContractCase("STAFF-120: no in-flight transition renders an ordinary active assignment", () => {
    const [entry] = projectRoster(assignments, []);
    assert.equal(entry.assignmentState, "active");
    assert.equal(entry.mayAct, true);
    assert.equal(entry.transitionId, undefined);
  });

  await assertContractCase("STAFF-120: an in-flight transition shows the pending state and its safe point", () => {
    const model = drive(
      { kind: "evaluate" },
      { kind: "evaluated", outcome: "eligible" },
      { kind: "boundaryReached" },
    );
    const [entry] = projectRoster(assignments, [model]);
    assert.equal(entry.assignmentState, "quiescing");
    assert.equal(entry.pendingBoundary, "checkpoint");
    assert.equal(entry.transitionId, "stf_1");
    // Ownership remains active until cutover commits.
    assert.equal(entry.mayAct, true);
  });

  await assertContractCase("ADR-040 §6: a fenced predecessor renders as fenced, never as active", () => {
    const model = drive(
      { kind: "evaluate" },
      { kind: "evaluated", outcome: "eligible" },
      { kind: "boundaryReached" },
      { kind: "quiesced" },
      { kind: "cutoverCommitted", successorAttemptId: "stf_1:successor:4" },
    );
    const [entry] = projectRoster(assignments, [model]);
    assert.equal(entry.assignmentState, "fenced");
    assert.equal(entry.mayAct, false);
  });

  await assertContractCase("STAFF-120: a terminal transition stops colouring the roster", () => {
    const model = drive({ kind: "cancel" });
    const [entry] = projectRoster(assignments, [model]);
    assert.equal(entry.assignmentState, "active");
    assert.equal(entry.transitionId, undefined, "a finished transition is not still pending");
  });

  await assertContractCase("STAFF-114: vacating the last assignment is refused, not warned about", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: undefined },
      context(),
    );
    assert.equal(preview.permitted, false);
    assert.equal(preview.refusal, "wouldOrphanDuty");
    // Refusal exposes no submittable delta.
    assert.equal(preview.delta, undefined);
  });

  await assertContractCase("STAFF-114: vacating is permitted when someone else already holds the duty", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: undefined },
      context({ coOwnerSubjectIds: ["human:sam"] }),
    );
    assert.ok(preview.permitted);
    // The vacating subject must not appear as the post-change owner.
    assert.equal(preview.delta.vacates, true);
    assert.equal(preview.delta.ownerAfter, undefined);
    assert.deepEqual(preview.delta.remainingOwners, ["human:sam"]);
  });

  await assertContractCase("P3-34: roleBefore is read from the assignment, never echoed from the request", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: "human:sam", fromRoleVersion: "role@fabricated" },
      context(),
    );
    assert.ok(preview.permitted);
    // The prior role comes from the authoritative assignment.
    assert.equal(preview.delta.roleBefore, "role@1");
  });

  await assertContractCase("P3-34: a stale expected role version is refused, not previewed", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: "human:sam", expectedFromRoleVersion: "role@0" },
      context(),
    );
    assert.equal(preview.permitted, false);
    assert.equal(preview.refusal, "staleRoleVersion");
  });

  await assertContractCase("STAFF-121: a named successor is permitted and the delta names both owners", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: "human:sam" },
      context(),
    );
    assert.ok(preview.permitted);
    assert.equal(preview.delta.ownerBefore, "human:alex");
    assert.equal(preview.delta.ownerAfter, "human:sam");
    assert.equal(preview.delta.vacates, false);
    assert.deepEqual(preview.delta.remainingOwners, ["human:sam"]);
    assert.equal(preview.delta.roleBefore, "role@1");
    assert.equal(preview.delta.roleAfter, "role@2");
  });

  await assertContractCase("ADR-041 §5: the preview states that grants are re-issued, not carried across", () => {
    const preview = previewRoleChange(
      { ...request, successorSubjectId: "human:sam" },
      context(),
    );
    assert.ok(preview.permitted);
    // The preview explicitly declares grant reissuance at the boundary.
    assert.equal(preview.delta.grantsReissued, true);
  });

  await assertContractCase("ADR-040 §8: a second change is refused while one is already in flight", () => {
    const model = drive({ kind: "evaluate" });
    const preview = previewRoleChange(
      { ...request, successorSubjectId: "human:sam" },
      context({ transitions: [model] }),
    );
    assert.equal(preview.permitted, false);
    assert.equal(preview.refusal, "transitionAlreadyInFlight");
  });

  await assertContractCase("STAFF-121: degenerate changes are refused", () => {
    assert.equal(
      previewRoleChange({ ...request, successorSubjectId: "human:alex" }, context()).refusal,
      "successorIsPredecessor",
    );
    assert.equal(
      previewRoleChange(
        { ...request, toRoleVersion: "role@1", successorSubjectId: undefined },
        context({ coOwnerSubjectIds: ["human:sam"] }),
      ).refusal,
      "roleUnchanged",
    );
    assert.equal(
      previewRoleChange({ ...request, subjectId: "human:nobody" }, context()).refusal,
      "noSuchAssignment",
    );
  });
}
