/** NFR-PERF-001/FR-RUNTIME-008/UI-159: recovery must not hold UI readiness hostage. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectStartupRecovery, startupTaskDiagnostic } from "../../../../dist/composition/sidecar/project-startup-recovery.js";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { CollaborationService, ManagerAttentionService } from "../../../../dist/application/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeProjectRegistryFactory } from "../../../../../testkit/src/fake-project-registry.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Creates an externally resolvable gate for deterministic recovery ordering.
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

/** A cooperative event-loop turn, not a wall-clock sleep or a live runtime. */
function nextTurn() { return new Promise(done => setImmediate(done)); }

/** The selected project's owned-state recovery never waits behind unrelated background projects. */
export async function verifyRecoveryLanesContract() {
  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001: two stalled background projects cannot hold selected recovery, and identical ensures join its one job", async () => {
    const entered = deferred(), release = deferred(), starts = [];
    let backgroundStarts = 0;
    const owner = new ProjectStartupRecovery({
      yield: async () => {}, changed: () => {}, reason: error => error.message,
      async recover(project, checkpoint) {
        starts.push(project);
        if (project.startsWith("background")) { if (++backgroundStarts === 2) entered.resolve(); await release.promise; }
        await checkpoint(2);
      },
    });
    const requests = [];
    try {
      owner.start(["background-one", "background-two", "selected"]); await entered.promise;
      requests.push(owner.ensure("selected"), owner.ensure("selected"));
      await nextTurn();
      assert.deepEqual(starts, ["background-one", "background-two", "selected"], "selection has a reserved lane even when both background slots are occupied");
      await Promise.all(requests);
      assert.equal(owner.observe("selected").status, "ready");
      assert.equal(owner.observe("background-one").status, "recovering");
      assert.equal(owner.observe("background-two").status, "recovering");
      assert.equal(starts.filter(project => project === "selected").length, 1);
    } finally { release.resolve(); await Promise.allSettled(requests); await owner.close(); }
  });

  await assertContractCase("FR-RUNTIME-008/NFR-PERF-001: multiple selected projects share one FIFO foreground lane while the two background lanes refill independently", async () => {
    const ids = ["background-one", "background-two", "background-next", "selected-one", "selected-two", "selected-three"];
    const gates = new Map(ids.map(id => [id, deferred()])), entered = new Map(ids.map(id => [id, deferred()]));
    const starts = [], requests = [];
    let running = 0, maximum = 0;
    const owner = new ProjectStartupRecovery({
      yield: async () => {}, changed: () => {}, reason: error => error.message,
      async recover(project, checkpoint) {
        starts.push(project); running++; maximum = Math.max(maximum, running); entered.get(project).resolve();
        try { await gates.get(project).promise; await checkpoint(2); }
        finally { running--; }
      },
    });
    try {
      owner.start(["background-one", "background-two", "background-next"]);
      await Promise.all([entered.get("background-one").promise, entered.get("background-two").promise]);
      requests.push(owner.ensure("selected-one"), owner.ensure("selected-two"), owner.ensure("selected-two"), owner.ensure("selected-three"));
      await nextTurn();
      assert.deepEqual(starts, ["background-one", "background-two", "selected-one"]);
      assert.equal(maximum, 3, "only one extra foreground recovery is admitted");
      gates.get("selected-one").resolve(); await requests[0]; await entered.get("selected-two").promise;
      assert.equal(starts.includes("selected-three"), false);
      gates.get("background-one").resolve(); await entered.get("background-next").promise;
      assert.equal(starts.includes("selected-three"), false, "freeing a background lane cannot admit a second selected job");
      gates.get("background-next").resolve(); gates.get("selected-two").resolve();
      await Promise.all([requests[1], requests[2]]); await entered.get("selected-three").promise;
      gates.get("selected-three").resolve(); await requests[3];
      assert.deepEqual(starts.filter(project => project.startsWith("selected")), ["selected-one", "selected-two", "selected-three"]);
      assert.equal(maximum, 3);
    } finally { for (const gate of gates.values()) gate.resolve(); await Promise.allSettled(requests); await owner.close(); }
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: shutdown releases queued foreground waiters without starting queued work and drains the already-owned lanes", async () => {
    const entered = deferred(), release = deferred(), starts = [];
    let active = 0, closed = false;
    const owner = new ProjectStartupRecovery({
      yield: async () => {}, changed: () => {}, reason: error => error.message,
      async recover(project, checkpoint) { starts.push(project); if (++active === 3) entered.resolve(); await release.promise; await checkpoint(2); },
    });
    owner.start(["background-one", "background-two", "background-pending"]);
    const running = assert.rejects(owner.ensure("selected-running"), /PROJECT_RECOVERY_CANCELLED/);
    const queued = ["selected-pending-one", "selected-pending-two"].map(project => owner.ensure(project));
    let queuedReleased = false;
    const refused = Promise.all(queued.map(request => assert.rejects(request, /PROJECT_RECOVERY_CANCELLED/))).then(() => { queuedReleased = true; });
    try {
      await nextTurn();
      assert.deepEqual(starts, ["background-one", "background-two", "selected-running"]);
      await entered.promise;
      const closing = owner.close().then(() => { closed = true; });
      await nextTurn();
      assert.equal(queuedReleased, true); assert.equal(closed, false, "only already-started database recovery is drained");
      assert.equal(starts.includes("background-pending"), false);
      assert.equal(starts.some(project => project.startsWith("selected-pending")), false);
      release.resolve(); await Promise.all([closing, running, refused]);
      owner.start(["must-not-start"]);
      await assert.rejects(owner.ensure("selected-running"), /PROJECT_RECOVERY_CANCELLED/);
      assert.equal(starts.includes("must-not-start"), false);
    } finally { release.resolve(); await Promise.allSettled([running, refused]); await owner.close(); }
  });
}

/** Keep persisted input fixtures on the real transport and SQLite recovery path. */
async function inputRecoveryFixture(t, { decide, diagnostics }) {
  const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-input-ownership-"));
  const factory = new FakeProjectRegistryFactory(), projectId = "input-ownership";
  let runtime, sequence = 0;
  const store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
  const clock = { now: () => "2026-10-02T12:00:00.000Z" }, eventIds = { nextId: () => `ownership:${++sequence}` };
  const digest = value => createHash("sha256").update(value).digest("hex");
  const attention = new ManagerAttentionService({ events: store, clock, eventIds, digest });
  const collaboration = new CollaborationService({ events: store, clock, eventIds, digest, sourceRefsResolve: async () => new Set() });
  const authority = sourceId => ({ tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: sourceId, classification: ["internal"] });
  const humanAuthority = { tenantId: "local", projectId, actorId: "local-user", actorKind: "human",
    correlationId: "fixture", classification: ["internal"] };
  const start = async () => { runtime = await startSidecar({ dataRoot, diagnostics,
    workExecutorFactory: async () => ({ managerTurns: { prepare: async () => {}, decide } }) }); };
  const close = async () => { await runtime?.close(); runtime = undefined; };
  t.after(async () => { await close(); store.close(); await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  const request = async (path, method = "GET", body, status = 200) => {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
      headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
    return response.json();
  };
  await start();
  const registry = (await request("/projects")).registry;
  await request("/projects", "POST", { project: factory.project({ id: projectId, team: factory.teamOfSize(1) }),
    expectedVersion: registry.version, idempotencyKey: "ownership-project" }, 201);
  const cockpit = async () => (await request(`/client/cockpit?projectId=${projectId}`)).projection;
  const post = async (content, key) => {
    const projection = await cockpit();
    const result = await request(`/phase3/channels/${projection.selectedChannelId}/messages`, "POST", { projectId,
      expectedVersion: projection.selectedChannelVersion, content, idempotencyKey: key }, 202);
    return result.channel.messages.at(-1);
  };
  const channelId = (await cockpit()).selectedChannelId;
  const commitOffline = async (content, key) => {
    const channel = await collaboration.readChannel(channelId, humanAuthority);
    const result = await collaboration.postChannel({ channelId, expectedVersion: channel.version, content, idempotencyKey: key }, humanAuthority);
    return result.messages.at(-1);
  };
  return { projectId, start, close, request, post, commitOffline, attention, authority, cockpit };
}

// Verifies isolated recovery, early HTTP readiness, and explicit activation.
export async function verifyContract() {
  await verifyRecoveryLanesContract();
  await assertContractCase("FR-RUNTIME-008: startup diagnostics distinguish saved decisions and queued work from executing attempts", () => {
    const state = { kind: "implementation", waitKind: "NONE", attention: "NORMAL", reconciliationRequired: false,
      assignments: [{ active: true, owner: { kind: "agent", agentAttemptId: "current" } }] };
    const started = { status: "pending", executionStarted: true, executionAttemptId: "current", acceptedAt: "2026-01-01T00:00:00Z" };
    const classify = (patch, activation, update) => startupTaskDiagnostic({ ...state, ...patch }, activation, update)?.counter;
    for (const kind of ["epic", "feature"]) assert.equal(classify({ kind }, started), undefined);
    assert.equal(classify({}, { ...started, executionStarted: false }), "pendingWork");
    assert.equal(classify({}, { ...started, status: "retry" }), "pendingWork");
    assert.equal(classify({ waitKind: "CAPACITY" }, undefined), "pendingWork");
    assert.equal(classify({ attention: "BLOCKED" }, started), "waitingForDecision");
    assert.equal(classify({ waitKind: "APPROVAL" }, started), "waitingForDecision");
    for (const kind of ["question", "blocked"]) {
      const recent = { kind, committedAt: "2026-01-02T00:00:00Z" };
      assert.equal(classify({}, started, recent), "waitingForDecision");
      assert.equal(classify({}, { ...started, status: "completed" }, recent), "waitingForDecision");
      assert.equal(classify({}, started, { kind, committedAt: "2025-12-31T00:00:00Z" }), "interruptedWork");
    }
    for (const activation of [undefined, { status: "pending" }, { ...started, executionAttemptId: "previous" },
      { ...started, status: "completed" }, { ...started, status: "failed" }]) {
      assert.equal(classify({}, activation), "awaitingReconciliation");
    }
    assert.equal(classify({ reconciliationRequired: true }, started), "awaitingReconciliation");
    assert.equal(classify({}, started, { kind: "submission", committedAt: "2026-01-02T00:00:00Z" }), "awaitingReconciliation");
    assert.equal(classify({}, started), "interruptedWork");
  });
  await assertContractCase("ADR-341/FR-RUNTIME-008: failed input stays recoverable when its failure owner cannot be saved", { timeout: 30_000 }, async t => {
    const failed = deferred(), turns = [];
    const fixture = await inputRecoveryFixture(t, {
      async decide(turn, observation) {
        turns.push(turn);
        if (turns.length === 1) throw new ExecutionFailureError({ version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
          stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
        await observation?.onInputDelivered?.();
        return { kind: "conversation", reply: "Recovered the exact saved input." };
      }, diagnostics: { async record(event) { if (event.code === "MANAGER_TURN_FAILED") failed.resolve(); } },
    });
    const append = SqliteEventStore.prototype.append;
    let rejectFailure = true;
    SqliteEventStore.prototype.append = async function (request) {
      if (rejectFailure && request.event.payload.snapshot?.sourceKind === "managerTurnFailure") {
        rejectFailure = false;
        throw new Error("FAILURE_OWNER_STORAGE_UNAVAILABLE");
      }
      return append.call(this, request);
    };
    t.after(() => { SqliteEventStore.prototype.append = append; });
    await fixture.request(`/projects/${fixture.projectId}/activate`, "POST");
    const source = await fixture.post("Keep this instruction recoverable.", "ownership-first");
    await failed.promise;
    const state = await fixture.attention.read({ tenantId: "local", projectId: fixture.projectId, sourceId: source.messageId });
    assert.equal(rejectFailure, false, "the failure-owner write was the injected fault");
    assert.equal(state.status, "pending", "a failed replacement write must not retire the original input");
    assert.equal(state.agentInput.state, "dispatching", "unknown delivery remains fenced from queued cancellation");
    assert.deepEqual(await fixture.attention.pendingManagerTurnFailures({ tenantId: "local", projectId: fixture.projectId }), []);
    await fixture.close();
    await fixture.start();
    await fixture.request(`/projects/${fixture.projectId}/activate`, "POST");
    await fixture.request(`/projects/${fixture.projectId}/manager/retry`, "POST");
    assert.equal(turns.length, 2);
    assert.equal(turns[1].sourceMessageId, source.messageId, "restart reattaches the same source rather than inventing work");
  });

  await assertContractCase("ADR-341/FR-RUNTIME-008: restart keeps the failure as the sole owner of an unretired input", { timeout: 30_000 }, async t => {
    const activation = deferred(), turns = [];
    const fixture = await inputRecoveryFixture(t, {
      async decide(turn) { turns.push(turn); return { kind: "conversation", reply: "Must not replay the failed source." }; },
      diagnostics: { async record(event) { if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activation.resolve(event); } },
    });
    await fixture.close();
    const source = await fixture.commitOffline("The native effect could already have happened.", "ownership-crash");
    await fixture.attention.recordPending({ sourceId: source.messageId, sourceKind: "humanMessage",
      agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, fixture.authority(source.messageId));
    await fixture.attention.updateAgentInput({ sourceId: source.messageId, expectedVersion: 1, state: "dispatching",
      delivery: "prompt", idempotencyKey: "ownership-dispatch" }, fixture.authority(source.messageId));
    const failureId = "manager-turn-failure:crash";
    await fixture.attention.recordPending({ sourceId: failureId, sourceKind: "managerTurnFailure", managerTurnFailure: {
      attentionSourceId: failureId, sourceMessageId: source.messageId, reasonCode: "ACP_TURN_RECEIPT_UNKNOWN",
      failedAt: "2026-10-02T12:00:01.000Z", executionFailure: { version: 1, cause: "ACP_TURN_RECEIPT_UNKNOWN",
        stage: "execution", effect: "uncertain", recovery: "reconcile", identity: {} },
    } }, fixture.authority(failureId));
    // The service died after saving the failure but before retiring its source.
    await fixture.start();
    await fixture.request(`/projects/${fixture.projectId}/activate`, "POST");
    const released = await activation.promise;
    assert.ok(released.durationMs >= 0 && Object.keys(released.counters).length <= 12);
    for (const name of ["recoveryWaitMs", "bindingsMs", "runtimeDiscoveryMs", "managerPreparationMs", "taskRecoveryMs",
      "commandRecoveryMs", "settlementMs", "pendingDecisionsMs", "releaseMs"]) assert.ok(released.counters[name] >= 0, name);
    assert.equal(released.counters.pendingAttention, 0,
      "activation must not release the original prompt alongside its failure owner");
    const retry = await fixture.request(`/projects/${fixture.projectId}/manager/retry`, "POST");
    assert.equal(retry.retried, 0, "explicit retry still respects this exact uncertain-effect receipt");
    assert.deepEqual(turns, []);
    assert.deepEqual((await fixture.attention.pending({ tenantId: "local", projectId: fixture.projectId }))
      .map(({ sourceId }) => sourceId), [source.messageId, failureId], "both durable records remain available for reconciliation");
  });

  await assertContractCase("ADR-341/PM-121: a bounded correction retains its causative human input beyond recent history", { timeout: 30_000 }, async t => {
    const first = deferred(), release = deferred(), correction = deferred();
    let turns = 0;
    t.after(() => release.resolve());
    const fixture = await inputRecoveryFixture(t, {
      async decide(turn, observation) {
        if (++turns === 1) {
          first.resolve(turn); await release.promise;
          throw new Error("MANAGER_TURN_DECISION_INVALID");
        }
        correction.resolve(turn);
        await observation?.onInputDelivered?.();
        return { kind: "conversation", reply: "Corrected the original decision." };
      },
    });
    await fixture.request(`/projects/${fixture.projectId}/activate`, "POST");
    const source = await fixture.post("The original instruction must remain in its correction.", "ownership-history");
    await first.promise;
    for (let index = 0; index < 5; index++) {
      const recent = await fixture.commitOffline(`Later delivered context ${index}.`, `ownership-later:${index}`);
      await fixture.attention.recordPending({ sourceId: recent.messageId, sourceKind: "humanMessage",
        agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, fixture.authority(recent.messageId));
      await fixture.attention.updateAgentInput({ sourceId: recent.messageId, expectedVersion: 1, state: "delivered",
        delivery: "prompt", idempotencyKey: `ownership-later:${index}` }, fixture.authority(recent.messageId));
      await fixture.attention.consume(recent.messageId, fixture.authority(recent.messageId));
    }
    release.resolve();
    const recovered = await correction.promise;
    assert.equal(recovered.trigger, "managerTurnFailure");
    assert.notEqual(recovered.sourceMessageId, source.messageId, "the failure has its own durable correction identity");
    assert.equal(recovered.conversation.length, 5, "the original source is added to the four-message history allowance");
    assert.ok(recovered.conversation.some(message => message.messageId === source.messageId && message.content === source.body),
      "a failure attention ID must not replace the instruction that caused it");
    await fixture.request(`/projects/${fixture.projectId}/manager/retry`, "POST");
    assert.equal(turns, 2, "successful correction does not start another retry");
  });

  await assertContractCase("ADR-341/PM-121: queued and cancelled chat stay out of other prompts; restart preserves exact native steering", { timeout: 30_000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-input-recovery-"));
    const factory = new FakeProjectRegistryFactory(), turns = [], steered = [];
    const firstStarted = deferred(), releaseFirst = deferred(), nextStarted = deferred(), releaseNext = deferred();
    let runtime, store, nativeActive = false;
    t.after(async () => { releaseFirst.resolve(); releaseNext.resolve(); await runtime?.close(); store?.close();
      await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const options = { dataRoot, workExecutorFactory: async () => ({
      managerTurns: { prepare: async () => {}, async decide(turn, observation) {
        turns.push(turn);
        await observation?.onInputDelivered?.();
        if (turns.length === 1) { firstStarted.resolve(turn); await releaseFirst.promise; }
        else if (turns.length === 2) { nextStarted.resolve(turn); await releaseNext.promise; }
        return { kind: "conversation", reply: `Heard ${turn.sourceMessageId}.` };
      } },
      agentAttemptControls: {
        observeActiveAttempts: () => nativeActive ? [{ agentId: "agent-1", agentAttemptId: "native-exact", version: 1, state: "running", phase: "working" }] : [],
        interrupt: async () => assert.fail("steering must not interrupt the current native turn"),
        steer: async input => { steered.push(input); return true; },
      },
    }) };
    const request = async (path, method = "GET", body, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, status, `${method} ${path}: ${await response.clone().text()}`);
      return response.json();
    };
    const until = async (read, label) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const value = await read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const cockpit = async () => (await request("/client/cockpit?projectId=input-recovery")).projection;
    const post = async (content, key) => {
      const projection = await cockpit();
      const result = await request(`/phase3/channels/${projection.selectedChannelId}/messages`, "POST", {
        projectId: "input-recovery", expectedVersion: projection.selectedChannelVersion, content, idempotencyKey: key }, 202);
      return result.channel.messages.at(-1);
    };
    const cancel = async messageId => until(async () => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}/projects/input-recovery/agent-inputs/${encodeURIComponent(messageId)}/commands`, {
        method: "POST", headers: { "x-orchestra-session": runtime.sessionToken, "content-type": "application/json" },
        body: JSON.stringify({ action: "cancel", expectedVersion: 1, idempotencyKey: `cancel:${messageId}` }) });
      if (response.status === 409) return false; // The post-commit delivery hook may still own its admission.
      assert.equal(response.status, 202, await response.clone().text());
      return response.json();
    }, "queued-input cancellation");
    runtime = await startSidecar(options);
    const registry = (await request("/projects")).registry;
    await request("/projects", "POST", { project: factory.project({ id: "input-recovery", team: factory.teamOfSize(1) }),
      expectedVersion: registry.version, idempotencyKey: "input-project" }, 201);
    await request("/projects/input-recovery/activate", "POST");
    const first = await post("The original accepted instruction", "input-first");
    await firstStarted.promise;
    const cancelled = await post("Cancelled instructions must never run", "input-cancelled");
    await cancel(cancelled.messageId);
    const next = await post("The next accepted instruction", "input-next");
    const future = await post("A future queued instruction", "input-future");
    await until(async () => (await cockpit()).committed.find(entry => entry.messageId === future.messageId)?.agentInput?.state === "queued", "queued future input");
    releaseFirst.resolve();
    const heard = await nextStarted.promise;
    assert.equal(heard.sourceMessageId, next.messageId);
    assert.ok(heard.conversation.some(message => message.messageId === first.messageId), "delivered ordinary input remains conversational context");
    assert.equal(heard.conversation.some(message => [cancelled.messageId, future.messageId].includes(message.messageId)), false,
      "cancelled and future queued instructions are excluded from this native prompt");
    await cancel(future.messageId);
    releaseNext.resolve();
    await until(async () => (await cockpit()).committed.some(entry => entry.body === `Heard ${next.messageId}.`), "second turn completion");
    assert.equal(turns.length, 2, "cancelling queued inputs never starts their turns");
    const projection = await cockpit();
    await runtime.close(); runtime = undefined;

    // Simulate a commit followed by process loss before the post-commit delivery hook.
    store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    const collaboration = new CollaborationService({ events: store, clock: { now: () => "2026-10-02T12:00:00.000Z" },
      eventIds: { nextId: () => "offline-steer-event" }, digest: value => createHash("sha256").update(value).digest("hex"),
      sourceRefsResolve: async () => new Set() });
    const agentInput = { mode: "steer", agentId: "agent-1", agentAttemptId: "native-exact", expectedVersion: 1 };
    const saved = await collaboration.postChannel({ channelId: projection.selectedChannelId, expectedVersion: projection.selectedChannelVersion,
      content: "Continue the exact native turn", agentInput, idempotencyKey: "offline-steer" },
    { tenantId: "local", projectId: "input-recovery", actorId: "local-user", actorKind: "human",
      correlationId: "offline-steer", classification: ["internal"] });
    const sourceId = saved.messages.at(-1).messageId;
    store.close(); store = undefined;
    nativeActive = true;
    runtime = await startSidecar(options);
    const recovered = await until(async () => (await cockpit()).committed.find(entry => entry.messageId === sourceId)?.agentInput, "reconstructed queued delivery");
    assert.equal(recovered.state, "queued");
    assert.equal(recovered.agentAttemptId, "native-exact");
    assert.deepEqual(steered, [], "opening the restarted project does not invoke a model");
    await request("/projects/input-recovery/activate", "POST");
    await until(() => steered.length === 1, "native steering released by activation");
    assert.deepEqual(steered[0], { projectId: "input-recovery", agentId: "agent-1", agentAttemptId: "native-exact",
      inputId: sourceId, content: "Continue the exact native turn" });
    const delivered = await until(async () => { const value = (await cockpit()).committed.find(entry => entry.messageId === sourceId)?.agentInput;
      return value?.state === "delivered" ? value : undefined; }, "native delivery acknowledgement");
    assert.equal(delivered.delivery, "steered");
    assert.equal(turns.length, 2, "recovered native input is never replayed as an ordinary prompt");
  });

  await assertContractCase("FR-RUNTIME-008: recovery isolates failures, joins one attempt and drains safely on shutdown", async () => {
    const entered = deferred(), release = deferred(), changes = [];
    let attempts = 0;
    const recovery = new ProjectStartupRecovery({
      yield: async () => {}, changed: id => changes.push(id), reason: error => error.message,
      // Injects one slow project and one first-attempt storage failure.
      async recover(id, checkpoint) {
        if (id === "slow") { entered.resolve(); await release.promise; await checkpoint(2); }
        if (id === "broken" && ++attempts === 1) throw new Error("RECOVERY_STORAGE_UNAVAILABLE");
      },
    });
    recovery.start(["slow", "broken", "healthy"]);
    await entered.promise;
    await recovery.ensure("healthy");
    assert.equal(recovery.observe("healthy").status, "ready", "slow and failed projects cannot block another project");
    assert.deepEqual(recovery.observe("broken"), { status: "failed", completedSteps: 0, totalSteps: 4, reasonCode: "RECOVERY_STORAGE_UNAVAILABLE" });
    await Promise.all([recovery.ensure("broken"), recovery.ensure("broken")]);
    assert.equal(attempts, 2, "explicit concurrent retries share one recovery");
    const waiting = assert.rejects(recovery.ensure("slow"), /PROJECT_RECOVERY_CANCELLED/);
    const closed = recovery.close();
    release.resolve();
    await Promise.all([closed, waiting]);
    await assert.rejects(recovery.ensure("healthy"), /PROJECT_RECOVERY_CANCELLED/);
    assert.ok(changes.includes("broken"));
  });

  await assertContractCase("NFR-PERF-001/UI-159/PM-124: HTTP and saved projects open before recovery; receipts never load Git or outputs", { timeout: 30_000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-fast-start-"));
    const factory = new FakeProjectRegistryFactory();
    const blocked = deferred(), release = deferred(), healthy = deferred();
    const prepared = [], outputReads = [];
    let runtime, store, recovering = false;
    t.after(async () => { release.resolve(); await runtime?.close(); store?.close(); await rm(dataRoot, { recursive: true, force: true }); });
    const options = { dataRoot, workExecutorFactory: async () => ({
      outputFiles: async projectId => { outputReads.push(projectId); return []; },
      managerTurns: {
        // Records preparation caused only by explicit project activation.
        async prepare(projectId) { prepared.push(projectId); },
        // Fails if startup recovery invokes a model.
        async decide() { assert.fail("Startup must not run a model turn"); },
      },
    }), diagnostics: {
      // Coordinates the test at exact reconciliation diagnostic boundaries.
      async record(event) {
      if (!recovering) return;
      if (event.code === "PROJECT_STARTUP_RECONCILIATION_STARTED" && event.projectId === "slow") { blocked.resolve(); await release.promise; }
      if (event.code === "PROJECT_STARTUP_RECONCILIATION_COMPLETED" && event.projectId === "healthy") healthy.resolve();
      },
    } };
    const request = async (route, method = "GET", body, expectedStatus = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${route}`, { method,
        headers: { "X-Orchestra-Session": runtime.sessionToken, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      assert.equal(response.status, expectedStatus, await response.clone().text());
      return response.json();
    };
    runtime = await startSidecar(options);
    let registry = (await request("/projects")).registry;
    for (const id of ["slow", "healthy"]) {
      registry = (await request("/projects", "POST", { project: factory.project({ id, team: factory.teamOfSize(1) }),
        expectedVersion: registry.version, idempotencyKey: `create:${id}` }, 201)).registry;
    }
    await runtime.close(); runtime = undefined;
    store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    let sequence = 0;
    const attention = new ManagerAttentionService({ events: store, clock: { now: () => "2026-09-18T00:00:00.000Z" },
      eventIds: { nextId: () => `startup-receipt:${++sequence}` }, digest: value => createHash("sha256").update(value).digest("hex") });
    for (const projectId of ["slow", "healthy"]) for (let index = 0; index < 3; index++) {
      await attention.recordCommandReceipt({ sourceId: "decision:saved", clientRef: `close:${index}`, action: "close",
        workItemId: `task:saved:${index}`, expectedVersion: 1, status: "committed", currentVersion: 2, reason: "Saved command receipt." },
      { tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" }, correlationId: "startup:fixture", classification: ["internal"] });
    }
    store.close(); store = undefined;
    recovering = true;
    runtime = await startSidecar(options);
    await blocked.promise;
    const rendezvous = JSON.parse(await readFile(runtime.rendezvousPath, "utf8"));
    assert.equal(rendezvous.port, runtime.port, "connection is published before slow recovery completes");
    await request("/handshake");
    assert.equal((await fetch(`http://127.0.0.1:${runtime.port}/projects/slow/snapshot`)).status, 401);
    await healthy.promise;
    assert.deepEqual(outputReads, [], "recovery checks task state without scanning output files");
    const saved = await request("/projects/slow/snapshot");
    assert.equal(saved.projection.loadedProjectId, "slow");
    assert.equal(saved.projection.startupRecovery.status, "recovering");
    assert.equal((await request("/projects/healthy/snapshot")).projection.startupRecovery.status, "ready");
    assert.deepEqual(prepared, [], "viewing saved projects does not prepare agents");
    await request("/projects/healthy/activate", "POST");
    assert.deepEqual(prepared, ["healthy"], "only the explicitly activated project prepares its runtime");
    release.resolve();
    await Promise.all([request("/projects/slow/activate", "POST"), request("/projects/slow/activate", "POST")]);
    assert.equal(prepared.filter(id => id === "slow").length, 1);
    assert.equal((await request("/projects/slow/snapshot")).projection.startupRecovery.status, "ready");
    await runtime.close(); runtime = undefined;
    runtime = await startSidecar(options);
    await request("/projects/slow/activate", "POST");
    assert.equal((await request("/projects/slow/snapshot")).projection.startupRecovery.status, "ready");
  });
}
