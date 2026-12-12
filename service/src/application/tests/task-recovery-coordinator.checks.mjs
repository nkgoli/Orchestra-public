/** P10STRUCTURE-01/ADR-257: the Task recovery coordinator selects one exact attempt per owner, revalidates authority, and reopens only on readiness. */

import assert from "node:assert/strict";
import { SubagentTurnSlots, TaskRecoveryCoordinator, taskRecoveryReasonCanWaitForReadiness, taskRecoveryCanWaitForReadiness } from "../../../dist/application/index.js";
import { ExecutionFailureError } from "../../../dist/ports/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const project = { id: "project-1", revision: 3, team: { manager: { id: "lead" }, consultants: [{ id: "worker" }, { id: "writer" }] } };

/** A managed in-progress Task owned by `owner`. */
function task(id, owner, extra = {}) {
  return { id, kind: "task", lifecycle: "IN_PROGRESS", version: 4, assignmentGeneration: 1, titleRef: "t", descriptionRef: "d",
    parentId: "feature-1", aclSnapshotId: "acl", links: [], classification: [], planTask: { workKind: "work" },
    executionContract: { action: "work" },
    assignments: [{ generation: 1, owner: { kind: "agent", id: owner }, responsibilityAssignmentId: "r", assignedAt: "2026-09-23T00:00:00.000Z", active: true }],
    ...extra };
}

/** Fakes for every port, with a controllable executor. */
function fixture({ states, recoveryFor = () => ({ status: "current", phase: "executing", recordedAt: "2026-09-23T00:01:00.000Z", attemptId: "a" }),
  slots = new SubagentTurnSlots(), paused = async () => false, resumeReceipt,
  activationObservation = async () => ({ status: "pending", executionStarted: true }) }) {
  const events = { recovered: [], settled: [], blocked: [], diagnostics: [] };
  let outcome = async () => ({ status: "completed" });
  const works = new Map(states.map((state) => [state.id, state]));
  const executor = {
    async recover(input) { events.recovered.push(input.workItem.id); events.resumeAfterPause = input.resumeAfterPause; input.current = await input.isCurrent(); events.lastCurrent = input.current; return outcome(input); },
    async taskRecoveryObservation({ workItemId }) { return recoveryFor(workItemId); },
  };
  const coordinator = new TaskRecoveryCoordinator({
    executor: () => executor, paused, resumeReceipt,
    slots,
    recoveryStates: async () => states,
    isManagedActivation: () => true,
    activationInProgress: () => false,
    activationObservation,
    ownerHasLiveAttempt: () => false,
    projectActive: (candidate) => candidate.revision === 3,
    readWorkItem: async (_project, _source, id) => works.get(id),
    settled: async (_project, sourceId) => { events.settled.push(sourceId); },
    blocked: async ({ state, reasonCode }) => { events.blocked.push([state.id, reasonCode]); },
    record: async (event) => { events.diagnostics.push(event.code); },
    reasonCode: (error) => error instanceof Error ? error.message : "EXECUTION_FAILURE_UNCLASSIFIED",
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { coordinator, events, works, settle, run: next => { outcome = next; }, fail: (error) => { outcome = async () => { throw error; }; }, succeed: () => { outcome = async () => ({ status: "completed" }); } };
}

/** Run every coordinator contract. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008: a recorded runtime loss reconciles one exact Task without replay permission", async () => {
    const failure = { version: 1, cause: "PERSISTENT_BACKEND_ACP_RUNTIME_HOST_EXITED", stage: "transport",
      effect: "uncertain", recovery: "reconcile", identity: { taskId: "t1", attemptId: "a" } };
    const f = fixture({ states: [task("t1", "worker"), task("other", "writer")],
      activationObservation: async () => ({ status: "failed", executionStarted: true }),
      recoveryFor: () => ({ status: "current", phase: "failed", failure, failureRetryable: false, attemptId: "a" }) });
    assert.deepEqual([...await f.coordinator.queue(project, undefined, { workItemIds: new Set(["t1"]) })], ["t1"]);
    await f.settle();
    await f.coordinator.queue(project, undefined, { workItemIds: new Set(["t1"]) }); await f.settle();
    assert.deepEqual(f.events.recovered, ["t1"], "automatic scans join the same recovery instead of starting another execution");
    assert.deepEqual(f.events.blocked, []);
    assert.equal(taskRecoveryCanWaitForReadiness(new ExecutionFailureError(failure), failure.cause), true);
    for (const cause of ["PERSISTENT_BACKEND_CONFIGURATION_INVALID", "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", "PERSISTENT_BACKEND_CANCELLED"]) {
      assert.equal(taskRecoveryCanWaitForReadiness(new ExecutionFailureError({ ...failure, cause }), cause), false);
    }
  });
  await assertContractCase("ADR-383: a paused Task never recovers automatically; only its exact resumed receipt admits cancellation continuation", async () => {
    let held = true, attempt = "old";
    const f = fixture({ states: [task("t1", "worker")], paused: async () => held,
      recoveryFor: () => ({ status: "current", phase: "failed", attemptId: attempt, failureReasonCode: "PERSISTENT_BACKEND_CANCELLED" }),
      resumeReceipt: async (_project, _owner, taskId, attemptId) => !held && taskId === "t1" && attemptId === "old" ? "resume-1" : undefined });
    assert.equal((await f.coordinator.queue(project, undefined)).size, 0); assert.deepEqual(f.events.recovered, []);
    held = false; await f.coordinator.queue(project, undefined); await f.settle();
    assert.deepEqual(f.events.recovered, ["t1"]); assert.equal(f.events.resumeAfterPause, true);
    attempt = "new"; await f.coordinator.queue(project, undefined); await f.settle();
    assert.deepEqual(f.events.recovered, ["t1"], "saved Resume does not authorize a newer cancelled attempt");
  });
  await assertContractCase("ADR-383: simultaneous Resume delivery joins the exact recovery already preparing or running", async () => {
    const finish = Promise.withResolvers();
    const f = fixture({ states: [task("t1", "worker")], resumeReceipt: async () => "resume-1",
      recoveryFor: () => ({ status: "current", phase: "failed", attemptId: "old", failureReasonCode: "PERSISTENT_BACKEND_CANCELLED" }) });
    f.run(async () => { await finish.promise; return { status: "completed" }; });
    try {
      await Promise.all([f.coordinator.queue(project, undefined), f.coordinator.queue(project, undefined)]);
      await f.settle();
      assert.deepEqual(f.events.recovered, ["t1"], "two callers never start two continuations");
      assert.equal(f.coordinator.owns(project.id, "t1", "worker", 1), true, "the pending resume owns progress before the runtime exposes a control");
      for (const args of [["other", "t1", "worker", 1], [project.id, "other", "worker", 1], [project.id, "t1", "writer", 1], [project.id, "t1", "worker", 2]]) {
        assert.equal(f.coordinator.owns(...args), false);
      }
    } finally { finish.resolve(); await f.settle(); }
    assert.equal(f.coordinator.owns(project.id, "t1", "worker", 1), false, "settlement clears automatic recovery progress");
  });
  await assertContractCase("FR-RUNTIME-008: a durable Resume never multiplies failed preparation across scans and a later human Resume is admitted", async () => {
    let receipt = "resume-1";
    const f = fixture({ states: [task("t1", "worker")], resumeReceipt: async () => receipt,
      recoveryFor: () => ({ status: "current", phase: "failed", attemptId: "old", failureReasonCode: "PERSISTENT_BACKEND_CANCELLED" }) });
    f.fail(new Error("TASK_RECOVERY_WORKSPACE_UNAVAILABLE"));
    for (let index = 0; index < 10; index++) {
      await f.coordinator.queue(project, undefined, { afterReadiness: index % 2 === 0 });
      await f.settle();
    }
    assert.deepEqual(f.events.recovered, ["t1"], "the same durable receipt ran just once");
    assert.deepEqual(f.events.blocked, [["t1", "TASK_RECOVERY_WORKSPACE_UNAVAILABLE"]]);
    assert.equal(f.events.diagnostics.filter(code => code === "CURRENT_TASK_RECOVERY_DUPLICATE_SKIPPED").length, 1);
    receipt = "resume-2";
    f.fail(new Error("ACP_RUNTIME_HOST_EXITED"));
    await f.coordinator.queue(project, undefined); await f.settle();
    await f.coordinator.queue(project, undefined); await f.settle();
    assert.equal(f.events.recovered.length, 2, "a changed receipt permits one new recovery");
    f.succeed();
    await f.coordinator.queue(project, undefined, { afterReadiness: true }); await f.settle();
    await f.coordinator.queue(project, undefined, { afterReadiness: true }); await f.settle();
    assert.equal(f.events.recovered.length, 3, "a real readiness transition can still reopen a transient wait");
  });
  await assertContractCase("ADR-257: one exact attempt per owner; ambiguity is reported and left alone", async () => {
    const same = "2026-09-23T00:01:00.000Z";
    const f = fixture({
      states: [task("t1", "worker"), task("t2", "writer"), task("t3", "writer")],
      recoveryFor: (id) => ({ status: "current", phase: "executing", attemptId: id, recordedAt: id === "t1" ? "2026-09-23T00:05:00.000Z" : same }),
    });
    const considered = await f.coordinator.queue(project, undefined);
    await f.settle();
    assert.deepEqual([...considered], ["t1"]);
    assert.deepEqual(f.events.recovered, ["t1"], "the owner with two equally recent attempts is not resumed");
    assert.ok(f.events.diagnostics.includes("CURRENT_TASK_RECOVERY_AMBIGUOUS"));
    assert.equal(f.events.lastCurrent, true, "an unchanged Task is current");
    assert.deepEqual(f.events.settled, ["runtime-recovery:t1:4"]);
  });

  await assertContractCase("ADR-257: a coordinate runs once; only a readiness pass reopens a transient runtime failure", async () => {
    const f = fixture({ states: [task("t1", "worker")] });
    f.fail(new Error("ACP_RUNTIME_HOST_EXITED"));
    await f.coordinator.queue(project, undefined);
    await f.settle();
    assert.deepEqual(f.events.blocked, [], "a transient runtime loss waits for readiness, not the decision owner");
    assert.equal(f.coordinator.owns(project.id, "t1", "worker", 1), true, "a retained automatic readiness wait remains recovery progress");
    assert.equal(f.coordinator.owns(project.id, "t1", "writer", 1), false);
    await f.coordinator.queue(project, undefined);
    await f.settle();
    assert.equal(f.events.recovered.length, 1, "an ordinary pass never multiplies the attempt");
    f.succeed();
    await f.coordinator.queue(project, undefined, { afterReadiness: true });
    await f.settle();
    assert.equal(f.events.recovered.length, 2, "the readiness transition reopens it once");
    await f.coordinator.queue(project, undefined, { afterReadiness: true });
    await f.settle();
    assert.equal(f.events.recovered.length, 2, "a settled success is never reopened");
    assert.equal(f.coordinator.owns(project.id, "t1", "worker", 1), false);
  });

  await assertContractCase("ADR-257: a final failure reaches the decision owner; changed authority stops the resume", async () => {
    const f = fixture({ states: [task("t1", "worker"), task("t2", "writer")] });
    f.fail(new Error("TASK_RECOVERY_WORKSPACE_UNAVAILABLE"));
    await f.coordinator.queue(project, undefined, { eligibleAgentIds: new Set(["worker"]) });
    await f.settle();
    assert.deepEqual(f.events.recovered, ["t1"], "only owners whose runtime became ready are considered");
    assert.deepEqual(f.events.blocked, [["t1", "TASK_RECOVERY_WORKSPACE_UNAVAILABLE"]]);
    assert.equal(f.coordinator.owns(project.id, "t1", "worker", 1), false, "a final refusal must not promise automatic recovery");

    const g = fixture({ states: [task("t1", "worker")] });
    g.works.set("t1", task("t1", "someone-else"));
    await g.coordinator.queue(project, undefined);
    await g.settle();
    assert.equal(g.events.lastCurrent, false, "a reassigned Task is no longer current");
    const stale = fixture({ states: [task("t1", "worker")] });
    await stale.coordinator.queue({ ...project, revision: 2 }, undefined);
    await stale.settle();
    assert.equal(stale.events.lastCurrent, false, "an inactive project revision is no longer current");
  });

  // ADR-380: the dependency gate is for starting. A Task that already runs resumes after a restart moved its
  // dependency to the copy, or while that dependency waits for review.
  await assertContractCase("P10DUMBPIPE-01/ADR-380: a running Task resumes although its dependency moved or still waits for review", async () => {
    const selected = task("t1", "worker", { links: [{ kind: "depends_on", sourceId: "t1", targetId: "dep-old", hard: true }] });
    const f = fixture({ states: [selected] });
    f.works.set("t1", { ...selected, version: 5, links: [{ kind: "depends_on", sourceId: "t1", targetId: "dep-copy", hard: true }] });
    f.works.set("dep-copy", task("dep-copy", "writer", { lifecycle: "VERIFYING" }));
    await f.coordinator.queue(project, undefined);
    await f.settle();
    assert.equal(f.events.lastCurrent, true, "moved links and an unfinished dependency do not stop the resume");
    assert.deepEqual(f.events.blocked, []);

    const g = fixture({ states: [task("t1", "worker")] });
    g.works.set("t1", task("t1", "worker", { executionContract: { action: "work", stopCondition: "A different stop condition." } }));
    await g.coordinator.queue(project, undefined);
    await g.settle();
    assert.equal(g.events.lastCurrent, false, "a changed contract still stops the resume");
    const h = fixture({ states: [task("t1", "worker")] });
    h.works.set("t1", task("t1", "worker", { assignmentGeneration: 2 }));
    await h.coordinator.queue(project, undefined);
    await h.settle();
    assert.equal(h.events.lastCurrent, false, "a later handover still stops the resume");
  });

  await assertContractCase("ADR-257: the latest terminal consultant update travels with the resume", async () => {
    const f = fixture({ states: [task("t1", "worker")] });
    const seen = [];
    f.coordinator = new TaskRecoveryCoordinator({ executor: () => ({
      async recover(input) { seen.push(input.terminalUpdate); return undefined; },
      async taskRecoveryObservation() { return { status: "current", phase: "executing", recordedAt: "x" }; },
    }), slots: new SubagentTurnSlots(), recoveryStates: async () => [task("t1", "worker")], isManagedActivation: () => true, activationInProgress: () => false,
    activationObservation: async () => undefined, ownerHasLiveAttempt: () => false, projectActive: () => true,
    readWorkItem: async () => undefined, settled: async () => {}, blocked: async () => {}, record: async () => {}, reasonCode: () => "X" });
    await f.coordinator.queue(project, { messages: [
      { authorId: "worker", committedAt: "2026-09-22T23:00:00.000Z", consultantUpdate: { workItemId: "t1", kind: "submission" } },
      { authorId: "worker", committedAt: "2026-09-23T00:02:00.000Z", consultantUpdate: { workItemId: "t1", kind: "question" } },
      { authorId: "worker", committedAt: "2026-09-23T00:03:00.000Z", consultantUpdate: { workItemId: "t1", kind: "progress" } },
    ] });
    await f.settle();
    assert.deepEqual(seen, [undefined], "a non-terminal latest update carries no terminal marker");
  });

  await assertContractCase("ADR-276: a resume waits for a subagent slot; a human-directed resume never waits", async () => {
    const slots = new SubagentTurnSlots({ limit: 1 });
    const gate = Promise.withResolvers();
    const holding = slots.run(project.id, "running", "start", () => gate.promise);
    const human = task("t2", "writer", { executionContract: { action: "work", humanDirection: { actorId: "human" } } });
    const f = fixture({ states: [task("t1", "worker"), human], slots });
    await f.coordinator.queue(project, undefined);
    await f.settle();
    assert.deepEqual(f.events.recovered, ["t2"], "only the human-directed resume ran while the slot was taken");
    assert.deepEqual(slots.observe(project.id).queued, ["t1"]);
    gate.resolve();
    await holding;
    await f.settle();
    assert.deepEqual(f.events.recovered, ["t2", "t1"]);
    assert.equal(f.events.lastCurrent, true, "authority is checked after the wait");
    assert.deepEqual(slots.observe(project.id), { limit: 1, running: 0, queued: [] });
  });

  await assertContractCase("ADR-257: readiness reopening admits only typed transient runtime losses", () => {
    assert.equal(taskRecoveryReasonCanWaitForReadiness("ACP_RUNTIME_PROVIDER_UNAVAILABLE"), true);
    assert.equal(taskRecoveryReasonCanWaitForReadiness("ACP_RUNTIME_PROVIDER_UNAVAILABLE", false), false);
    assert.equal(taskRecoveryReasonCanWaitForReadiness("TASK_RECOVERY_WORKSPACE_UNAVAILABLE"), false);
    assert.equal(taskRecoveryReasonCanWaitForReadiness(undefined), false);
    const budget = new ExecutionFailureError({ version: 1, cause: "TASK_TOKEN_BUDGET_REACHED", stage: "admission", effect: "notStarted",
      recovery: "none", identity: { taskId: "t" } });
    assert.equal(taskRecoveryCanWaitForReadiness(budget, "ACP_RUNTIME_PROVIDER_UNAVAILABLE"), false, "a typed no-recovery outcome is final");
    assert.equal(taskRecoveryCanWaitForReadiness(new Error("x"), "ACP_RUNTIME_HOST_EXITED"), true);
  });
}
