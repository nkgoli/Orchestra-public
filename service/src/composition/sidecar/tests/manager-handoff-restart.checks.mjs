/** ADR-391/PM-124/PM-127: coordinator handoffs retain their identity through startup and explicit recovery. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSidecar } from "../../../../dist/composition/sidecar/runtime.js";
import { managerReplyReconciliationSourceId } from "../../../../dist/composition/sidecar/manager-reply-reconciliation.js";
import { CollaborationService, ManagerAttentionService, ManagerJiraCommandService } from "../../../../dist/application/index.js";
import { SqliteEventStore } from "../../../../dist/infrastructure/index.js";
import { ExecutionFailureError } from "../../../../dist/ports/index.js";
import { FakeProjectRegistryFactory } from "../../../../../testkit/src/fake-project-registry.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercise durable startup and retry using the real HTTP, attention journal, and turn owner. */
export async function verifyContract() {
  await assertContractCase("ADR-391/FR-RUNTIME-008: restart recovers a handoff in the project session without replaying human input", { timeout: 30_000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-handoff-restart-"));
    const projectId = "handoff-restart", factory = new FakeProjectRegistryFactory(), turns = [];
    const firstFailed = Promise.withResolvers();
    let runtime, sequence = 0, activation = Promise.withResolvers(), stage = "setup";
    const diagnosticCodes = [];
    const store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    const clock = { now: () => "2026-10-11T12:00:00.000Z" }, eventIds = { nextId: () => `handoff:${++sequence}` };
    const digest = value => createHash("sha256").update(value).digest("hex");
    const attention = new ManagerAttentionService({ events: store, clock, eventIds, digest });
    const collaboration = new CollaborationService({ events: store, clock, eventIds, digest, sourceRefsResolve: async () => new Set() });
    const authority = sourceId => ({ tenantId: "local", projectId, actor: { kind: "service", id: "orchestra-sidecar" },
      correlationId: sourceId, classification: ["internal"] });
    const scope = { tenantId: "local", projectId };
    const close = async () => { await runtime?.close(); runtime = undefined; };
    t.signal.addEventListener("abort", () => t.diagnostic(JSON.stringify({ stage, turns: turns.map(turn => ({
      sessionKind: turn.sessionKind, sourceMessageId: turn.sourceMessageId, trigger: turn.trigger,
    })), diagnosticCodes })));
    t.after(async () => { await close(); store.close(); await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const start = async () => {
      activation = Promise.withResolvers();
      runtime = await startSidecar({ dataRoot, diagnostics: { async record(event) {
        diagnosticCodes.push(event.code);
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activation.resolve();
        if (event.code === "MANAGER_TURN_FAILED") firstFailed.resolve();
      } }, workExecutorFactory: async () => ({ managerTurns: {
        supportsConcurrentSessions: true, prepare: async () => {}, async decide(turn) {
          turns.push(turn);
          if (turns.length === 1) throw new ExecutionFailureError({ version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
            stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
          return { kind: "conversation", reply: turn.sessionKind === "human"
            ? "The project request is saved and its recovery remains pending."
            : "The original project request is complete." };
        },
      } }) });
    };
    const request = async (path, method = "GET", body, expectedStatus = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, expectedStatus, `${method} ${path}: ${await response.clone().text()}`);
      return response.json();
    };
    const activate = async () => { await request(`/projects/${projectId}/activate`, "POST"); await activation.promise; };

    await start();
    const registry = (await request("/projects")).registry;
    await request("/projects", "POST", { project: factory.project({ id: projectId, team: factory.teamOfSize(1) }),
      expectedVersion: registry.version, idempotencyKey: "handoff-project" }, 201);
    const channelId = (await request(`/client/cockpit?projectId=${projectId}`)).projection.selectedChannelId;
    await close();

    // Simulate a clean stop after forward_to_project persisted the handoff but before its queued turn ran.
    const humanAuthority = { tenantId: "local", projectId, actorId: "local-user", actorKind: "human",
      correlationId: "human-request", classification: ["internal"] };
    const channel = await collaboration.readChannel(channelId, humanAuthority);
    const originalText = "Implement the requested report and preserve its saved work.";
    const posted = await collaboration.postChannel({ channelId, expectedVersion: channel.version, content: originalText,
      idempotencyKey: "human-request" }, humanAuthority);
    const sourceMessageId = posted.messages.at(-1).messageId;
    await attention.recordPending({ sourceId: sourceMessageId, sourceKind: "humanMessage",
      agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, authority(sourceMessageId));
    await attention.updateAgentInput({ sourceId: sourceMessageId, expectedVersion: 1, state: "delivered",
      delivery: "prompt", idempotencyKey: "human-delivered" }, authority(sourceMessageId));
    await attention.consume(sourceMessageId, authority(sourceMessageId));
    const humanFailureId = "manager-turn-failure:older-human";
    await attention.recordPending({ sourceId: humanFailureId, sourceKind: "managerTurnFailure", managerTurnFailure: {
      attentionSourceId: humanFailureId, sourceMessageId, reasonCode: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
      failedAt: clock.now(), sessionKind: "human", answersHuman: true,
      executionFailure: { version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", stage: "admission", effect: "notStarted", recovery: "none", identity: {} },
    } }, authority(humanFailureId));
    const handoffId = `project-handoff:${digest(JSON.stringify([projectId, "agent-1", sourceMessageId]))}`;
    await attention.recordPending({ sourceId: handoffId, sourceKind: "projectHandoff",
      projectHandoff: { sourceMessageId, summary: "Implement the report." } }, authority(handoffId));

    stage = "pending handoff startup";
    await start(); await activate(); await firstFailed.promise;
    assert.equal(turns.length, 1, "the acknowledged human conversation must not be replayed at startup");
    assert.equal(turns[0].sessionKind, "project");
    assert.equal(turns[0].trigger, "projectHandoff");
    assert.equal(turns[0].sourceMessageId, handoffId);
    assert.equal(turns[0].sourceConversationMessageId, sourceMessageId);
    const failure = (await attention.pendingManagerTurnFailures(scope)).find(item => item.sourceMessageId === handoffId);
    assert.equal(failure.sessionKind, "project", "answersHuman cannot move the failed coordinator to the human session");
    assert.equal(failure.answersHuman, true);
    assert.equal(failure.sourceMessageId, handoffId);
    assert.equal((await attention.read({ ...scope, sourceId: handoffId })).status, "consumed",
      "the durable failure becomes the handoff's sole recovery owner");
    await close();

    stage = "failed handoff restart";
    await start(); await activate();
    assert.equal(turns.length, 1, "startup must not replay an admission failure that awaits explicit Retry");
    assert.equal((await attention.pendingManagerTurnFailures(scope)).length, 2);
    stage = "unrelated human reply";
    const view = (await request(`/client/cockpit?projectId=${projectId}`)).projection;
    await request(`/phase3/channels/${channelId}/messages`, "POST", { projectId, expectedVersion: view.selectedChannelVersion,
      content: "What is the current status?", idempotencyKey: "newer-human-status" }, 202);
    await close(); // Drain the successful human turn through its final attention cleanup.
    assert.equal(turns.length, 2);
    assert.equal(turns[1].sessionKind, "human");
    assert.deepEqual(new Set((await attention.pendingManagerTurnFailures(scope)).map(item => item.attentionSourceId)),
      new Set([humanFailureId, failure.attentionSourceId]),
      "a newer human reply must preserve both an older human wake-up and the coordinator's pending recovery");
    await start(); await activate();
    stage = "explicit project retry";
    const retried = await request(`/projects/${projectId}/manager/retry`, "POST");
    assert.equal(retried.retried, 2, "explicit Retry recovers both independently retained failures");
    assert.equal(turns.filter(turn => turn.trigger !== "replyReconciliation").length, 4);
    assert.deepEqual(turns.slice(2).filter(turn => turn.trigger !== "replyReconciliation")
      .map(turn => [turn.sessionKind, turn.sourceMessageId]).sort((left, right) => left[0].localeCompare(right[0])),
    [["human", sourceMessageId], ["project", handoffId]], "Retry resumes the two exact original sources, never unrelated work");
    const projectRetry = turns.slice(2).find(turn => turn.sessionKind === "project");
    assert.equal(projectRetry.trigger, "reconciliation");
    assert.equal(projectRetry.sourceMessageId, handoffId);
    assert.equal(projectRetry.sourceConversationMessageId, sourceMessageId);
    assert.ok(projectRetry.conversation.some(message => message.messageId === sourceMessageId && message.content === originalText),
      "retry must retain the original request rather than substituting the failure or handoff ID");
    assert.deepEqual(await attention.pendingManagerTurnFailures(scope), [], "completion retires the coordinator failure");
    assert.equal((await attention.read({ ...scope, sourceId: sourceMessageId })).agentInput.state, "delivered",
      "project completion must not overwrite the original human delivery receipt");
    await close(); // Drain a reply-only reconciliation if the concurrent human recovery answered after project context was prepared.
    const replyOnly = turns.filter(turn => turn.trigger === "replyReconciliation");
    assert.ok(replyOnly.length <= 1, "the completed handoff may need only one current-conversation reply");
    if (replyOnly.length === 1) {
      const retained = (await collaboration.readChannel(channelId, humanAuthority)).messages.find(message =>
        message.messageId === digest(`channel-message:manager-turn:${handoffId}:reply`));
      assert.equal(replyOnly[0].sessionKind, "human");
      assert.deepEqual(replyOnly[0].replyReconciliation, { rootSourceMessageId: handoffId,
        resultMessageId: retained.messageId, draftReply: "The original project request is complete." });
      assert.equal(replyOnly[0].sourceMessageId, managerReplyReconciliationSourceId(projectId, retained.managerReplyDraft));
    }
    const settledTurnCount = turns.length;
    await start(); await activate();
    await request(`/projects/${projectId}/manager/retry`, "POST");
    await close();
    assert.equal(turns.length, settledTurnCount, "a completed handoff and its reply cannot be replayed by another Retry");
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: a human decision left pending at shutdown wakes the coordinator after restart", { timeout: 30_000 }, async t => {
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-decision-restart-"));
    const projectId = "decision-restart", factory = new FakeProjectRegistryFactory(), turns = [];
    let runtime, sequence = 0, activation = Promise.withResolvers();
    const decided = Promise.withResolvers();
    const store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    const clock = { now: () => "2026-10-12T12:00:00.000Z" }, eventIds = { nextId: () => `decision:${++sequence}` };
    const digest = value => createHash("sha256").update(value).digest("hex");
    const attention = new ManagerAttentionService({ events: store, clock, eventIds, digest });
    const collaboration = new CollaborationService({ events: store, clock, eventIds, digest, sourceRefsResolve: async () => new Set() });
    const close = async () => { await runtime?.close(); runtime = undefined; };
    t.after(async () => { await close(); store.close(); await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
    const start = async () => {
      activation = Promise.withResolvers();
      runtime = await startSidecar({ dataRoot, diagnostics: { async record(event) {
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activation.resolve();
      } }, workExecutorFactory: async () => ({ managerTurns: { supportsConcurrentSessions: true, prepare: async () => {},
        async decide(turn) { turns.push(turn); decided.resolve(); return { kind: "conversation", reply: "Acting on your decision." }; } } }) });
    };
    const request = async (path, method = "GET", body, expectedStatus = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, expectedStatus, `${method} ${path}: ${await response.clone().text()}`);
      return response.json();
    };
    await start();
    const registry = (await request("/projects")).registry;
    await request("/projects", "POST", { project: factory.project({ id: projectId, team: factory.teamOfSize(1) }),
      expectedVersion: registry.version, idempotencyKey: "decision-project" }, 201);
    const channelId = (await request(`/client/cockpit?projectId=${projectId}`)).projection.selectedChannelId;
    await close();

    // The human's decision is recorded for coordination, then the service stops before the coordinator's turn runs.
    const humanAuthority = { tenantId: "local", projectId, actorId: "local-user", actorKind: "human",
      correlationId: "human-decision", classification: ["internal"] };
    const channel = await collaboration.readChannel(channelId, humanAuthority);
    const posted = await collaboration.postChannel({ channelId, expectedVersion: channel.version, content: "Accepted the plan.",
      idempotencyKey: "human-decision" }, humanAuthority);
    const decisionId = posted.messages.at(-1).messageId;
    await attention.reconcilePending({ sourceId: decisionId, sourceKind: "humanMessage", sessionKind: "project" }, { tenantId: "local", projectId,
      actor: { kind: "service", id: "orchestra-sidecar" }, correlationId: decisionId, classification: ["internal"] });

    await start(); await request(`/projects/${projectId}/activate`, "POST"); await activation.promise; await decided.promise;
    await close();
    assert.equal(turns.length, 1);
    assert.equal(turns[0].sessionKind, "project", "the session that asked acts on the decision");
    assert.equal(turns[0].trigger, "humanMessage");
    assert.equal(turns[0].sourceMessageId, decisionId);
    assert.equal((await attention.read({ tenantId: "local", projectId, sourceId: decisionId })).status, "consumed");
  });

  for (const delivery of ["visible", "silent", "retry", "serialRecoveredPlan"]) {
  await assertContractCase(`P10REPLYFRESH-01/PM-123/UI-120: restart reconciles a completed hidden reply (${delivery}) without replaying project work`, { timeout: 30_000 }, async t => {
    const silent = delivery === "silent", failFirst = delivery === "retry", recoveredPlan = delivery === "serialRecoveredPlan";
    const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-reply-checkpoint-restart-"));
    const projectId = "reply-checkpoint-restart", factory = new FakeProjectRegistryFactory(), turns = [];
    let runtime, sequence = 0, activation = Promise.withResolvers(), stage = "setup";
    const decided = Promise.withResolvers(), diagnostics = [];
    let recoveryResult, recoveredPlanDeliveries = 0, projectActionCalls = 0;
    const originalReconcile = ManagerJiraCommandService.prototype.reconcilePendingPlans;
    if (recoveredPlan) ManagerJiraCommandService.prototype.reconcilePendingPlans = async function (input) {
      if (input.projectId !== projectId || recoveryResult === undefined) return originalReconcile.call(this, input);
      const completed = recoveryResult;
      recoveryResult = undefined;
      recoveredPlanDeliveries++;
      return [completed];
    };
    const store = new SqliteEventStore({ dbPath: join(dataRoot, "orchestra.db") });
    const clock = { now: () => "2026-11-10T22:00:00.000Z" }, eventIds = { nextId: () => `reply-checkpoint:${++sequence}` };
    const digest = value => createHash("sha256").update(value).digest("hex");
    const attention = new ManagerAttentionService({ events: store, clock, eventIds, digest });
    const collaboration = new CollaborationService({ events: store, clock, eventIds, digest, sourceRefsResolve: async () => new Set() });
    const scope = { tenantId: "local", projectId };
    const authority = sourceId => ({ ...scope, actor: { kind: "service", id: "orchestra-sidecar" },
      correlationId: sourceId, classification: ["internal"] });
    const humanAuthority = { ...scope, actorId: "local-user", actorKind: "human", correlationId: "human-request", classification: ["internal"] };
    const managerAuthority = { ...humanAuthority, actorId: "agent-1", actorKind: "agent" };
    const close = async () => { await runtime?.close(); runtime = undefined; };
    t.signal.addEventListener("abort", () => t.diagnostic(JSON.stringify({ stage, diagnostics, turns: turns.map(turn => ({
      trigger: turn.trigger, sessionKind: turn.sessionKind, sourceMessageId: turn.sourceMessageId,
    })) })));
    t.after(async () => {
      try { await close(); } finally {
        if (recoveredPlan) ManagerJiraCommandService.prototype.reconcilePendingPlans = originalReconcile;
        store.close();
        await rm(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });
    const currentReply = silent ? "" : "Webhook setup is already complete. Verification is the remaining release step.";
    const start = async () => {
      activation = Promise.withResolvers();
      runtime = await startSidecar({ dataRoot, diagnostics: { async record(event) {
        diagnostics.push(event.code);
        if (event.code === "PROJECT_ACTIVATION_ATTENTION_RELEASED") activation.resolve();
      } }, workExecutorFactory: async () => ({
        assign: async () => { projectActionCalls++; throw new Error("completed project work cannot be assigned again"); },
        execute: async () => { projectActionCalls++; throw new Error("completed project work cannot be executed again"); },
        managerTurns: { supportsConcurrentSessions: !recoveredPlan, prepare: async () => {},
        async decide(turn) {
          turns.push(turn); decided.resolve();
          if (failFirst && turns.length === 1) throw new ExecutionFailureError({ version: 1, cause: "ACP_RUNTIME_PROVIDER_UNAVAILABLE",
            stage: "admission", effect: "notStarted", recovery: "none", identity: {} });
          return { kind: "conversation", reply: currentReply };
        } } }) });
    };
    const request = async (path, method = "GET", body, expectedStatus = 200) => {
      const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, { method,
        headers: { "x-orchestra-session": runtime.sessionToken, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      assert.equal(response.status, expectedStatus, `${method} ${path}: ${await response.clone().text()}`);
      return response.json();
    };
    const activate = async () => { await request(`/projects/${projectId}/activate`, "POST"); await activation.promise; };
    await start();
    const registry = (await request("/projects")).registry;
    await request("/projects", "POST", { project: factory.project({ id: projectId, team: factory.teamOfSize(1) }),
      expectedVersion: registry.version, idempotencyKey: "reply-checkpoint-project" }, 201);
    const channelId = (await request(`/client/cockpit?projectId=${projectId}`)).projection.selectedChannelId;
    await close();
    const post = async (content, idempotencyKey, actor = humanAuthority, metadata = {}) => {
      const channel = await collaboration.readChannel(channelId, actor);
      return (await collaboration.postChannel({ channelId, expectedVersion: channel.version, content, idempotencyKey, ...metadata }, actor)).messages.at(-1);
    };
    const acknowledgeHuman = async sourceId => {
      await attention.recordPending({ sourceId, sourceKind: "humanMessage",
        agentInput: { agentId: "agent-1", version: 1, state: "queued" } }, authority(sourceId));
      await attention.updateAgentInput({ sourceId, expectedVersion: 1, state: "delivered", delivery: "prompt",
        idempotencyKey: `human-delivered:${sourceId}` }, authority(sourceId));
      await attention.consume(sourceId, authority(sourceId));
    };
    const original = await post("Finish the billing release and tell me what remains.", "original-human");
    await acknowledgeHuman(original.messageId);
    const checklist = await post("1. Configure the Stripe webhook.\n2. Verify billing.\n3. Confirm Gmail sign-in.", "visible-checklist", managerAuthority);
    const completed = await post("1 and 3 are done. The webhook secret is saved in Render.", "completed-human");
    await acknowledgeHuman(completed.messageId);
    const rootSourceId = `project-handoff:${digest(JSON.stringify([projectId, "agent-1", original.messageId]))}`;
    const resultMessageId = digest(`channel-message:manager-turn:${rootSourceId}:reply`);
    const reply = { rootSourceMessageId: rootSourceId, resultMessageId, afterHumanMessageId: completed.messageId,
      ...(recoveredPlan ? { afterConversationMessageId: completed.messageId } : {}) };
    const reconciliationSourceId = managerReplyReconciliationSourceId(projectId, reply);
    await attention.recordPending({ sourceId: rootSourceId, sourceKind: "projectHandoff",
      projectHandoff: { sourceMessageId: original.messageId, summary: "Finish the billing release." } }, authority(rootSourceId));
    const draftBody = `Configure the Stripe webhook and confirm Gmail sign-in.\n${"The completed release checks are retained here.\n".repeat(150)}`;
    if (recoveredPlan) {
      recoveryResult = { sourceMessageId: rootSourceId, reply: draftBody, journeyId: "completed-journey", requestId: "completed-request",
        taskIds: [], activations: [] };
    } else {
      const checkpoint = await post(draftBody, `manager-turn:${rootSourceId}:reply`, managerAuthority, { managerReplyDraft: reply });
      assert.equal(checkpoint.messageId, resultMessageId);
    }
    assert.equal(await attention.read({ ...scope, sourceId: reconciliationSourceId }), undefined,
      "simulate shutdown after the result checkpoint, before its reply-only attention was recorded");

    stage = "recover checkpoint and reconcile current conversation";
    await start(); await activate(); await decided.promise; await close();
    if (failFirst) {
      const failures = await attention.pendingManagerTurnFailures(scope);
      assert.equal(failures.length, 1);
      assert.equal(failures[0].sourceMessageId, reconciliationSourceId);
      stage = "explicit reply-only retry after another restart";
      await start(); await activate();
      assert.equal(turns.length, 1, "an unavailable provider waits for Retry without reopening project work");
      const retry = await request(`/projects/${projectId}/manager/retry`, "POST");
      assert.equal(retry.retried, 1);
      await close();
      assert.deepEqual(await attention.pendingManagerTurnFailures(scope), []);
    }
    const completedTurnCount = failFirst ? 2 : 1;
    assert.equal(turns.length, completedTurnCount, "completed project work must recover from its receipt without another project model turn");
    for (const turn of turns) {
      assert.equal(turn.sessionKind, "human");
      assert.equal(turn.trigger, "replyReconciliation");
      assert.equal(turn.sourceMessageId, reconciliationSourceId);
      assert.deepEqual(turn.replyReconciliation, { rootSourceMessageId: rootSourceId, resultMessageId, draftReply: draftBody });
    }
    const turn = turns.at(-1);
    assert.ok(turn.conversation.some(message => message.messageId === checklist.messageId && message.content === checklist.body),
      "numbered acknowledgements retain their visible checklist context");
    assert.ok(turn.conversation.some(message => message.messageId === completed.messageId && message.content === completed.body));
    assert.ok(turn.conversation.every(message => message.messageId !== resultMessageId), "the checkpoint is data, never a prior public reply");
    assert.equal((await attention.read({ ...scope, sourceId: rootSourceId })).status, "consumed");
    assert.equal((await attention.read({ ...scope, sourceId: reconciliationSourceId })).status, "consumed");
    const canonical = await collaboration.readChannel(channelId, humanAuthority);
    assert.equal(canonical.messages.find(message => message.messageId === resultMessageId).body, draftBody);
    assert.equal(canonical.messages.filter(message => message.body === currentReply).length, silent ? 0 : 1);
    assert.ok(canonical.messages.every(message => message.body !== ""), "silence consumes its receipt without posting a blank message");

    stage = "completed reconciliation restart";
    await start(); await activate();
    const cockpit = (await request(`/client/cockpit?projectId=${projectId}`)).projection;
    const history = await request(`/client/cockpit/history?projectId=${projectId}&channelId=${encodeURIComponent(channelId)}&limit=200`);
    for (const messages of [cockpit.committed, history.messages]) {
      assert.ok(messages.every(message => message.messageId !== resultMessageId && message.body !== draftBody));
      assert.equal(messages.filter(message => message.body === currentReply).length, silent ? 0 : 1);
    }
    await close();
    assert.equal(turns.length, completedTurnCount, "restart must not regenerate an already reconciled result");
    assert.equal(projectActionCalls, 0, "recovering final prose cannot assign or execute project work again");
    if (recoveredPlan) assert.equal(recoveredPlanDeliveries, 1, "the completed serial plan result is recovered once without a new project model turn");
    assert.deepEqual(await attention.pending(scope), []);
  });
  }
}
