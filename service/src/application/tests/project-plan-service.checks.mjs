/** Checks plan persistence: expected versions, exact replay of committed commands, tenant scope and human-only decisions. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProjectPlanService, projectPlanAggregateId } from "../../../dist/application/index.js";
import { PLANNING_STAGE_ID, ProjectPlanError, latestProjectPlan, parseProjectPlanEditOps } from "../../../dist/domain/index.js";
import { FakeEventStore, FakeProjectPlanFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed plan rejection. */
async function rejects(promise, code) {
  await assert.rejects(promise, (error) => error instanceof ProjectPlanError && error.code === code, code);
}

/** Verifies the service over the conformance event store. */
export async function verifyContract() {
  const plans = new FakeProjectPlanFactory();
  const agent = { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "agent:lead" },
    correlationId: "correlation:plan", classification: ["internal"] };
  const human = { ...agent, actor: { kind: "human", id: "human:owner" } };

  /** A service over a fresh store with a minute-stepping clock. */
  function fixture(events = new FakeEventStore()) {
    let minute = 0;
    let eventId = 0;
    return {
      events,
      service: new ProjectPlanService({
        events,
        clock: { now: () => `2026-09-28T10:${String(minute++).padStart(2, "0")}:00.000Z` },
        eventIds: { nextId: () => `event:plan:${eventId += 1}` },
        digest: (value) => createHash("sha256").update(value).digest("hex"),
      }),
    };
  }

  await assertContractCase("PM-135: the first edit creates the plan; later edits need the current version", async () => {
    const { service, events } = fixture();
    assert.equal(await service.read("tenant-1", "project-1"), undefined);
    const created = await service.edit({ expectedVersion: 0, ops: parseProjectPlanEditOps(plans.gamePlanOps()), idempotencyKey: "edit-1" }, agent);
    assert.equal(created.status, "appended");
    assert.equal(created.action, "created");
    assert.equal(created.state.aggregateId, projectPlanAggregateId("project-1"));
    await rejects(service.edit({ expectedVersion: 0, ops: parseProjectPlanEditOps(plans.characterTaskOps()), idempotencyKey: "edit-2" }, agent), "PLAN_VERSION_CONFLICT");
    const edited = await service.edit({ expectedVersion: 1, ops: parseProjectPlanEditOps(plans.characterTaskOps()), idempotencyKey: "edit-2" }, agent);
    assert.equal(edited.state.version, 2);
    assert.deepEqual(await service.read("tenant-1", "project-1"), edited.state);
    const feed = await events.readProjectFeed({ tenantId: "tenant-1", projectId: "project-1", limit: 10 });
    assert.deepEqual(latestProjectPlan(feed.events, "project-1"), edited.state);
    assert.equal(latestProjectPlan(feed.events, "project-2"), undefined);
  });

  await assertContractCase("PM-135/NFR-REL-001: a retried command returns its committed result, and a reused key with other content conflicts", async () => {
    const { service } = fixture();
    const command = { expectedVersion: 0, ops: parseProjectPlanEditOps(plans.gamePlanOps()), idempotencyKey: "edit-1" };
    const first = await service.edit(command, agent);
    await service.edit({ expectedVersion: 1, ops: parseProjectPlanEditOps(plans.characterTaskOps()), idempotencyKey: "edit-2" }, agent);
    const replay = await service.edit(command, agent);
    assert.equal(replay.status, "deduplicated");
    assert.deepEqual(replay.state, first.state);
    await rejects(service.edit({ ...command, ops: parseProjectPlanEditOps([{ op: "setGoal", goal: "Other" }]) }, agent), "PLAN_IDEMPOTENCY_CONFLICT");
  });

  await assertContractCase("PM-104/PM-135: phase decisions need a human, and each project reads only its own plan", async () => {
    const { service, events } = fixture();
    await service.edit({ expectedVersion: 0, ops: parseProjectPlanEditOps([...plans.gamePlanOps(), ...plans.characterTaskOps()]), idempotencyKey: "edit-1" }, agent);
    await rejects(service.submitStage({ expectedVersion: 1, ...plans.stageSubmission(), idempotencyKey: "submit-1" }, { ...agent, projectId: "project-2" }), "PLAN_NOT_FOUND");
    const submitted = await service.submitStage({ expectedVersion: 1, ...plans.stageSubmission(), approvalId: "approval-0", idempotencyKey: "submit-1" }, agent);
    assert.equal(submitted.action, "stageSubmitted");
    const decision = { expectedVersion: 2, stageId: PLANNING_STAGE_ID, approvalId: "approval-0", decision: "approve", idempotencyKey: "decide-1" };
    await rejects(service.decideStage(decision, agent), "PLAN_HUMAN_DECISION_REQUIRED");
    await rejects(service.decideStage(decision, { ...human, actor: { kind: "system", id: "orchestra" } }), "PLAN_ACTOR_INVALID");
    const approved = await service.decideStage(decision, human);
    assert.equal(approved.state.activeStageId, "mechanics");
    assert.equal((await service.read("tenant-2", "project-1")), undefined);
    const other = fixture(events).service;
    assert.equal((await other.read("tenant-1", "project-1")).acceptedAt, approved.state.acceptedAt);
  });
}
