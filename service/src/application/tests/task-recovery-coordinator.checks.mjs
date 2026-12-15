/** P10STRUCTURE-01/ADR-257: the Task recovery coordinator selects one exact attempt per owner, revalidates authority, and reopens only on readiness. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { ManagerAttentionService, TaskActivationOwner, ProviderSessionWaits, SubagentTurnSlots, TaskRecoveryCoordinator, taskRecoveryReasonCanWaitForReadiness, taskRecoveryCanWaitForReadiness } from "../../../dist/application/index.js";
import { ExecutionFailureError } from "../../../dist/ports/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const project = { id: "project-1", revision: 3, team: { manager: { id: "lead" }, consultants: [{ id: "worker" }, { id: "writer" }] } };

/** A managed in-progress Task owned by `owner`. */
function task(id, owner, extra = {}) {
  return { id, kind: "task", lifecycle: "IN_PROGRESS", waitKind: "NONE", version: 4, assignmentGeneration: 1, titleRef: "t", descriptionRef: "d",
    parentId: "feature-1", aclSnapshotId: "acl", links: [], classification: [], planTask: { workKind: "work" },
    executionContract: { action: "work" },
    assignments: [{ generation: 1, owner: { kind: "agent", id: owner }, responsibilityAssignmentId: "r", assignedAt: "2026-09-23T00:00:00.000Z", active: true }],
    ...extra };
}

/** Fakes for every port, with a controllable executor. */
function fixture({ states, recoveryFor = () => ({ status: "current", phase: "executing", recordedAt: "2026-09-23T00:01:00.000Z", attemptId: "a" }),
  slots = new SubagentTurnSlots(), providerWaits, restoreHumanHold, recoveryChannel, taskBudgetReached, paused = async () => false, resumeReceipt,
  activationObservation = async () => ({ status: "pending", executionStarted: true }) }) {
  const events = { recovered: [], settled: [], blocked: [], diagnostics: [] };
  let outcome = async () => ({ status: "completed" });
  const works = new Map(states.map((state) => [state.id, state]));
  const executor = {
    async recover(input) { events.recovered.push(input.workItem.id); events.resumeAfterPause = input.resumeAfterPause; input.current = await input.isCurrent(); events.lastCurrent = input.current; return outcome(input); },
    async taskRecoveryObservation({ workItemId }) { return recoveryFor(workItemId); },
  };
  const coordinator = new TaskRecoveryCoordinator({
    executor: () => executor, paused, resumeReceipt, providerWaits, restoreHumanHold, recoveryChannel, taskBudgetReached,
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

const resetAt = "2026-09-23T02:00:00.000Z";
const hosted = { ...project, team: { ...project.team, consultants: [
  { id: "worker", runtimeKind: "claude-code-cli", providerProfileId: "shared" },
  { id: "writer", runtimeKind: "claude-code-cli", providerProfileId: "shared", executionBackendId: "acp-runtime", billing: { kind: "subscription" } },
  { id: "api", runtimeKind: "claude-code-cli", providerProfileId: "shared", billing: { kind: "anthropicApi" } },
  { id: "separate", runtimeKind: "claude-code-cli", providerProfileId: "other" },
  { id: "remote", runtimeKind: "claude-code-cli", providerProfileId: "shared", executionBackendId: "remote" },
  { id: "independent", runtimeKind: "codex-cli", providerProfileId: "shared" },
] } };

/** The persisted observation for a retained turn with an explicit provider reset. */
function quotaObservation(taskId) {
  const attemptId = "attempt-" + taskId;
  const failure = { version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED", stage: "execution",
    effect: "uncertain", recovery: "reconcile", identity: { taskId, attemptId }, providerResetAt: resetAt };
  return { status: "current", phase: "failed", attemptId, failure, failureRetryable: false, failureReasonCode: failure.cause };
}

/** Drive the real session scheduler without changing process time or sleeping. */
function providerClock(now = "2026-09-23T01:00:00.000Z") {
  const timers = [], diagnostics = [], changes = [];
  const providerWaits = new ProviderSessionWaits({ now: () => now, changed: id => changes.push(id),
    record: async event => { diagnostics.push(event); },
    waitUntil: at => new Promise(resolve => timers.push({ at, resolve })) });
  return { providerWaits, diagnostics, changes, deadlines: () => timers.map(timer => timer.at),
    async wake(at, running = true) {
      now = at;
      assert.equal(timers.length, 1, "one timer serves all assignments sharing the account");
      timers.shift().resolve(running);
      await new Promise(resolve => setImmediate(resolve));
    } };
}

/** Run every coordinator contract. */
export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-008: a direct Task holds for sign-in across restart before it has a workspace", async () => {
    const store = new FakeEventStore();
    const digest = value => createHash("sha256").update(value).digest("hex");
    const now = () => "2026-09-23T01:00:00.000Z";
    const state = task("direct", "worker", { executionContract: { action: "work", humanDirection: { sourceMessageId: "command" } } });
    let calls = 0;
    function start() {
      const { providerWaits } = providerClock();
      const managerAttention = new ManagerAttentionService({ events: store, clock: { now }, digest, eventIds: { nextId: () => "activation-receipt" } });
      const owner = new TaskActivationOwner({ tenantId: "t", digest, providerWaits, managerAttention, now,
        slots: new SubagentTurnSlots(), project: async () => hosted, active: () => true,
        commands: { automatedWorkGroups: async () => [], activate: async () => {
          if (++calls === 1) throw new Error("PROJECT_RUNTIME_NOT_AUTHENTICATED");
        } },
        refreshTaskContext: async context => context, safeReasonCode: error => error.message, diagnostic: async () => {},
        recordHumanCommandReceipt: (p, sourceId, workItemId, status, reasonCode, clientRef) =>
          managerAttention.recordCommandReceipt({ sourceId, clientRef, action: "createTask", workItemId, status, reasonCode,
            decisionAuthority: "human", reason: "Direct command needs attention", expectedVersion: 0 },
          { tenantId: "t", projectId: p.id, actor: { kind: "user", id: "user" }, correlationId: "direct-start", classification: ["internal"] }),
      });
      return { providerWaits, owner, async dispatch(generation) {
        owner.queue({ project: hosted, sourceMessageId: "command", activation: {
          dispatch: { targetAgentId: "worker", workItemId: state.id }, taskContext: { workItemId: state.id,
            workItemVersion: state.version, assignmentGeneration: generation, executionContract: state.executionContract } } });
        await Promise.all(owner.pending());
      } };
    }
    const first = start();
    await first.dispatch(1);
    assert.deepEqual(first.providerWaits.decision(hosted, state), { signInRequired: true });
    const cold = start();
    const scan = fixture({ states: [state], providerWaits: cold.providerWaits, activationObservation: async () => undefined,
      recoveryFor: () => ({ status: "absent" }), restoreHumanHold: cold.owner.restoreHumanHold.bind(cold.owner) });
    await scan.coordinator.queue(hosted);
    assert.deepEqual(cold.providerWaits.decision(hosted, state), { signInRequired: true });
    assert.deepEqual(scan.events.recovered, []);
    const replay = start();
    await replay.dispatch(1);
    assert.equal(calls, 1, "replaying the original direct command does not contact the provider");
    assert.deepEqual(replay.providerWaits.decision(hosted, state), { signInRequired: true });
    await replay.dispatch(2);
    assert.equal(calls, 2, "an explicitly renewed assignment does not inherit the prior hold");
  });

  await assertContractCase("FR-RUNTIME-008: restore only terminal sign-in and request-size interruptions within the exact Task and project", () => {
    const { providerWaits } = providerClock();
    const saved = (generation, reasonCode, extra = {}) => ({ projectId: hosted.id, status: "completed", completedStepIds: [],
      command: { commandKind: "managedActivation", assignmentGeneration: generation, workItemId: "task:1", attempt: 1 },
      version: 1, result: { status: "failed", reasonCode }, ...extra });
    const login = "PROJECT_RUNTIME_NOT_AUTHENTICATED";
    const stale = saved(4, login);
    const receipts = [saved(1, login), saved(2, "PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED"),
      saved(3, login, { projectId: "another" }), { ...stale, command: { ...stale.command, attempt: 2 }, result: undefined, status: "accepted" },
      stale, saved(5, login, { result: { status: "failed", failure: { cause: "AUTHENTICATION_REQUIRED" } } }),
      saved(6, "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"), saved(7, "PERMISSION_DENIED")];
    providerWaits.restoreInterruptions(hosted.id, receipts);
    providerWaits.restoreInterruptions(hosted.id, receipts);
    assert.deepEqual(providerWaits.unchargedGenerations({ projectId: hosted.id, id: "task:1" }), new Set([1, 5, 6]));
    assert.equal(providerWaits.unchargedGenerations({ projectId: "another", id: "task:1" }), undefined);
    assert.equal(providerWaits.unchargedGenerations({ projectId: hosted.id, id: "task:2" }), undefined);
    assert.equal(providerWaits.decision(hosted, task("task:1", "worker")), undefined);
    const prior = { ...task("task:1", "worker").assignments[0], generation: 6, active: false };
    const current = { ...prior, generation: 7, active: true };
    const state = task("task:1", "worker", { projectId: hosted.id, assignmentGeneration: 7, assignments: [prior, current], submissions: [] });
    assert.equal(providerWaits.repeatedRequestTooLarge(state), false);
    assert.equal(providerWaits.requireChoice(hosted, "worker", state.id, 7, "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE"), false);
    assert.equal(providerWaits.repeatedRequestTooLarge(state), true);
    assert.equal(providerWaits.repeatedRequestTooLarge({ ...state, assignmentGeneration: 8 }), false);
    assert.equal(providerWaits.repeatedRequestTooLarge({ ...state, assignments: [{ ...prior, owner: { kind: "agent", id: "writer" } }, current] }), false);
    assert.equal(providerWaits.repeatedRequestTooLarge({ ...state, submissions: [{ submittedAt: prior.assignedAt }] }), false);
  });

  await assertContractCase("FR-RUNTIME-008: startup never replays an oversized Task or blocks other Tasks on its account", async () => {
    const state = task("size", "worker", { projectId: hosted.id });
    const clock = providerClock();
    const prior = quotaObservation(state.id);
    const failure = { ...prior.failure, cause: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE", providerResetAt: undefined, recovery: "none" };
    const f = fixture({ states: [state], providerWaits: clock.providerWaits,
      recoveryFor: () => ({ ...prior, failure, failureReasonCode: failure.cause }) });
    await f.coordinator.queue(hosted);
    await f.coordinator.queue(hosted, undefined, { afterReadiness: true });
    await f.settle();
    assert.deepEqual(clock.providerWaits.unchargedGenerations(state), new Set([1]));
    assert.equal(clock.providerWaits.decision(hosted, state), undefined);
    assert.equal(clock.providerWaits.limited(hosted, "worker"), false);
    assert.deepEqual(clock.deadlines(), []);
    assert.deepEqual(f.events.recovered, []);
  });

  await assertContractCase("FR-RUNTIME-008: a login hold survives startup, timer changes and provider readiness without retry or automatic rescue", async () => {
    const signedOut = { ...hosted, team: { ...hosted.team, manager: { id: "lead", runtimeKind: "codex-cli" } } };
    for (const mode of ["admission", "legacy", "turn", "readiness"]) {
      const state = task(mode, "worker");
      const clock = providerClock();
      const prior = quotaObservation(state.id);
      const failure = { ...prior.failure, cause: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED", providerResetAt: undefined, recovery: "none" };
      const f = fixture({ states: [state], providerWaits: clock.providerWaits,
        ...(mode === "legacy" ? {
          activationObservation: async () => ({ status: "failed", reasonCode: "AUTHENTICATION_REQUIRED" }),
          recoveryFor: () => ({ status: "absent" }),
        } : mode === "admission" ? {
          activationObservation: async () => ({ status: "failed", executionStarted: false,
            failure: { stage: "admission", cause: "PROJECT_RUNTIME_NOT_AUTHENTICATED", identity: { taskId: state.id } } }),
          recoveryFor: () => ({ status: "absent" }),
        } : mode === "turn" ? { recoveryFor: () => ({ ...prior, failure, failureReasonCode: failure.cause }) } : {}) });
      if (mode === "readiness") f.fail(new Error("PROJECT_RUNTIME_NOT_AUTHENTICATED"));
      await f.coordinator.queue(signedOut);
      await f.settle();
      assert.deepEqual(clock.providerWaits.decision(signedOut, state), { signInRequired: true });
      assert.deepEqual(clock.providerWaits.unchargedGenerations({ id: state.id, projectId: signedOut.id }), new Set([1]));
      assert.equal(clock.providerWaits.eligibleForManager(signedOut, state), false);
      assert.deepEqual(clock.deadlines(), []);
      assert.deepEqual(f.events.blocked, []);
      f.succeed();
      await f.coordinator.queue(signedOut, undefined, { afterReadiness: true });
      await f.settle();
      assert.deepEqual(f.events.recovered, mode === "readiness" ? [mode] : []);
      assert.equal(clock.providerWaits.decision(signedOut, { ...state, assignmentGeneration: 2 }), undefined);
    }
    assert.equal(taskRecoveryReasonCanWaitForReadiness("PROJECT_RUNTIME_NOT_AUTHENTICATED"), false);
    const clock = providerClock();
    for (const reason of ["PERSISTENT_BACKEND_PERMISSION_DENIED", "PROJECT_RUNTIME_PROVIDER_UNAVAILABLE", "ACP_RUNTIME_HOST_FAILED"]) {
      assert.equal(clock.providerWaits.requireChoice(signedOut, "worker", "other", 1, reason), false);
    }
  });

  await assertContractCase("PM-125: a budget interrupt survives restart and only the current grant releases it", async () => {
    const state = task("interrupted", "worker");
    const { providerWaits } = providerClock();
    const prior = quotaObservation(state.id);
    const failure = { ...prior.failure, cause: "PERSISTENT_BACKEND_CANCELLED", providerResetAt: undefined };
    const f = fixture({ states: [state], providerWaits, taskBudgetReached: async () => true,
      recoveryFor: () => ({ ...prior, failure }), resumeReceipt: async () => prior.attemptId });
    await f.coordinator.queue(hosted);
    await f.settle();
    assert.deepEqual(providerWaits.decision(hosted, state), { usageLimit: "task" });
    assert.deepEqual(f.events.recovered, []);
    providerWaits.clearTaskBudget(hosted, { ...state, assignmentGeneration: 2 });
    assert.ok(providerWaits.decision(hosted, state));
    providerWaits.clearTaskBudget(hosted, state);
    assert.equal(providerWaits.decision(hosted, state), undefined);
    const next = fixture({ states: [state], providerWaits, taskBudgetReached: async () => false,
      recoveryFor: () => ({ ...prior, failure: { ...failure, cause: "TASK_TOKEN_BUDGET_REACHED" } }) });
    await next.coordinator.queue(hosted);
    assert.equal(providerWaits.decision(hosted, state), undefined);
    providerWaits.requireChoice(hosted, "worker", state.id, 1, prior.failure.cause);
    providerWaits.clearTaskBudget(hosted, state);
    assert.equal(providerWaits.decision(hosted, state).usageLimit, "provider");
  });

  await assertContractCase("PM-125: confirmed limits without reset require a choice and only an independent account is eligible", async () => {
    for (const [cause, kind] of [["PERSISTENT_BACKEND_PROVIDER_QUOTA_EXHAUSTED", "provider"], ["TASK_TOKEN_BUDGET_REACHED", "task"]]) {
      const state = task("stopped", "worker");
      const clock = providerClock();
      const { providerWaits } = clock;
      const prior = quotaObservation(state.id);
      const failure = { ...prior.failure, cause, providerResetAt: undefined, recovery: "none" };
      const f = fixture({ states: [state], providerWaits, recoveryFor: () => ({ ...prior, failure }) });
      await f.coordinator.queue(hosted);
      await f.settle();
      assert.deepEqual(providerWaits.decision(hosted, state), { usageLimit: kind });
      assert.deepEqual(clock.deadlines(), []);
      assert.deepEqual(f.events.recovered, []);
      const withManager = manager => ({ ...hosted, team: { ...hosted.team, manager } });
      assert.equal(providerWaits.eligibleForManager(withManager({ id: "lead", runtimeKind: "codex-cli" }), state), kind === "provider");
      assert.equal(providerWaits.eligibleForManager(withManager({ id: "lead", runtimeKind: "claude-code-cli", providerProfileId: "shared" }), state), false);
      assert.equal(providerWaits.decision(hosted, task(state.id, "writer")), undefined);
      assert.equal(providerWaits.decision(hosted, { ...state, lifecycle: "CLOSED" }), undefined);
    }
  });

  await assertContractCase("FR-RUNTIME-008: provider waits share a clock across projects, extend once and isolate accounts and backends", async () => {
    const clock = providerClock();
    const waits = clock.providerWaits;
    const other = { ...hosted, id: "project-2" };
    const resumed = [];
    const worker = "worker.sub-0123456789ab";
    const state = task("same-id", worker);
    const defer = (p, owner, marker) => waits.defer(p, owner, state.id, 1, async () => { resumed.push(marker); });
    for (const invalid of ["invalid", "2026-09-22T22:00:00.000Z", "2027-01-01T00:00:00.000Z"]) waits.observe(hosted, worker, invalid);
    assert.deepEqual(clock.deadlines(), []);
    waits.observe(hosted, worker, resetAt);
    for (const owner of ["independent", "separate", "remote", "api"]) assert.equal(defer(hosted, owner, owner), false);
    assert.equal(defer(hosted, worker, "obsolete"), true);
    assert.equal(defer(hosted, worker, "latest"), true);
    assert.equal(defer(other, "writer", "other project"), true);
    assert.deepEqual(clock.changes, [hosted.id, other.id]);
    assert.equal(waits.resetAt(hosted, state), resetAt);
    assert.equal(waits.resetAt(hosted, { ...state, assignmentGeneration: 2 }), undefined);
    assert.equal(waits.resetAt(hosted, task(state.id, "writer")), undefined);
    const later = "2026-09-23T03:30:00.000Z";
    waits.observe(other, "writer", later);
    waits.observe(hosted, worker, resetAt);
    assert.equal(waits.resetAt(hosted, state), later);
    await clock.wake(resetAt);
    assert.deepEqual(clock.deadlines(), [later]);
    assert.deepEqual(resumed, []);
    await clock.wake(later);
    assert.deepEqual(resumed, ["latest", "other project"]);
    assert.deepEqual(clock.deadlines(), []);
    assert.equal(waits.resetAt(hosted, state), undefined);
    assert.equal(defer(hosted, worker, "late"), false);
    assert.deepEqual(clock.diagnostics.map(event => event.code),
      ["TASK_PROVIDER_LIMIT_WAIT", "TASK_PROVIDER_LIMIT_WAIT", "TASK_PROVIDER_LIMIT_RELEASED", "TASK_PROVIDER_LIMIT_RELEASED"]);
  });

  await assertContractCase("FR-RUNTIME-008: a later quota failure stops an already recovered assignment", async () => {
    const clock = providerClock();
    const state = task("held", "worker");
    let recovery = { status: "current", phase: "executing", attemptId: "first" };
    const f = fixture({ states: [state], providerWaits: clock.providerWaits, recoveryFor: () => recovery });
    await f.coordinator.queue(hosted);
    await f.settle();
    assert.deepEqual(f.events.recovered, ["held"]);
    recovery = quotaObservation("held");
    await f.coordinator.queue(hosted);
    await f.coordinator.queue(hosted);
    assert.deepEqual(clock.providerWaits.decision(hosted, state), { usageLimit: "provider", providerResetAt: resetAt });
    await clock.wake(resetAt);
    await f.coordinator.queue(hosted);
    await f.settle();
    assert.deepEqual(f.events.recovered, ["held"]);
    assert.deepEqual(f.events.blocked, []);
  });

  await assertContractCase("FR-RUNTIME-008: startup restores the quota decision without resuming at reset or after readiness", async () => {
    const state = task("held", "worker", { executionContract: { action: "work", stopCondition: "Keep the saved result." } });
    const before = structuredClone(state);
    const slots = new SubagentTurnSlots({ limit: 1 });
    const start = clock => fixture({ states: [state], slots, providerWaits: clock.providerWaits, recoveryFor: quotaObservation,
      activationObservation: async () => ({ status: "failed", executionStarted: true }),
      recoveryChannel: async () => ({ messages: [{ authorId: "worker", committedAt: "2026-09-23T01:45:00.000Z",
        consultantUpdate: { workItemId: state.id, kind: "submission" } }] }) });
    const oldClock = providerClock();
    const old = start(oldClock);
    await old.coordinator.queue(hosted);
    await oldClock.wake("2026-09-23T01:25:00.000Z", false);
    assert.deepEqual(old.events.recovered, [], "shutdown cancels the wake without running a turn");
    const clock = providerClock("2026-09-23T01:30:00.000Z");
    const f = start(clock);
    let resumed;
    f.run(async input => { resumed = input; return undefined; });
    for (const afterReadiness of [false, true, true]) await f.coordinator.queue(hosted, undefined, { afterReadiness });
    assert.deepEqual(clock.deadlines(), [resetAt]);
    assert.deepEqual(clock.providerWaits.decision(hosted, state), { usageLimit: "provider", providerResetAt: resetAt });
    assert.equal(f.coordinator.busyAgent(hosted.id, "worker"), false);
    assert.deepEqual(slots.observe(hosted.id), { limit: 1, running: 0, queued: [] });
    assert.deepEqual(f.events.recovered, []);
    await clock.wake(resetAt);
    await f.coordinator.queue(hosted, undefined, { afterReadiness: true });
    await f.settle();
    assert.deepEqual(f.events.recovered, []);
    assert.equal(resumed, undefined);
    assert.deepEqual(state, before);
    assert.equal(clock.providerWaits.decision(hosted, state).usageLimit, "provider");
    assert.equal(clock.providerWaits.decision(hosted, { ...state, assignmentGeneration: 2 }), undefined);
    assert.deepEqual(f.events.blocked, []);
    const expired = providerClock("2026-09-23T02:01:00.000Z");
    const later = start(expired);
    await later.coordinator.queue(hosted);
    await later.settle();
    assert.deepEqual(later.events.recovered, [], "shutdown cannot turn a limit into consent");
    assert.equal(expired.providerWaits.decision(hosted, state).usageLimit, "provider");
    assert.deepEqual(expired.deadlines(), []);
  });

  await assertContractCase("FR-RUNTIME-008: a paused owner restores the shared limit without auto-resuming itself", async () => {
    const clock = providerClock();
    const states = [task("peer", "writer"), task("paused", "worker")];
    const f = fixture({ states, providerWaits: clock.providerWaits, paused: async (_project, owner) => owner === "worker",
      recoveryFor: id => id === "paused" ? quotaObservation(id) : { status: "current", phase: "executing", attemptId: "peer-attempt" } });
    assert.deepEqual([...await f.coordinator.queue(hosted)], ["peer"]);
    assert.deepEqual(f.events.recovered, []);
    assert.equal(clock.providerWaits.resetAt(hosted, states[0]), resetAt);
    assert.equal(clock.providerWaits.resetAt(hosted, states[1]), undefined);
    await clock.wake(resetAt);
    assert.deepEqual(f.events.recovered, ["peer"]);
  });

  await assertContractCase("FR-RUNTIME-008: reset respects later pauses, ownership, submitted work and outstanding decisions", async () => {
    for (const change of [{ paused: true }, { assignmentGeneration: 2 }, { owner: "writer" }, { lifecycle: "VERIFYING" },
      { waitKind: "USER_INPUT" }, { reconciliationRequired: true }]) {
      const clock = providerClock();
      let paused = false;
      const state = task("held", "worker");
      const f = fixture({ states: [state], providerWaits: clock.providerWaits, paused: async () => paused, recoveryFor: quotaObservation });
      await f.coordinator.queue(hosted);
      paused = !!change.paused;
      f.works.set(state.id, change.owner ? task(state.id, change.owner) : { ...state, ...change });
      await clock.wake(resetAt);
      assert.deepEqual(f.events.recovered, [], JSON.stringify(change));
      assert.deepEqual(f.events.blocked, []);
      assert.equal(clock.providerWaits.resetAt(hosted, state), undefined);
    }
  });

  await assertContractCase("FR-RUNTIME-008: a live quota stop frees its slot and prevents a queued peer using the same account", async () => {
    const clock = providerClock();
    const slots = new SubagentTurnSlots({ limit: 1 });
    const gate = Promise.withResolvers();
    const states = [task("active", "worker"), task("peer", "writer"), task("unaffected", "independent")];
    const f = fixture({ states, providerWaits: clock.providerWaits, slots });
    let first = true;
    f.run(async input => {
      if (first) {
        first = false;
        await gate.promise;
        throw new ExecutionFailureError(quotaObservation(input.workItem.id).failure);
      }
      return { status: "completed" };
    });
    try {
      await f.coordinator.queue(hosted);
      assert.deepEqual(slots.observe(hosted.id), { limit: 1, running: 1, queued: ["peer", "unaffected"] });
    } finally { gate.resolve(); await f.settle(); }
    assert.deepEqual(f.events.recovered, ["active", "unaffected"], "the waiting peer yields to independent work");
    assert.deepEqual(f.events.blocked, []);
    assert.deepEqual(f.events.settled, ["runtime-recovery:unaffected:4"]);
    assert.deepEqual(slots.observe(hosted.id), { limit: 1, running: 0, queued: [] });
    assert.deepEqual(states.map(state => clock.providerWaits.resetAt(hosted, state)), [undefined, resetAt, undefined]);
    await clock.wake(resetAt);
    assert.deepEqual(f.events.recovered.slice(2), ["peer"]);
    assert.equal(clock.providerWaits.decision(hosted, states[0]).usageLimit, "provider");
    assert.deepEqual(slots.observe(hosted.id), { limit: 1, running: 0, queued: [] });
    assert.equal(f.events.settled.length, 2);
  });

  await assertContractCase("FR-RUNTIME-008: only a matching failed attempt with an admitted reset can stop other provider work", async () => {
    for (const patch of [{ status: "stale" }, { attemptId: "other" }, { failure: quotaObservation("wrong").failure },
      { failure: { ...quotaObservation("held").failure, providerResetAt: undefined } },
      { failure: { ...quotaObservation("held").failure, providerResetAt: "2027-01-01T00:00:00.000Z" } },
      { failure: { ...quotaObservation("held").failure, budget: { attemptsUsed: 1, maximumAttempts: 1 } } }]) {
      const clock = providerClock();
      const f = fixture({ states: [task("held", "worker")], providerWaits: clock.providerWaits,
        recoveryFor: id => ({ ...quotaObservation(id), ...patch }) });
      await f.coordinator.queue(hosted);
      await f.settle();
      assert.deepEqual(clock.deadlines(), []);
      assert.deepEqual(f.events.recovered, []);
    }
  });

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
