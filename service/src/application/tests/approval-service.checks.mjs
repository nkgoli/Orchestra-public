/** Approval lifecycle contracts over a fake append-only event store. */

import assert from "node:assert/strict";
import {
  ApprovalConflictError,
  ApprovalService,
} from "../../../dist/application/index.js";
import {
  FakeApprovalFactory,
  FakeEventStore,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify resumable action custody, human decision replay and conflicts on stale versions or changed idempotency meaning. */
export async function verifyContract() {
  const actionHash = `sha256:${"3".repeat(64)}`;

  /** Build the same project authority with a selected human or agent actor. */
  const authority = (actor) => ({
    tenantId: "tenant-1",
    projectId: "project-1",
    actor,
    correlationId: "correlation-1",
    classification: ["internal"],
  });

  /** Create an approval service over a new or restarted fake event store. */
  function fixture(events = new FakeEventStore()) {
    let next = 1;
    return {
      events,
      service: new ApprovalService({
        events,
        clock: { now: () => "2026-08-30T00:00:00.000Z" },
        eventIds: { nextId: () => `event-${next++}` },
      }),
    };
  }

  const request = {
    aggregateId: "approval-1",
    expectedVersion: 0,
    actionHash,
    parkedAction: new FakeApprovalFactory().parkedAction(),
    resourceVersion: 2,
    riskClass: "medium",
    policyDecisionRef: "policy:human-requirement-review:v1",
    requestedAt: "2026-08-30T00:00:00.000Z",
    expiresAt: "2026-09-06T00:00:00.000Z",
    timeoutOutcome: "pause",
    idempotencyKey: "request-1",
    idempotencyFingerprint: "request-fingerprint-1",
  };
  const decision = {
    aggregateId: "approval-1",
    expectedVersion: 1,
    decision: "approve",
    actionHash,
    idempotencyKey: "decision-1",
    idempotencyFingerprint: "decision-fingerprint-1",
  };

  await assertContractCase("ADR-013/REQ-102: Manager request and human decision persist the resumable action", async () => {
    const { service } = fixture();
    await service.request(request, authority({ kind: "agent", id: "agent:manager" }));
    const result = await service.decide(
      decision,
      authority({ kind: "human", id: "human:owner" }),
    );
    assert.equal(result.state.outcome, "APPROVE_ONCE");
    assert.equal(result.state.decisionIdempotencyKey, decision.idempotencyKey);
    assert.deepEqual(result.state.parkedAction, request.parkedAction);
  });

  await assertContractCase("ADR-013/NFR-REL-003: an exact retry after restart returns the committed decision", async () => {
    const { service, events } = fixture();
    await service.request(request, authority({ kind: "agent", id: "agent:manager" }));
    await service.decide(decision, authority({ kind: "human", id: "human:owner" }));
    const restarted = fixture(events).service;
    const retried = await restarted.decide(
      decision,
      authority({ kind: "human", id: "human:owner" }),
    );
    assert.equal(retried.append.status, "deduplicated");
    assert.equal(retried.state.outcome, "APPROVE_ONCE");
    assert.equal(events.events.length, 2);
  });

  await assertContractCase("ADR-013: stale generation and changed idempotency reuse fail closed", async () => {
    const { service } = fixture();
    await service.request(request, authority({ kind: "agent", id: "agent:manager" }));
    await assert.rejects(
      service.decide(
        { ...decision, expectedVersion: 2 },
        authority({ kind: "human", id: "human:owner" }),
      ),
      ApprovalConflictError,
    );
    await service.decide(decision, authority({ kind: "human", id: "human:owner" }));
    await assert.rejects(
      service.decide(
        { ...decision, idempotencyFingerprint: "changed" },
        authority({ kind: "human", id: "human:owner" }),
      ),
      ApprovalConflictError,
    );
  });
}
