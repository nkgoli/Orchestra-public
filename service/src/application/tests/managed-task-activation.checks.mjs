/** Managed Task activation retry contracts over a durable hierarchy-command journal. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import { ManagedTaskActivationService, ManagerHierarchyCommandJournalService } from "../../../dist/application/index.js";
import { ExecutionFailureError } from "../../../dist/ports/index.js";

/** Create mutable time and authority around one exact provider/model activation binding. */
function fixture() {
  let sequence = 0, timestamp = Date.parse("2026-09-15T12:00:00Z"), current = true;
  const events = new FakeEventStore(), waits = [], snapshots = [];
  const append = events.append.bind(events);
  /** Retain checkpoint snapshots to verify related custody markers share one append. */
  events.append = async request => { snapshots.push(structuredClone(request.event.payload.snapshot)); return append(request); };
  /** Expose the controlled activation clock. */
  const now = () => new Date(timestamp).toISOString();
  /** Hash activation command fingerprints and journal records. */
  const digest = value => createHash("sha256").update(value).digest("hex");
  const journal = new ManagerHierarchyCommandJournalService({ events, clock: { now }, eventIds: { nextId: () => `event-${++sequence}` }, digest });
  /** Advance controlled time to the requested retry deadline. */
  const waitUntil = async deadline => { waits.push(deadline); timestamp = Math.max(timestamp, Date.parse(deadline)); return true; };
  /** Construct a fresh activation worker over the retained journal and optional overrides. */
  const service = (overrides = {}) => new ManagedTaskActivationService({ journal, now, digest, waitUntil, ...overrides });
  const input = { workItemId: "task-1", assignmentGeneration: 1, sourceMessageId: "delegation-1",
    binding: { agentId: "agent-1", provider: "ollama", model: "exact-user-model" },
    authority: { tenantId: "tenant-1", projectId: "project-1", actor: { kind: "agent", id: "lead" }, correlationId: "correlation-1", classification: ["internal"] },
    isCurrent: async () => current };
  /** Read the durable activation observation for the fixture Task generation. */
  const observe = worker => worker.observation("tenant-1", "project-1", "task-1", 1);
  return { service, input, observe, journal, waits, snapshots, setCurrent: value => { current = value; } };
}

/** Proof produced only by a fresh local turn whose recovery packet failed before provider entry. */
function preDispatchFailure(attemptId, overrides = {}) {
  return { version: 1, cause: "TASK_RECOVERY_PRELAUNCH_PERSISTENCE_FAILED", stage: "admission",
    effect: "notStarted", recovery: "retryTask", identity: { taskId: "task-1", attemptId }, ...overrides };
}

/** Verify bounded transient retries, restart budgets, cancellation and post-dispatch recovery. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008: an authentication failure never spends the activation retry allowance, even on restart", async () => {
    for (const code of ["PROJECT_RUNTIME_NOT_AUTHENTICATED", "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED", "AUTHENTICATION_REQUIRED"]) {
      const f = fixture();
      let attempts = 0;
      const input = { ...f.input, activate: async () => {
        attempts++;
        if (code === "PROJECT_RUNTIME_NOT_AUTHENTICATED") throw new Error(code);
        throw new ExecutionFailureError({ ...preDispatchFailure("a"), cause: code,
          budget: { owner: "activation", attemptsUsed: 1, maximumAttempts: 3 } });
      } };
      assert.equal((await f.service().run(input)).reasonCode, code);
      const restored = await f.service().run(input);
      assert.equal(restored.reasonCode, code);
      assert.equal(restored.failure.budget.attemptsUsed, 0);
      assert.equal((await f.observe(f.service())).attempt, 1, "the exact journal attempt is still present");
      assert.equal(attempts, 1);
      assert.deepEqual(f.waits, []);
    }
  });

  await assertContractCase("FR-RUNTIME-008: sign-in preserves earlier transient start charges", async () => {
    const f = fixture();
    let calls = 0;
    const result = await f.service().run({ ...f.input, activate: async () => {
      throw new Error(++calls === 1 ? "PROJECT_GIT_OPERATION_BUSY" : "PROJECT_RUNTIME_NOT_AUTHENTICATED");
    } });
    assert.equal(calls, 2);
    assert.equal(result.failure.budget.attemptsUsed, 1);
    assert.equal(f.waits.length, 1);
  });

  await assertContractCase("ADR-202/FR-RUNTIME-008: native start retries are bounded, deduplicated and retain the exact selection", async () => {
    const f = fixture(), worker = f.service();
    let starts = 0, executions = 0;
    const input = { ...f.input, activate: async checkpoint => {
      starts++;
      if (starts < 3) throw Object.assign(new Error("safe provider details"), { reasonCode: starts === 1 ? "PROJECT_GIT_OPERATION_BUSY" : "ACP_RUNTIME_PROVIDER_UNAVAILABLE" });
      await checkpoint(); executions++;
    } };
    assert.deepEqual(await Promise.all([worker.run(input), worker.run(input)]), [{ status: "completed" }, { status: "completed" }]);
    assert.equal(starts, 3); assert.equal(executions, 1);
    assert.deepEqual(f.waits, ["2026-09-15T12:00:01.000Z", "2026-09-15T12:00:06.000Z"]);
    assert.deepEqual(await f.service().run(input), { status: "completed" });
    assert.equal(executions, 1);
    assert.deepEqual(await f.observe(worker), { attempt: 3, maximumAttempts: 3, executionStarted: true, status: "completed",
      executionMeaning: "Executor invoked; provider activity and workspace facts are reported separately.",
      acceptedAt: "2026-09-15T12:00:06.000Z", finishedAt: "2026-09-15T12:00:06.000Z" });
    await assert.rejects(f.service().run({ ...input, binding: { ...input.binding, model: "replacement" } }), /CONFLICT|MISMATCH/u);
  });
  await assertContractCase("ADR-363/FR-RUNTIME-008: exact pre-provider persistence proof retries one Task generation and coalesces duplicate starts", async () => {
    const f = fixture(), worker = f.service();
    const binding = structuredClone(f.input.binding);
    let starts = 0, providerTurns = 0;
    const input = { ...f.input, activate: async checkpoint => {
      const attemptId = `attempt-${++starts}`;
      await checkpoint(attemptId);
      // An idempotent checkpoint must retain the same delivered attempt.
      await checkpoint(attemptId);
      if (starts < 3) throw new ExecutionFailureError(preDispatchFailure(attemptId));
      providerTurns++;
    } };
    const first = worker.run(input), duplicate = worker.run(input);
    assert.equal(duplicate, first);
    assert.deepEqual(await Promise.all([first, duplicate]), [{ status: "completed" }, { status: "completed" }]);
    assert.equal(starts, 3); assert.equal(providerTurns, 1);
    const positive = f.snapshots.filter(value => value.completedStepIds.includes("execution"));
    assert.ok(positive.length > 0);
    assert.ok(positive.every(value => value.completedStepIds.some(step => step.startsWith("execution:"))),
      "legacy positive custody and exact attempt binding are published atomically");
    assert.equal(input.assignmentGeneration, 1); assert.deepEqual(input.binding, binding);
    assert.deepEqual(f.waits, ["2026-09-15T12:00:01.000Z", "2026-09-15T12:00:06.000Z"]);
    const observation = await f.observe(worker);
    assert.equal(observation.attempt, 3); assert.equal(observation.maximumAttempts, 3);
    assert.equal(observation.executionStarted, true); assert.equal(observation.status, "completed");
    assert.deepEqual(await f.service().run(input), { status: "completed" });
    assert.equal(starts, 3); assert.equal(providerTurns, 1);
    await assert.rejects(f.service().run({ ...input, binding: { ...binding, model: "replacement" } }), /CONFLICT|MISMATCH/u);
  });
  await assertContractCase("ADR-202/FR-RUNTIME-009: restart retains retry deadline and budget; exhausted failures do not replay", async () => {
    const f = fixture(); let starts = 0;
    const input = { ...f.input, activate: async () => { starts++; throw new Error("ACP_RUNTIME_PROVIDER_UNAVAILABLE"); } };
    assert.deepEqual(await f.service({ waitUntil: async () => false }).run(input), { status: "inactive" });
    assert.equal(starts, 1);
    assert.equal((await f.observe(f.service())).status, "retry");
    const expected = await f.service().run(input);
    assert.equal(expected.status, "failed");
    assert.equal(expected.reasonCode, "ACP_RUNTIME_PROVIDER_UNAVAILABLE");
    assert.deepEqual(expected.failure.budget, { owner: "activation", attemptsUsed: 3, maximumAttempts: 3 });
    assert.equal(starts, 3);
    assert.deepEqual(await f.service().run(input), expected); assert.equal(starts, 3);
    assert.equal((await f.observe(f.service())).attempt, 3);
  });
  await assertContractCase("ADR-363/FR-RUNTIME-009: independent activation workers cannot bind different attempts to one positive checkpoint", async () => {
    const f = fixture(); let assignments = 0, providerTurns = 0;
    const input = { ...f.input, activate: async checkpoint => {
      const attemptId = `attempt-${++assignments}`;
      await checkpoint(attemptId); providerTurns++;
    } };
    const results = await Promise.all([f.service().run(input), f.service().run(input)]);
    assert.equal(providerTurns, 1);
    assert.equal(results.filter(value => value.status === "completed").length, 1);
    assert.equal(results.filter(value => value.status === "recoveryRequired").length, 1);
    assert.equal((await f.observe(f.service())).status, "completed", "the losing claim cannot replace the executing worker's outcome");
    for (const snapshot of f.snapshots) {
      assert.ok(snapshot.completedStepIds.filter(step => step.startsWith("execution:")).length <= 1);
    }
  });
  await assertContractCase("ADR-363/FR-RUNTIME-009: shutdown preserves a post-checkpoint retry and restart never replenishes its activation budget", async () => {
    const f = fixture(); let starts = 0;
    const input = { ...f.input, activate: async checkpoint => {
      const attemptId = `attempt-${++starts}`;
      await checkpoint(attemptId);
      throw new ExecutionFailureError(preDispatchFailure(attemptId));
    } };
    const shutdown = f.service({ waitUntil: async deadline => {
      const saved = await f.observe(f.service());
      assert.equal(saved.status, "retry"); assert.equal(saved.executionStarted, true);
      assert.equal(saved.retryAt, deadline);
      assert.deepEqual(saved.failure, preDispatchFailure("attempt-1", {
        budget: { owner: "activation", attemptsUsed: 1, maximumAttempts: 3 },
      }));
      return false;
    } });
    assert.deepEqual(await shutdown.run(input), { status: "inactive" });
    assert.equal(starts, 1);
    const exhausted = await f.service().run(input);
    assert.deepEqual(exhausted, { status: "failed", reasonCode: "TASK_RECOVERY_PRELAUNCH_PERSISTENCE_FAILED",
      failure: preDispatchFailure("attempt-3", { budget: { owner: "activation", attemptsUsed: 3, maximumAttempts: 3 } }) });
    assert.equal(starts, 3);
    assert.deepEqual(f.waits, ["2026-09-15T12:00:01.000Z", "2026-09-15T12:00:06.000Z"]);
    assert.deepEqual(await f.service().run(input), exhausted);
    assert.equal(starts, 3); assert.equal((await f.observe(f.service())).attempt, 3);
  });
  await assertContractCase("ADR-202/FR-RUNTIME-009: pause and changed authorization cancel delayed dispatch", async () => {
    const f = fixture(); let starts = 0;
    const worker = f.service({ waitUntil: async () => { f.setCurrent(false); return true; } });
    assert.deepEqual(await worker.run({ ...f.input, activate: async () => { starts++; throw new Error("PROJECT_GIT_OPERATION_BUSY"); } }), { status: "inactive" });
    assert.equal(starts, 1);
  });
  await assertContractCase("ADR-363/FR-RUNTIME-009: human stop or changed authority during a persisted pre-provider wait prevents another dispatch", async () => {
    const f = fixture(); let starts = 0;
    const input = { ...f.input, activate: async checkpoint => {
      const attemptId = `attempt-${++starts}`;
      await checkpoint(attemptId);
      throw new ExecutionFailureError(preDispatchFailure(attemptId));
    } };
    const worker = f.service({ waitUntil: async () => {
      assert.equal((await f.observe(f.service())).status, "retry");
      f.setCurrent(false);
      return true;
    } });
    assert.deepEqual(await worker.run(input), { status: "inactive" });
    assert.equal(starts, 1);
    assert.deepEqual(await f.service().run(input), { status: "inactive" });
    assert.equal(starts, 1);
  });
  await assertContractCase("ADR-202/FR-RUNTIME-008: a crash after execution custody requires recovery even with no private session packet", async () => {
    for (const attemptId of [undefined, "attempt-1"]) {
      const f = fixture(); let starts = 0;
      const input = { ...f.input, activate: async checkpoint => {
        starts++; await checkpoint(attemptId); f.setCurrent(false); throw new Error("simulated shutdown");
      } };
      assert.deepEqual(await f.service().run(input), { status: "inactive" });
      const observation = await f.observe(f.service());
      assert.equal(observation.executionStarted, true); assert.equal(observation.status, "pending");
      f.setCurrent(true);
      assert.deepEqual(await f.service().run(input), { status: "recoveryRequired" });
      assert.equal(starts, 1); assert.equal(f.waits.length, 0);
    }
  });
  await assertContractCase("ADR-363/FR-RUNTIME-008: post-checkpoint retries reject unbound, mismatched and uncertain pre-provider proof", async () => {
    for (const { name, checkpointKind = "exact", overrides = {} } of [
      { name: "no checkpoint", checkpointKind: "none" },
      { name: "legacy checkpoint has no exact attempt", checkpointKind: "legacy" },
      { name: "different Task", overrides: { identity: { taskId: "task-other", attemptId: "attempt-1" } } },
      { name: "different attempt", overrides: { identity: { taskId: "task-1", attemptId: "attempt-other" } } },
      { name: "provider session already present", overrides: { identity: { taskId: "task-1", attemptId: "attempt-1", sessionId: "session-1" } } },
      { name: "unknown provider progress identity", overrides: { identity: { taskId: "task-1", attemptId: "attempt-1", requestId: "provider-request" } } },
      { name: "different cause", overrides: { cause: "TASK_RECOVERY_PACKET_INVALID" } },
      { name: "uncertain effect", overrides: { effect: "uncertain" } },
      { name: "completed effect", overrides: { effect: "completed" } },
      { name: "execution stage", overrides: { stage: "execution" } },
      { name: "reconciliation required", overrides: { recovery: "reconcile" } },
    ]) {
      const f = fixture(); let starts = 0;
      const outcome = preDispatchFailure("attempt-1", overrides);
      const input = { ...f.input, activate: async checkpoint => {
        starts++;
        if (checkpointKind !== "none") await checkpoint(checkpointKind === "exact" ? "attempt-1" : undefined);
        throw new ExecutionFailureError(outcome);
      } };
      const result = await f.service().run(input);
      assert.deepEqual(result, { status: "failed", reasonCode: outcome.cause, failure: outcome }, name);
      assert.deepEqual(await f.service().run(input), result, name);
      assert.equal(starts, 1, name); assert.equal(f.waits.length, 0, name);
    }
    const f = fixture(); let starts = 0;
    const input = { ...f.input, activate: async checkpoint => {
      starts++; await checkpoint("attempt-1");
      throw new Error("TASK_RECOVERY_PRELAUNCH_PERSISTENCE_FAILED");
    } };
    const untyped = await f.service().run(input);
    assert.equal(untyped.status, "failed"); assert.equal(untyped.failure.effect, "uncertain");
    assert.equal(untyped.failure.recovery, "reconcile");
    assert.deepEqual(await f.service().run(input), untyped);
    assert.equal(starts, 1); assert.equal(f.waits.length, 0);
  });
  await assertContractCase("ADR-363/FR-RUNTIME-008: a delivered attempt cannot change after its execution checkpoint", async () => {
    const f = fixture(); let starts = 0, providerTurns = 0;
    const input = { ...f.input, activate: async checkpoint => {
      starts++; await checkpoint("attempt-1"); await checkpoint("attempt-other"); providerTurns++;
    } };
    const result = await f.service().run(input);
    assert.equal(result.status, "failed"); assert.equal(result.reasonCode, "MANAGED_ACTIVATION_ATTEMPT_CHANGED");
    assert.equal(result.failure.effect, "uncertain"); assert.equal(result.failure.recovery, "reconcile");
    assert.deepEqual(await f.service().run(input), result);
    assert.equal(starts, 1); assert.equal(providerTurns, 0); assert.equal(f.waits.length, 0);
  });
  await assertContractCase("ADR-202/FR-RUNTIME-008: unknown, access, conflict and post-dispatch failures are never blindly retried", async () => {
    for (const [reasonCode, executed] of [["PROVIDER_AUTHENTICATION_FAILED", false], ["PROJECT_GIT_TARGET_CHANGED", false],
      ["UNEXPECTED_RUNTIME_FAILURE", false], ["ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE", false],
      ["PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE", true],
      ["CONVERSATIONAL_WORKSPACE_EVIDENCE_BOUND_EXCEEDED", false], ["PERSISTENT_BACKEND_CANCELLED", true],
      ["ACP_RUNTIME_PROVIDER_UNAVAILABLE", true]]) {
      const f = fixture(); let starts = 0;
      const input = { ...f.input, activate: async checkpoint => { starts++; if (executed) await checkpoint(); throw new Error(reasonCode); } };
      const expected = await f.service().run(input);
      assert.equal(expected.status, "failed"); assert.equal(expected.reasonCode, reasonCode);
      assert.equal(expected.failure.effect, executed ? "uncertain" : "notStarted");
      if (reasonCode.endsWith("REQUEST_TOO_LARGE")) assert.equal(expected.failure.budget.attemptsUsed, 0);
      assert.deepEqual(await f.service().run(input), expected);
      assert.equal(starts, 1); assert.equal(f.waits.length, 0);
    }
  });
  await assertContractCase("FR-RUNTIME-009: reporting and transport budgets cannot become fresh activation retries", async () => {
    for (const failure of [
      { stage: "reporting", effect: "completed", recovery: "none", budget: { owner: "reporting", attemptsUsed: 2, maximumAttempts: 2 } },
      { stage: "transport", effect: "uncertain", recovery: "reconcile", budget: { owner: "transport", attemptsUsed: 3, maximumAttempts: 3 } },
    ]) {
      const f = fixture(); let starts = 0;
      const outcome = { version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", identity: { taskId: "task-1", attemptId: "attempt-1", sessionId: "session-1" }, ...failure };
      const input = { ...f.input, activate: async () => { starts++; throw new ExecutionFailureError(outcome); } };
      assert.deepEqual((await f.service().run(input)).failure, outcome);
      assert.deepEqual((await f.service().run(input)).failure, outcome);
      assert.equal(starts, 1); assert.equal(f.waits.length, 0);
    }
    for (const owner of ["reporting", "transport", "task", "activation"]) {
      const f = fixture(); let starts = 0;
      const outcome = preDispatchFailure("attempt-1", { budget: { owner, attemptsUsed: 1, maximumAttempts: 5 } });
      const input = { ...f.input, activate: async checkpoint => {
        starts++; await checkpoint("attempt-1"); throw new ExecutionFailureError(outcome);
      } };
      const result = await f.service().run(input);
      assert.deepEqual(result, { status: "failed", reasonCode: outcome.cause, failure: outcome }, owner);
      assert.deepEqual(await f.service().run(input), result, owner);
      assert.equal(starts, 1, owner); assert.equal(f.waits.length, 0, owner);
    }
  });
}
