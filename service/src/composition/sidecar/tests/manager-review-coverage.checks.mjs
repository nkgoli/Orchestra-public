/** ADR-447: exact review coverage survives late delivery, bounded overviews and interrupted acknowledgement. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { ManagerAttentionService } from "../../../../dist/application/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeOperationalDiagnostics } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Each fixture owns only temporary state, exact event signals and fake executors. */
async function fixture(t, decide, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-review-coverage-")), signals = new Map(), turns = [], executed = [];
  let runtime, context, releasing = false;
  const signal = name => {
    if (!signals.has(name)) { signals.set(name, Promise.withResolvers()); if (releasing) signals.get(name).resolve(); }
    return signals.get(name);
  };
  const originalPending = ManagerAttentionService.prototype.recordPending;
  const originalConsume = ManagerAttentionService.prototype.consume;
  let failAcknowledgement = false, failedSource;
  ManagerAttentionService.prototype.recordPending = async function (input, authority) {
    if (authority.projectId === "review-coverage" && failAcknowledgement && input.managerTurnFailure?.sourceMessageId === failedSource) {
      throw new Error("FIXTURE_ACKNOWLEDGEMENT_UNAVAILABLE");
    }
    const result = await originalPending.call(this, input, authority);
    if (authority.projectId === "review-coverage" && input.consultantUpdate?.kind === "submission") signal(`notice:${input.consultantUpdate.workItemId}`).resolve();
    return result;
  };
  ManagerAttentionService.prototype.consume = async function (sourceId, authority) {
    if (authority.projectId === "review-coverage" && failAcknowledgement && sourceId === failedSource) throw new Error("FIXTURE_ACKNOWLEDGEMENT_UNAVAILABLE");
    return originalConsume.call(this, sourceId, authority);
  };
  const diagnostics = new FakeOperationalDiagnostics(), record = diagnostics.record.bind(diagnostics);
  diagnostics.record = async event => {
    const result = await record(event);
    if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") signal("activation").resolve();
    if (event.code === "MANAGER_TURN_FAILED") signal("acknowledgement-interrupted").resolve();
    if (event.code === "MANAGER_CONVERSATION_COMMITTED") signal(`reply:${event.operationId}`).resolve();
    if (event.code === "MANAGER_COMMITTED_RESPONSE_RECOVERED") signal("reply-recovered").resolve();
    if (event.code === "MANAGER_REVIEW_FAILURE_ATTENTION_HELD") {
      signal("review-failure-held").resolve();
      signal(`review-held:${diagnostics.records.filter(entry => entry.code === event.code).length}`).resolve();
    }
    if (event.code === "MANAGER_TURN_CONTINUATION_SCHEDULED") signal(`scheduled:${event.counters.continuationAttempt}`).resolve();
    return result;
  };
  t.after(async () => {
    releasing = true; failAcknowledgement = false;
    for (const value of signals.values()) value.resolve();
    ManagerAttentionService.prototype.recordPending = originalPending;
    ManagerAttentionService.prototype.consume = originalConsume;
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  });
  if (options.overviewLimit !== undefined) await writeFile(join(root, "limits.json"), JSON.stringify({ agentOverviewReviewResults: options.overviewLimit }));
  const configuration = { dataRoot: root, diagnostics,
    ...(options.continuationWait === undefined ? {} : { managerTurnContinuationTiming: {
      now: () => "2026-10-27T12:00:00.000Z", waitUntil: options.continuationWait,
    } }), workExecutorFactory: async input => {
    context = input;
    return {
      managerTurns: { prepare: async () => {}, decide: async turn => {
        const number = turns.push(turn);
        signal(`turn:${number}`).resolve();
        return decide(turn, number, signal);
      } },
      assign: async command => ({ agentId: command.targetAgentId, lineageId: `lineage:${command.targetAgentId}`,
        attemptId: `attempt:${command.workItemId}`, executorId: "fixture", fence: 1 }),
      execute: async command => {
        executed.push(command.workItemId);
        await signal(`finish:${command.workItemId}`).promise;
        const task = command.taskContext, assignment = command.assignment;
        const bridge = await input.agentBridge.provision({ task, agentId: assignment.agentId, attemptId: assignment.attemptId,
          executorId: assignment.executorId, resolved: { objective: task.outcomeRef, requirements: task.requirementRefs,
            acceptanceCriteria: task.acceptanceCriteriaRefs, decisionsAndSources: task.decisionAndSourceRefs } });
        const result = await fetch(new URL("/agent/v1/updates", input.agentBridgeEndpoint()), { method: "POST",
          headers: { authorization: `Bearer ${bridge.bearerToken}`, "content-type": "application/json" }, body: JSON.stringify({
            kind: "submission", summary: "The saved result is ready.", idempotencyKey: `submit:${task.workItemId}`,
            artifactRefs: [], checkRefs: ["check:build"], evidenceRefs: ["evidence:build"],
            selfCheckReport: { criteria: [{ criterionIndex: 0, passed: true, checkRef: "check:build", evidenceRefs: ["evidence:build"] }],
              evidence: [{ requirementIndex: 0, refs: ["evidence:build"] }] },
          }) });
        assert.equal(result.status, 202, await result.clone().text());
        await input.agentBridge.revoke(assignment.attemptId);
        return { ...assignment, effectiveIsolation: "fake_by_design", subjectHash: `sha256:${"1".repeat(64)}`,
          actionHash: `sha256:${"2".repeat(64)}`, environmentFingerprint: `sha256:${"3".repeat(64)}`,
          contentHash: `sha256:${"4".repeat(64)}`, artifactRefs: [], logArtifactRefs: [] };
      },
    };
  } };
  const request = async (path, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
      headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  };
  const start = async () => { runtime = await startSidecar(configuration); };
  await start();
  const agent = id => ({ id, name: id, role: id === "lead" ? "Project Manager" : "Engineer", color: "#888888", runtimeKind: "codex-cli" });
  await request("/projects", { expectedVersion: 1, idempotencyKey: "create-review-coverage", project: { id: "review-coverage",
    name: "Review coverage", organization: "Local", environment: "Development", dataClassification: "local", definitionSchemaVersion: 1,
    team: { manager: agent("lead"), consultants: [agent("worker")] } } });
  await request("/projects/review-coverage/activate", undefined, "POST");
  await signal("activation").promise;
  const project = await context.loadProject("review-coverage");
  const manager = context.managerContextBridge.provision({ projectId: project.id, projectRevision: project.revision, agentId: "lead", workspaceRoot: root, runtimeKind: "codex-cli" });
  await context.managerContextBridge.activate(manager.subjectId, { sourceMessageId: "message:review-coverage", attemptId: "manager:review-coverage",
    contextReceiptId: "receipt:review-coverage", contextReceiptHash: "a".repeat(64), inputAttachments: [] });
  return { root, turns, executed, signal, diagnostics, request,
    interruptAcknowledgement(sourceId) { failedSource = sourceId; failAcknowledgement = true; },
    restoreAcknowledgement() { failAcknowledgement = false; },
    async delegate(requestId, refs, dependencies = {}) {
      const response = await fetch(new URL("/agent/v1/manager/delegate_work", context.agentBridgeEndpoint()), { method: "POST",
        headers: { authorization: `Bearer ${manager.bearerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId, arguments: { title: requestId, objective: "Build independent saved results", assignments: refs.map(ref => ({
          ref, profileId: "worker", title: ref, instructions: `Build ${ref}.`, kind: "implementation", artifactPolicy: "workspaceChanges",
          acceptanceCriteria: ["Works"], evidenceRequirements: ["Build passes"], completion: "managerReview",
          ...(dependencies[ref] === undefined ? {} : { dependsOn: dependencies[ref] }),
        })) } }) });
      assert.ok(response.ok, await response.clone().text());
      const receipt = await response.json(); assert.equal(receipt.status, "committed", JSON.stringify(receipt)); return receipt.taskIds;
    },
    async finish(id) { signal(`finish:${id}`).resolve(); await signal(`notice:${id}`).promise; },
    async restart() { await runtime?.close(); runtime = undefined; await start(); await request("/projects/review-coverage/activate", undefined, "POST"); },
    async pendingAfterClose() {
      await runtime.close(); runtime = undefined;
      const events = new SqliteEventStore({ dbPath: join(root, "orchestra.db") });
      try {
        const attention = new ManagerAttentionService({ events, clock: { now: () => "2026-10-27T12:00:00.000Z" },
          eventIds: { nextId: () => "unused" }, digest: () => "unused" });
        return await attention.pending({ tenantId: "local", projectId: "review-coverage" });
      } finally { events.close(); }
    },
  };
}

/** Verify omitted sibling delivery and old committed reply recovery against real temporary service composition. */
export async function verifyContract() {
  await assertContractCase("ADR-447/PM-124/FR-RUNTIME-008: an overview with no visible batch results never consumes an unseen sibling", { timeout: 30000 }, async t => {
    const state = await fixture(t, async (_turn, number, signal) => {
      if (number <= 2) await signal(`release:${number}`).promise;
      return { kind: "conversation", reply: `Reviewed turn ${number}.` };
    }, { overviewLimit: 1 });
    // A result holding up its dependent sorts first regardless of generated Task IDs.
    const [older] = await state.delegate("older-request", ["older", "old-dependent"], { "old-dependent": ["older"] });
    await state.finish(older); await state.signal("turn:1").promise;
    const [first, sibling] = await state.delegate("new-request", ["first", "sibling"]);
    await state.finish(first); await state.finish(sibling);
    state.signal("release:1").resolve(); await state.signal("turn:2").promise;
    assert.deepEqual(JSON.parse(state.turns[1].preparedMcpOverview).awaitingReview.map(item => item.id), [older]);
    state.signal("release:2").resolve(); await state.signal("turn:3").promise;
    assert.equal(state.turns[2].trigger, "consultantUpdate", "the unseen sibling retains its own queued review");
    assert.notEqual(state.turns[1].sourceMessageId, state.turns[2].sourceMessageId);
    await state.signal(`reply:manager-turn:${state.turns[2].sourceMessageId}`).promise;
    assert.equal(state.turns.length, 3, "no result is silently acknowledged through another result's hidden overview");
  });

  await assertContractCase("ADR-447/PM-124/FR-RUNTIME-008: restart recovers an old committed reply without swallowing or stranding a later result", { timeout: 30000 }, async t => {
    let state;
    state = await fixture(t, async (turn, number) => {
      if (number === 1) state.interruptAcknowledgement(turn.sourceMessageId);
      return { kind: "conversation", reply: `Reviewed saved result ${number}.` };
    });
    const [first, , later] = await state.delegate("restart-request", ["first", "dependent", "later"], { dependent: ["first"] });
    await state.finish(first);
    await state.signal("acknowledgement-interrupted").promise;
    state.restoreAcknowledgement();
    const controlPath = "/projects/review-coverage/agents/lead/execution-control";
    const before = await state.request(controlPath);
    await state.request(controlPath, { action: "pause", expectedVersion: before.version, idempotencyKey: "pause-before-fixture-restart" });
    await state.finish(later);
    assert.equal(state.turns.length, 1, "the later result waits in the held queue");
    await state.restart();
    const paused = await state.request(controlPath);
    await state.request(controlPath, { action: "resume", expectedVersion: paused.version, idempotencyKey: "resume-after-fixture-restart" });
    await state.signal("reply-recovered").promise;
    await state.signal("turn:2").promise;
    assert.equal(state.turns[1].trigger, "consultantUpdate");
    assert.notEqual(state.turns[1].sourceMessageId, state.turns[0].sourceMessageId, "only the later unobserved submission invokes the model");
    assert.deepEqual(new Set(JSON.parse(state.turns[1].preparedMcpOverview).awaitingReview.map(item => item.id)), new Set([first, later]));
    await state.signal(`reply:manager-turn:${state.turns[1].sourceMessageId}`).promise;
    assert.equal(state.turns.length, 2, "the already-committed reply is never replayed, and the new result is not stranded");
    assert.deepEqual([...state.executed].sort(), [first, later].sort(), "finished workers execute once and the unaccepted result's dependent never starts across restart");
  });

  await assertContractCase("ADR-447/PM-124/FR-RUNTIME-008: a live late result is never redirected to an older reply that did not cover it", { timeout: 30000 }, async t => {
    let state;
    state = await fixture(t, async (turn, number) => {
      if (number === 1) state.interruptAcknowledgement(turn.sourceMessageId);
      return { kind: "conversation", reply: `Reviewed live result ${number}.` };
    });
    const [first, , later] = await state.delegate("live-late-request", ["first", "dependent", "later"], { dependent: ["first"] });
    await state.finish(first);
    await state.signal("acknowledgement-interrupted").promise;
    state.restoreAcknowledgement();
    // The older reply is committed while its acknowledgement remains pending. The later result enters the live queue
    // directly, without a restart that would put recovery of the older source first.
    await state.finish(later);
    await state.signal("turn:2").promise;
    assert.equal(state.turns[1].trigger, "consultantUpdate");
    assert.notEqual(state.turns[1].sourceMessageId, state.turns[0].sourceMessageId);
    await state.signal(`reply:manager-turn:${state.turns[1].sourceMessageId}`).promise;
    assert.equal(state.turns.length, 2, "the new result's own review executes without replaying the old one");
    assert.deepEqual([...state.executed].sort(), [first, later].sort(), "the late review neither replays workers nor starts the still-waiting dependent");
  });

  for (const recovery of ["continuation", "explicitRetry"]) {
    await assertContractCase(`ADR-373/447/PM-124/FR-RUNTIME-008: a queued sibling cannot implicitly retry a failed manual review before ${recovery}`, { timeout: 30000 }, async t => {
      const continuation = Promise.withResolvers();
      t.after(() => continuation.resolve(false));
      const state = await fixture(t, async (_turn, number, signal) => {
        if (number === 1) await signal("release-check-in").promise;
        if (number === 2) throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
          stage: "execution", effect: "uncertain", recovery: "none", identity: {} });
        return { kind: "conversation", reply: number === 1 ? "The next result still works." : "The saved results are reviewed." };
      }, { continuationWait: () => recovery === "continuation" ? continuation.promise : Promise.resolve(false) });
      const [first, sibling] = await state.delegate(`failed-${recovery}`, ["first", "sibling"]);
      await state.finish(first); await state.signal("turn:1").promise;
      await state.finish(sibling);
      state.signal("release-check-in").resolve(); await state.signal("turn:2").promise;
      const boundary = await Promise.race([
        state.signal("review-failure-held").promise.then(() => "held"),
        state.signal("turn:3").promise.then(() => "implicitRetry"),
      ]);
      assert.equal(boundary, "held", "the covered sibling cannot spend another model turn or reset recovery's retry budget");
      assert.deepEqual(new Set(JSON.parse(state.turns[1].preparedMcpOverview).awaitingReview.map(item => item.id)), new Set([first, sibling]));
      if (recovery === "continuation") continuation.resolve(true);
      else await state.request("/projects/review-coverage/manager/retry", undefined, "POST");
      await state.signal("turn:3").promise;
      assert.equal(state.turns[2].trigger, recovery === "continuation" ? "managerTurnFailure" : "reconciliation");
      await state.signal(`reply:manager-turn:${state.turns[2].sourceMessageId}`).promise;
      const pending = await state.pendingAfterClose();
      assert.equal(pending.filter(item => item.sourceKind === "managerTurnFailure" || item.consultantUpdate?.kind === "submission").length, 0,
        "successful addressed recovery consumes the exact sibling and its own failure");
      assert.equal(state.turns.length, 3);
      assert.deepEqual([...state.executed].sort(), [first, sibling].sort(), "recovery never replays either completed worker");
    });
  }

  await assertContractCase("ADR-373/447/PM-124/FR-RUNTIME-008: successful recovery redelivers a held sibling omitted by the new overview limit", { timeout: 30000 }, async t => {
    const state = await fixture(t, async (_turn, number, signal) => {
      if (number === 1) await signal("release-check-in").promise;
      if (number === 2) throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
        stage: "execution", effect: "uncertain", recovery: "none", identity: {} });
      return { kind: "conversation", reply: `Reviewed retained turn ${number}.` };
    }, { overviewLimit: 2, continuationWait: async () => false });
    const [first, sibling] = (await state.delegate("bounded-recovery", ["first", "sibling"])).sort();
    await state.finish(first); await state.signal("turn:1").promise;
    await state.finish(sibling);
    state.signal("release-check-in").resolve();
    await state.signal("review-failure-held").promise;
    assert.equal(state.turns.length, 2);
    // A genuine restart reads the human's smaller limit. The failed review's second result remains an exact pending input.
    await writeFile(join(state.root, "limits.json"), JSON.stringify({ agentOverviewReviewResults: 1 }));
    await state.restart();
    await state.request("/projects/review-coverage/manager/retry", undefined, "POST");
    await state.signal("turn:3").promise;
    assert.equal(state.turns[2].trigger, "reconciliation");
    assert.deepEqual(JSON.parse(state.turns[2].preparedMcpOverview).awaitingReview.map(item => item.id), [first]);
    await state.signal("turn:4").promise;
    assert.equal(state.turns[3].trigger, "consultantUpdate", "the omitted held result regains its own queued delivery after recovery succeeds");
    assert.notEqual(state.turns[3].sourceMessageId, state.turns[2].sourceMessageId);
    await state.signal(`reply:manager-turn:${state.turns[3].sourceMessageId}`).promise;
    assert.equal((await state.pendingAfterClose()).filter(item => item.sourceKind === "managerTurnFailure" || item.consultantUpdate?.kind === "submission").length, 0);
    assert.equal(state.turns.length, 4);
    assert.deepEqual([...state.executed].sort(), [first, sibling], "resuming delivery does not repeat completed worker executions");
  });

  await assertContractCase("ADR-373/447/PM-124/FR-RUNTIME-008: a continuation failing before preparation retains exact sibling recovery ownership across restart", { timeout: 30000 }, async t => {
    const waits = []; let closing = false, failPreparation = false, preparationFailed = false;
    const recordCoverage = ManagerAttentionService.prototype.recordReviewCoverage;
    ManagerAttentionService.prototype.recordReviewCoverage = async function (sourceId, coverage, authority) {
      const source = await this.read({ tenantId: authority.tenantId, projectId: authority.projectId, sourceId });
      if (authority.projectId === "review-coverage" && failPreparation && !preparationFailed && source?.sourceKind === "managerTurnFailure") {
        preparationFailed = true;
        throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
          stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
      }
      return recordCoverage.call(this, sourceId, coverage, authority);
    };
    t.after(() => { closing = true; ManagerAttentionService.prototype.recordReviewCoverage = recordCoverage; for (const wait of waits) wait.resolve(false); });
    const state = await fixture(t, async (_turn, number, signal) => {
      if (number === 1) await signal("release-check-in").promise;
      if (number === 2) throw new ExecutionFailureError({ version: 1, cause: "PERSISTENT_BACKEND_PROVIDER_RATE_LIMITED",
        stage: "execution", effect: "uncertain", recovery: "none", identity: {} });
      return { kind: "conversation", reply: `Reviewed prepared turn ${number}.` };
    }, { continuationWait: () => { const wait = Promise.withResolvers(); waits.push(wait); if (closing) wait.resolve(false); return wait.promise; } });
    const [first, sibling] = await state.delegate("preparation-failure", ["first", "sibling"]);
    await state.finish(first); await state.signal("turn:1").promise;
    await state.finish(sibling);
    state.signal("release-check-in").resolve();
    await state.signal("review-failure-held").promise;
    await state.signal("scheduled:1").promise;
    failPreparation = true; waits[0].resolve(true);
    await state.signal("scheduled:2").promise;
    assert.equal(preparationFailed, true);
    assert.equal(state.turns.length, 2, "failed preparation invokes no additional model request");
    const pending = await state.pendingAfterClose();
    const failures = pending.filter(item => item.sourceKind === "managerTurnFailure");
    assert.equal(failures.length, 1);
    assert.deepEqual(new Set(failures[0].managerTurnFailure.reviewCoverage.sources.map(item => item.workItemId)), new Set([first, sibling]),
      "the successor failure retains the exact prior disclosure when none replaced it");
    assert.equal(failures[0].managerTurnFailure.reviewCoverage.contextReceiptId, state.turns[1].contextReceiptId);
    await state.restart();
    await state.signal("review-held:2").promise;
    assert.equal(state.turns.length, 2, "restored sibling notification still belongs to that failed review");
    await state.request("/projects/review-coverage/manager/retry", undefined, "POST");
    await state.signal("turn:3").promise;
    assert.equal(state.turns[2].trigger, "reconciliation");
    await state.signal(`reply:manager-turn:${state.turns[2].sourceMessageId}`).promise;
    assert.equal((await state.pendingAfterClose()).filter(item => item.sourceKind === "managerTurnFailure" || item.consultantUpdate?.kind === "submission").length, 0);
    assert.deepEqual([...state.executed].sort(), [first, sibling].sort());
  });
}
