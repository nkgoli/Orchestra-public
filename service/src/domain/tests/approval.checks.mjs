/** Checks action-bound approval decisions, requester separation, expiry, and event replay. */

import assert from "node:assert/strict";
import {
  APPROVAL_EVENT_SCHEMA,
  ApprovalHashMismatchError,
  ApprovalInvariantError,
  SelfApprovalError,
  decideApproval,
  expireApproval,
  replayApproval,
  requestApproval,
} from "../../../dist/domain/index.js";
import { FakeApprovalFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies approval hashes and timing without executing the parked action. */
export async function verifyContract() {
  const actionHash = `sha256:${"3".repeat(64)}`;
  const request = {
    aggregateId: "approval-1",
    tenantId: "tenant-1",
    projectId: "project-1",
    actionHash,
    parkedAction: new FakeApprovalFactory().parkedAction(),
    resourceVersion: 2,
    requesterId: "agent:manager",
    riskClass: "medium",
    policyDecisionRef: "policy:human-requirement-review:v1",
    requestedAt: "2026-08-30T00:00:00.000Z",
    expiresAt: "2026-09-06T00:00:00.000Z",
    timeoutOutcome: "pause",
  };

  /** Applies a human approval fixture with optional hash, actor, or timing overrides. */
  function decide(state, overrides = {}) {
    return decideApproval(state, {
      decision: "approve",
      presentedActionHash: actionHash,
      deciderId: "human:owner",
      decidedAt: "2026-08-30T01:00:00.000Z",
      decisionIdempotencyKey: "decision-1",
      ...overrides,
    });
  }

  await assertContractCase("ADR-013/REQ-102: request parks the exact action and a human decision binds its hash", () => {
    const pending = requestApproval(request);
    assert.equal(pending.state.status, "PENDING");
    assert.deepEqual(pending.state.parkedAction, request.parkedAction);
    const approved = decide(pending.state);
    assert.equal(approved.state.outcome, "APPROVE_ONCE");
    assert.equal(approved.state.decisionIdempotencyKey, "decision-1");
    assert.throws(
      () => decideApproval(pending.state, {
        decision: "approve",
        presentedActionHash: `sha256:${"9".repeat(64)}`,
        deciderId: "human:owner",
        decidedAt: "2026-08-30T01:00:00.000Z",
        decisionIdempotencyKey: "decision-2",
      }),
      ApprovalHashMismatchError,
    );
  });

  await assertContractCase("ADR-013: requester and decider remain separated", () => {
    const pending = requestApproval(request).state;
    assert.throws(
      () => decide(pending, { deciderId: request.requesterId }),
      SelfApprovalError,
    );
  });

  await assertContractCase("ADR-013/NFR-REL-003: expiry pauses and never approves", () => {
    const pending = requestApproval(request).state;
    assert.throws(
      () => expireApproval(pending, "2026-09-05T23:59:59.999Z"),
      ApprovalInvariantError,
    );
    const expired = expireApproval(pending, request.expiresAt);
    assert.equal(expired.state.status, "EXPIRED");
    assert.equal(expired.state.outcome, "EXPIRED");
    assert.notEqual(expired.state.outcome, "APPROVE_ONCE");
    assert.throws(
      () => decide(pending, { decidedAt: request.expiresAt }),
      ApprovalInvariantError,
    );
  });

  await assertContractCase("ADR-013/NFR-REL-003: replay reconstructs the exact decision receipt", () => {
    const requested = requestApproval(request);
    const approved = decide(requested.state);

    /** Wraps an approval transition in the event shape consumed by replay. */
    const event = (transition) => ({
      schema: APPROVAL_EVENT_SCHEMA,
      payload: { action: transition.action, state: transition.state },
    });
    const state = replayApproval([event(requested), event(approved)]);
    assert.equal(state.version, 2);
    assert.equal(state.outcome, "APPROVE_ONCE");
    assert.equal(state.parkedAction.actionHash, actionHash);
  });
}
