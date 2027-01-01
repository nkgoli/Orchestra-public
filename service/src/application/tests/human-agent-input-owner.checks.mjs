// Durable active input, exact redirect sequencing, and queued cancellation contracts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { HumanAgentInputOwner } from "../../../dist/application/human-agent-input-owner.js";
import { ManagerTurnOwner } from "../../../dist/application/manager-turn-owner.js";
import { ManagerAttentionService } from "../../../dist/application/manager-attention-service.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const now = "2026-10-02T12:00:00.000Z";
const intent = { mode: "steer", agentId: "agent-1", agentAttemptId: "attempt-1", expectedVersion: 1 };
const message = { projectId: "project-1", sourceId: "message-1", agentId: "agent-1", content: "Use the revised objective", intent };

/** Inject events and runtime controls; the execution fake models the durable admission boundary. */
function fixture({ events = new FakeEventStore(), controls, wrapAttention = value => value, tenantId = "tenant-1", supportsConcurrentSessions } = {}) {
  let sequence = 0;
  const authority = (projectId, sourceId) => ({ tenantId, projectId, actor: { kind: "service", id: "orchestra-sidecar" },
    correlationId: `correlation:${sourceId}`, classification: ["internal"] });
  const attention = new ManagerAttentionService({ events, clock: { now: () => now },
    eventIds: { nextId: () => `${tenantId}:event-${++sequence}` },
    digest: value => createHash("sha256").update(value, "utf8").digest("hex") });
  const effects = [], skipped = [], held = Promise.withResolvers(), holding = Promise.withResolvers();
  let owner;
  const queue = new ManagerTurnOwner({ tenantId, now: () => now, attention,
    execute: async input => {
      if (input.sourceMessageId === "already-running") { holding.resolve(); await held.promise; return; }
      // Queue restoration after an unknown persistence outcome must consult stored truth.
      const source = await attention.read({ tenantId, projectId: input.projectId, sourceId: input.sourceMessageId });
      if (source?.status === "consumed") { skipped.push(input.sourceMessageId); return; }
      await owner.dispatching(input.projectId, input.sourceMessageId);
      effects.push({ ...input });
      await owner.delivered(input.projectId, input.sourceMessageId);
      await attention.consume(input.sourceMessageId, authority(input.projectId, input.sourceMessageId));
    } });
  owner = new HumanAgentInputOwner({ attention: wrapAttention(attention), queue, controls, authority, supportsConcurrentSessions });
  return { events, attention, owner, queue, authority, effects, skipped,
    read: (sourceId = message.sourceId, projectId = message.projectId) => attention.read({ tenantId, projectId, sourceId }),
    hold: async (turn = {}) => { queue.queue({ projectId: message.projectId, sourceMessageId: "already-running", trigger: "humanMessage", content: "Previous work", ...turn }); await holding.promise; },
    finish: async () => { const pending = queue.pending(); held.resolve(); await Promise.all(pending); } };
}

/** Advertise only the exact running attempt; spies may alter acknowledgements and settlement. */
function controls({ steer = async () => false, interrupt = async () => {}, active = [{ ...intent, state: "running" }] } = {}) {
  return { observeActiveAttempts: () => active, steer, interrupt };
}

/** Fail once before cancellation storage, or lose the response after a successful append. */
class CancelFaultEventStore extends FakeEventStore {
  constructor(mode) { super(); this.mode = mode; }
  async append(request) {
    if (request.event.payload.snapshot.agentInput?.state !== "cancelled" || this.mode === undefined) return super.append(request);
    const mode = this.mode; this.mode = undefined;
    if (mode === "before") throw new Error("CANCEL_STORAGE_UNAVAILABLE");
    await super.append(request);
    throw new Error("CANCEL_RESPONSE_LOST");
  }
}

/** Run inside the existing workflow-owner scenario; this helper registers no scenarios. */
export async function verifyContract() {
  await assertContractCase("PM-124: the recorded project lane owns delivery and cancellation of an opening brief", async () => {
    for (const cancel of [false, true]) {
      const f = fixture({ supportsConcurrentSessions: true });
      const { projectId, sourceId, agentId, content } = message;
      await f.hold({ sessionKind: "project" });
      await f.attention.recordPending({ sourceId, sourceKind: "humanMessage", sessionKind: "project",
        agentInput: { agentId, version: 1, state: "queued" } }, f.authority(projectId, sourceId));
      await f.owner.deliver({ projectId, sourceId, agentId, content });
      assert.equal(f.effects.length, 0);
      if (cancel) await f.owner.cancel({ projectId, sourceMessageId: sourceId, expectedVersion: 1, idempotencyKey: "cancel-brief" });
      await f.finish();
      assert.deepEqual(f.effects.map(turn => turn.sessionKind), cancel ? [] : ["project"]);
      assert.equal((await f.read()).agentInput.state, cancel ? "cancelled" : "delivered");
    }
  });

  await assertContractCase("PM-124/FR-RUNTIME-008: stale steering waits behind reply-only reconciliation and its durable failure continuation", async () => {
    const humanIntent = { ...intent, agentAttemptId: "manager-attempt:human" };
    for (const mode of ["replyReconciliation", "reconciliation", "managerTurnFailure"]) {
      const seeded = fixture();
      const originalSource = mode === "managerTurnFailure" ? "reply:original" : "already-running";
      await seeded.attention.recordPending({ sourceId: originalSource, sourceKind: "replyReconciliation", sessionKind: "human",
        replyReconciliation: { rootSourceMessageId: "human:setup", resultMessageId: "project:result" } },
        seeded.authority(message.projectId, originalSource));
      if (mode !== "replyReconciliation") await seeded.attention.consume(originalSource, seeded.authority(message.projectId, originalSource));
      if (mode === "managerTurnFailure") await seeded.attention.recordPending({ sourceId: "already-running", sourceKind: "managerTurnFailure", sessionKind: "human",
        managerTurnFailure: { attentionSourceId: "already-running", sourceMessageId: originalSource, reasonCode: "MODEL_IDLE_TIMEOUT", sessionKind: "human", failedAt: now } },
        seeded.authority(message.projectId, "already-running"));
      const f = fixture({ events: seeded.events, supportsConcurrentSessions: true, controls: controls({ active: [{ ...humanIntent, state: "running" }],
        steer: async () => assert.fail("new human input cannot become part of a reply-only turn"),
        interrupt: async () => assert.fail("ordinary human input never interrupts reconciliation") }) });
      const parent = { projectId: message.projectId, sourceMessageId: "already-running", sessionKind: "human", trigger: mode, content: "Previous result" };
      f.queue.started(parent);
      await f.hold(parent);
      try {
        await f.owner.deliver({ ...message, intent: humanIntent });
        await f.owner.deliver({ ...message, sourceId: "message-2", content: "Keep this second instruction in order.", intent: humanIntent });
        assert.deepEqual(f.effects, [], mode);
        for (const sourceId of [message.sourceId, "message-2"]) {
          const pending = await f.read(sourceId);
          assert.equal(pending.agentInput.state, "queued", mode);
          assert.equal(pending.agentInput.delivery, undefined, "no native-injection reservation is recorded");
          assert.equal(pending.parentTurnSourceId, undefined, "the new message never borrows the reconciliation's source");
        }
      } finally { await f.finish(); f.queue.finished(parent); }
      assert.deepEqual(f.effects.map(({ sourceMessageId, trigger, sessionKind }) => ({ sourceMessageId, trigger, sessionKind })),
        [message.sourceId, "message-2"].map(sourceMessageId => ({ sourceMessageId, trigger: "humanMessage", sessionKind: "human" })),
        "both messages run as ordinary human turns in arrival order");
    }
  });

  await assertContractCase("ADR-391/FR-RUNTIME-008: steering stores trusted parent before injection and preserves it through delivery loss and restart", async () => {
    const parent = { projectId: message.projectId, sourceMessageId: "parent-human-message", trigger: "humanMessage", sessionKind: "human", content: "Original request" };
    const humanIntent = { ...intent, agentAttemptId: "parent-attempt:human" };
    let f, native = 0;
    const runtime = controls({ active: [{ ...humanIntent, state: "running" }], steer: async () => {
      native++;
      const stored = await f.read();
      assert.equal(stored.parentTurnSourceId, parent.sourceMessageId, "the lineage commits before native injection");
      assert.equal(stored.agentInput.state, "dispatching");
      return true;
    } });
    f = fixture({ supportsConcurrentSessions: true, controls: runtime, wrapAttention: target => new Proxy(target, { get(object, property) {
      if (property === "consume") return async () => { throw new Error("CONSUME_RESPONSE_LOST"); };
      const value = Reflect.get(object, property);
      return typeof value === "function" ? value.bind(object) : value;
    } }) });
    f.queue.started(parent);
    await assert.rejects(f.owner.deliver({ ...message, intent: humanIntent }), /CONSUME_RESPONSE_LOST/);
    const delivered = await f.read();
    assert.equal(delivered.agentInput.state, "delivered");
    assert.equal(delivered.parentTurnSourceId, parent.sourceMessageId);
    const restarted = fixture({ events: f.events, supportsConcurrentSessions: true, controls: runtime });
    await restarted.owner.deliver({ ...message, intent: humanIntent });
    assert.equal((await restarted.read()).status, "consumed");
    assert.equal((await restarted.read()).parentTurnSourceId, parent.sourceMessageId,
      "a crash before failure bookkeeping leaves durable admission lineage");
    assert.equal(native, 1);
    f.queue.finished(parent);
    const fallback = fixture({ supportsConcurrentSessions: true, controls: controls({ active: [{ ...humanIntent, state: "running" }], steer: async () => false }) });
    fallback.queue.started(parent);
    await fallback.owner.deliver({ ...message, intent: humanIntent });
    await Promise.all(fallback.queue.pending());
    assert.equal((await fallback.read()).parentTurnSourceId, undefined, "unsupported input never borrows the attempted parent");
    fallback.queue.finished(parent);
  });
  await assertContractCase("PM-124/PM-127: stale project steering queues human conversation while explicit redirect still stops its exact target", async () => {
    const projectIntent = { ...intent, agentAttemptId: "manager-attempt:project" };
    const f = fixture({ supportsConcurrentSessions: true,
      controls: controls({ active: [{ ...projectIntent, state: "running" }], steer: async () => assert.fail("human input cannot steer project coordination") }) });
    await f.owner.deliver({ ...message, intent: projectIntent });
    await Promise.all(f.queue.pending());
    assert.equal(f.effects.length, 1);
    assert.equal(f.effects[0].sessionKind, "human");
    assert.equal((await f.read()).agentInput.delivery, "prompt");

    const humanIntent = { ...intent, agentAttemptId: "manager-attempt:human" }, steered = [];
    const human = fixture({ supportsConcurrentSessions: true, controls: controls({ active: [{ ...humanIntent, state: "running" }],
      steer: async input => { steered.push(input); return true; } }) });
    await human.owner.deliver({ ...message, intent: humanIntent });
    assert.equal(steered.length, 1);
    assert.equal(human.effects.length, 0);
    assert.equal((await human.read()).agentInput.delivery, "steered");

    const stopped = Promise.withResolvers(), interrupted = Promise.withResolvers();
    const redirect = fixture({ supportsConcurrentSessions: true, controls: controls({ active: [{ ...projectIntent, state: "running" }],
      interrupt: async input => { assert.equal(input.agentAttemptId, projectIntent.agentAttemptId); interrupted.resolve(); await stopped.promise; } }) });
    const delivery = redirect.owner.deliver({ ...message, intent: { ...projectIntent, mode: "redirect" } });
    await interrupted.promise;
    assert.equal(redirect.effects.length, 0, "redirect waits for its named runtime to stop");
    stopped.resolve(); await delivery; await Promise.all(redirect.queue.pending());
    assert.equal(redirect.effects.length, 1);
    assert.equal(redirect.effects[0].sessionKind, "human");
  });

  await assertContractCase("P10DUALAGENT-02/ADR-393: Stop and redirect aimed at the coordinator while the conversation replies stops nothing and waits for the conversation", async () => {
    const projectIntent = { ...intent, agentAttemptId: "manager-attempt:project" };
    const humanIntent = { ...intent, agentAttemptId: "manager-attempt:human" };
    const both = [{ ...projectIntent, state: "running" }, { ...humanIntent, state: "running" }];
    const stale = fixture({ supportsConcurrentSessions: true, controls: controls({ active: both,
      interrupt: async () => assert.fail("the coordinator's work is not the reply the human sees"),
      steer: async () => assert.fail("a redirect is never a steer") }) });
    await stale.owner.deliver({ ...message, intent: { ...projectIntent, mode: "redirect" } });
    await Promise.all(stale.queue.pending());
    assert.equal(stale.effects.length, 1, "the message waits for the human session");
    assert.equal(stale.effects[0].sessionKind, "human");
    assert.equal((await stale.read()).agentInput.delivery, "prompt");

    const stopped = [];
    const own = fixture({ supportsConcurrentSessions: true, controls: controls({ active: both,
      interrupt: async input => { stopped.push(input.agentAttemptId); } }) });
    await own.owner.deliver({ ...message, intent: { ...humanIntent, mode: "redirect" } });
    await Promise.all(own.queue.pending());
    assert.deepEqual(stopped, [humanIntent.agentAttemptId], "aimed at the conversation's own turn, the redirect stops that turn");
    assert.equal(own.effects[0].sessionKind, "human");
  });

  await assertContractCase("UI-165/FR-RUNTIME-003/008: native steering is consumed once and durable replay never queues a second prompt", async () => {
    const native = [];
    const runtime = controls({ steer: async input => { native.push(input); return true; } });
    const f = fixture({ controls: runtime });
    const first = f.owner.deliver(message);
    assert.equal(f.owner.deliver(message), first, "concurrent sends share the exact source admission");
    await first;
    assert.deepEqual(native, [{ projectId: "project-1", agentId: "agent-1", agentAttemptId: "attempt-1", inputId: "message-1", content: message.content }]);
    assert.deepEqual(f.effects, []);
    assert.equal(f.queue.busy(message.projectId), false);
    const state = await f.read();
    assert.equal(state.status, "consumed");
    assert.deepEqual(state.agentInput, { agentId: "agent-1", agentAttemptId: "attempt-1", version: 3, state: "delivered", delivery: "steered" });
    const persistedCount = f.events.events.length;
    const restarted = fixture({ events: f.events, controls: runtime });
    await restarted.owner.deliver(message);
    assert.equal(native.length, 1);
    assert.deepEqual(restarted.effects, []);
    assert.equal(f.events.events.length, persistedCount);
  });

  await assertContractCase("UI-165/FR-RUNTIME-008: definite unsupported steering and attachments keep FIFO delivery without interrupting work", async () => {
    const native = [];
    const f = fixture({ controls: controls({ steer: async input => { native.push(input); return false; },
      interrupt: async () => assert.fail("ordinary steering cannot interrupt work") }) });
    await f.hold();
    await f.owner.deliver(message);
    await f.owner.deliver({ ...message, sourceId: "message-2", content: "Read this attachment", attachments: true });
    assert.equal(native.length, 1, "attachments are delivered by the ordinary turn path");
    assert.deepEqual(f.effects, []);
    assert.equal((await f.read()).agentInput.state, "queued");
    await f.finish();
    assert.deepEqual(f.effects.map(({ sourceMessageId, content }) => [sourceMessageId, content]), [["message-1", message.content], ["message-2", "Read this attachment"]]);
    assert.equal((await f.read()).agentInput.state, "delivered");
  });

  await assertContractCase("FR-RUNTIME-003/008: unknown steering delivery cannot fall back or replay as a new turn", async () => {
    let calls = 0;
    const runtime = controls({ steer: async () => { calls++; throw new Error("STEER_ACKNOWLEDGEMENT_LOST"); } });
    const f = fixture({ controls: runtime });
    const first = f.owner.deliver(message);
    await assert.rejects(first, /STEER_ACKNOWLEDGEMENT_LOST/u);
    assert.equal(f.owner.deliver(message), first);
    assert.equal(calls, 1);
    assert.deepEqual(f.effects, []);
    assert.equal(f.queue.busy(message.projectId), false);
    assert.equal((await f.read()).agentInput.state, "failed");
    assert.equal((await f.read()).status, "consumed");
    await fixture({ events: f.events, controls: runtime }).owner.deliver(message);
    assert.equal(calls, 1, "restart preserves the uncertain delivery fence");
  });

  await assertContractCase("ADR-341/FR-RUNTIME-008/UI-165: concurrent unsupported inputs retain their admission order despite delayed acknowledgements", async () => {
    const firstInjected = Promise.withResolvers(), firstAcknowledgement = Promise.withResolvers();
    const f = fixture({ controls: controls({ steer: async input => {
      if (input.inputId === message.sourceId) { firstInjected.resolve(); return firstAcknowledgement.promise; }
      return false;
    } }) });
    await f.hold();
    const first = f.owner.deliver(message);
    await firstInjected.promise;
    const second = f.owner.deliver({ ...message, sourceId: "message-2", content: "Follow the first correction." });
    // Drain ready microtasks while the first acknowledgement is deliberately held.
    await new Promise(resolve => setImmediate(resolve));
    firstAcknowledgement.resolve(false);
    await Promise.all([first, second]);
    await f.finish();
    assert.deepEqual(f.effects.map(({ sourceMessageId }) => sourceMessageId), [message.sourceId, "message-2"],
      "FIFO means input admission order, not native acknowledgement order");
  });

  await assertContractCase("ADR-341/FR-RUNTIME-008/UI-165: cancelling persisted input while earlier admission waits prevents later injection", async () => {
    const firstInjected = Promise.withResolvers(), firstAcknowledgement = Promise.withResolvers(), native = [];
    const f = fixture({ controls: controls({ steer: async input => {
      native.push(input.inputId);
      if (input.inputId === message.sourceId) { firstInjected.resolve(); return firstAcknowledgement.promise; }
      return true;
    } }) });
    await f.hold();
    const first = f.owner.deliver(message);
    await firstInjected.promise;
    const secondMessage = { ...message, sourceId: "message-2", content: "Withdraw this queued correction." };
    // The composition hook persists chat attention before asking the owner to deliver.
    await f.attention.recordPending({ sourceId: secondMessage.sourceId, sourceKind: "humanMessage",
      agentInput: { agentId: message.agentId, agentAttemptId: intent.agentAttemptId, version: 1, state: "queued" } },
    f.authority(message.projectId, secondMessage.sourceId));
    const second = f.owner.deliver(secondMessage);
    const cancelled = await f.owner.cancel({ projectId: message.projectId, sourceMessageId: secondMessage.sourceId,
      expectedVersion: 1, idempotencyKey: "cancel-waiting-admission" });
    assert.equal(cancelled.state, "cancelled");
    firstAcknowledgement.resolve(false);
    await Promise.all([first, second]);
    await f.finish();
    assert.deepEqual(native, [message.sourceId], "cancelled admission must recheck durable state before native invocation");
    assert.deepEqual(f.effects.map(({ sourceMessageId }) => sourceMessageId), [message.sourceId]);
  });

  await assertContractCase("ADR-341/FR-RUNTIME-008: input admissions in other projects proceed and uncertainty releases later admission without fallback", async () => {
    const firstInjected = Promise.withResolvers(), firstAcknowledgement = Promise.withResolvers(), native = [];
    const f = fixture({ controls: controls({ steer: async input => {
      native.push([input.projectId, input.inputId]);
      if (input.inputId === message.sourceId) { firstInjected.resolve(); await firstAcknowledgement.promise; throw new Error("STEER_ACKNOWLEDGEMENT_LOST"); }
      return true;
    } }) });
    const first = f.owner.deliver(message);
    const rejected = assert.rejects(first, /STEER_ACKNOWLEDGEMENT_LOST/u);
    await firstInjected.promise;
    await f.owner.deliver({ ...message, projectId: "project-2", sourceId: "other-project" });
    assert.deepEqual(native, [[message.projectId, message.sourceId], ["project-2", "other-project"]],
      "an earlier project's native acknowledgement cannot hold another project");
    const second = f.owner.deliver({ ...message, sourceId: "message-2", content: "A later explicit input." });
    firstAcknowledgement.resolve();
    await rejected; await second;
    assert.equal((await f.read()).agentInput.state, "failed");
    assert.equal((await f.read("message-2")).agentInput.state, "delivered");
    assert.deepEqual(f.effects, [], "neither the uncertain input nor confirmed steering is replayed through ordinary prompts");
  });

  await assertContractCase("FR-RUNTIME-003/008/UI-165: native dispatch is stored before invocation and cannot be cancelled after controller restart", async () => {
    const invoked = Promise.withResolvers(), acknowledgement = Promise.withResolvers();
    const f = fixture({ controls: controls({ steer: async () => { invoked.resolve(); return acknowledgement.promise; } }) });
    const delivery = f.owner.deliver(message);
    await invoked.promise;
    const stored = await f.read();
    assert.equal(stored.agentInput.state, "dispatching", "native invocation starts only after the dispatch reservation is durable");
    assert.equal(stored.agentInput.delivery, "steered");
    const count = f.events.events.length;
    const restarted = fixture({ events: f.events });
    await assert.rejects(restarted.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId,
      expectedVersion: stored.agentInput.version, idempotencyKey: "cancel-after-restart" }),
      error => error.message === "AGENT_INPUT_VERSION_CONFLICT" && error.statusCode === 409);
    assert.equal(f.events.events.length, count, "dispatching cancellation must not append a cancelled projection");
    await restarted.owner.deliver(message);
    assert.equal(restarted.queue.busy(message.projectId), false, "uncertain native steering cannot become an ordinary prompt during restart");
    assert.deepEqual(restarted.effects, []);
    acknowledgement.resolve(true); await delivery;
    assert.equal((await f.read()).agentInput.state, "delivered");
    assert.equal((await f.read()).status, "consumed");
  });

  await assertContractCase("FR-RUNTIME-003/008/UI-165: a definite unsupported acknowledgement restores cancellable FIFO input at the projected version", async () => {
    let f;
    f = fixture({ controls: controls({ steer: async () => {
      assert.equal((await f.read()).agentInput.state, "dispatching");
      return false;
    } }) });
    await f.hold(); await f.owner.deliver(message);
    const queued = await f.read();
    assert.equal(queued.agentInput.state, "queued");
    assert.ok(queued.agentInput.version > 1, "returning to FIFO is a versioned durable transition");
    const cancelled = await f.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId,
      expectedVersion: queued.agentInput.version, idempotencyKey: "cancel-unsupported" });
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.version, queued.agentInput.version + 1);
    await f.finish(); assert.deepEqual(f.effects, []);
  });

  await assertContractCase("FR-RUNTIME-003/008: repeated FIFO admission cannot invoke native steering using a stale dispatch receipt", async () => {
    let f, invocations = 0;
    f = fixture({ controls: controls({ steer: async () => {
      invocations++;
      assert.equal((await f.read()).agentInput.state, "dispatching", "every native invocation has a current durable reservation");
      return false;
    } }) });
    await f.hold();
    await f.owner.deliver(message);
    await f.owner.deliver(message);
    assert.ok(invocations >= 1);
    assert.equal((await f.read()).agentInput.state, "queued");
    await f.finish();
    assert.deepEqual(f.effects.map(({ sourceMessageId }) => sourceMessageId), [message.sourceId], "duplicate admission retains one original FIFO source");
  });

  await assertContractCase("FR-RUNTIME-003/008: a later confirmed steered receipt upgrades uncertain delivery without reinjection", async () => {
    for (const sameController of [true, false]) {
      let injections = 0;
      const runtime = controls({ steer: async () => { injections++; throw new Error("STEER_ACKNOWLEDGEMENT_LOST"); } });
      const f = fixture({ controls: runtime });
      await assert.rejects(f.owner.deliver(message), /STEER_ACKNOWLEDGEMENT_LOST/u);
      const unknown = await f.read();
      assert.equal(unknown.agentInput.state, "failed");
      const recovered = sameController ? f : fixture({ events: f.events, controls: runtime });
      await assert.rejects(recovered.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId,
        expectedVersion: unknown.agentInput.version, idempotencyKey: "cancel-unknown" }), /AGENT_INPUT_VERSION_CONFLICT/u);
      const rejectedCount = f.events.events.length;
      await assert.rejects(recovered.owner.delivered(message.projectId, message.sourceId, "steered", { ...intent, agentAttemptId: "successor-attempt" }), /AGENT_INPUT_TARGET_CONFLICT/u);
      await assert.rejects(recovered.owner.delivered(message.projectId, message.sourceId, "steered", { ...intent, agentId: "other-agent" }), /AGENT_INPUT_TARGET_CONFLICT/u);
      assert.equal(f.events.events.length, rejectedCount);
      await recovered.owner.delivered(message.projectId, message.sourceId, "steered", intent);
      const confirmed = await recovered.read();
      assert.equal(confirmed.agentInput.state, "delivered");
      assert.equal(confirmed.agentInput.delivery, "steered");
      assert.equal(confirmed.status, "consumed");
      const before = f.events.events.length;
      await recovered.owner.delivered(message.projectId, message.sourceId, "steered", intent);
      await recovered.owner.deliver(message);
      assert.equal(f.events.events.length, before);
      assert.equal(injections, 1);
      assert.deepEqual(recovered.effects, []);
    }
  });

  await assertContractCase("FR-RUNTIME-003/008/UI-165: a prompt dispatch reservation prevents restart cancellation and retains the original reattachment source", async () => {
    const f = fixture();
    const authority = f.authority(message.projectId, message.sourceId);
    await f.attention.recordPending({ sourceId: message.sourceId, sourceKind: "humanMessage",
      agentInput: { agentId: message.agentId, agentAttemptId: intent.agentAttemptId, version: 1, state: "queued" } }, authority);
    await f.attention.updateAgentInput({ sourceId: message.sourceId, expectedVersion: 1, state: "dispatching", delivery: "prompt", idempotencyKey: "dispatch-before-restart" }, authority);
    const restarted = fixture({ events: f.events, controls: controls({ steer: async () => assert.fail("a prompt dispatch cannot be replayed as steering") }) });
    const stored = await restarted.read(), before = f.events.events.length;
    await assert.rejects(restarted.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId,
      expectedVersion: stored.agentInput.version, idempotencyKey: "cancel-prompt-dispatch" }), /AGENT_INPUT_VERSION_CONFLICT/u);
    assert.equal(f.events.events.length, before);
    await restarted.hold(); await restarted.owner.deliver(message);
    assert.equal((await restarted.read()).agentInput.state, "dispatching");
    assert.deepEqual(restarted.effects, []);
    await restarted.finish();
    assert.deepEqual(restarted.effects.map(({ sourceMessageId }) => sourceMessageId), [message.sourceId]);
    assert.equal((await restarted.read()).status, "consumed");
  });

  await assertContractCase("FR-RUNTIME-003/008: confirmed prompt delivery repairs truth while pending failure retains recovery ownership", async () => {
    const f = fixture();
    await f.attention.recordPending({ sourceId: message.sourceId, sourceKind: "humanMessage",
      agentInput: { agentId: message.agentId, version: 1, state: "queued" } }, f.authority(message.projectId, message.sourceId));
    await f.owner.dispatching(message.projectId, message.sourceId, "prompt");
    // Composition saves the failure owner before retiring the original source.
    await f.attention.recordPending({ sourceId: "manager-failure", sourceKind: "managerTurnFailure",
      managerTurnFailure: { attentionSourceId: "manager-failure", sourceMessageId: message.sourceId,
        reasonCode: "PROMPT_ACKNOWLEDGEMENT_LOST", failedAt: now } }, f.authority(message.projectId, "manager-failure"));
    await f.owner.failed(message.projectId, message.sourceId);
    assert.equal((await f.read()).agentInput.state, "failed");
    const restarted = fixture({ events: f.events });
    await restarted.owner.delivered(message.projectId, message.sourceId, "prompt");
    const confirmed = await restarted.read();
    assert.equal(confirmed.agentInput.state, "delivered");
    assert.equal(confirmed.agentInput.delivery, "prompt");
    assert.equal(confirmed.status, "consumed", "the original source remains retired while failure attention owns recovery");
    await restarted.owner.deliver({ ...message, intent: undefined });
    await restarted.finish();
    assert.deepEqual(restarted.effects, [], "confirmation must not create a second recovery owner");
    assert.equal((await restarted.read("manager-failure")).status, "pending", "delivery admission does not prove execution completed");
  });

  await assertContractCase("FR-RUNTIME-003/008: a stored native delivery acknowledgement is consumed after response loss without reinjection", async () => {
    class DeliveryResponseLoss extends FakeEventStore {
      lost = false;
      async append(request) {
        const result = await super.append(request);
        if (!this.lost && request.event.payload.snapshot.agentInput?.state === "delivered") {
          this.lost = true; throw new Error("DELIVERY_RESPONSE_LOST");
        }
        return result;
      }
    }
    let injections = 0;
    const runtime = controls({ steer: async () => { injections++; return true; } });
    const f = fixture({ events: new DeliveryResponseLoss(), controls: runtime });
    await assert.rejects(f.owner.deliver(message), /DELIVERY_RESPONSE_LOST/u);
    assert.equal((await f.read()).agentInput.state, "delivered");
    assert.equal((await f.read()).status, "pending");
    const restarted = fixture({ events: f.events, controls: runtime });
    await restarted.owner.deliver(message);
    assert.equal(injections, 1);
    assert.equal((await restarted.read()).status, "consumed", "a committed delivery is retired from pending startup attention");
    assert.deepEqual(restarted.effects, []);
  });

  await assertContractCase("FR-RUNTIME-003/008: accepted prompt recovery reattaches the original queued source rather than consuming or steering it", async () => {
    for (const delivery of ["prompt", undefined]) {
      const f = fixture();
      const authority = f.authority(message.projectId, message.sourceId);
      await f.attention.recordPending({ sourceId: message.sourceId, sourceKind: "humanMessage",
        agentInput: { agentId: message.agentId, agentAttemptId: intent.agentAttemptId, version: 1, state: "queued" } }, authority);
      await f.attention.updateAgentInput({ sourceId: message.sourceId, expectedVersion: 1, state: "delivered", idempotencyKey: "delivered-before-restart",
        ...(delivery === undefined ? {} : { delivery }) }, authority);
      const restarted = fixture({ events: f.events, controls: controls({ steer: async () => assert.fail("an accepted prompt cannot be reinjected as steering"),
        interrupt: async () => assert.fail("accepted prompt recovery cannot stop a current attempt") }) });
      await restarted.hold(); await restarted.owner.deliver(message);
      assert.equal((await restarted.read()).status, "pending", "prompt delivery is not equivalent to turn completion");
      assert.deepEqual(restarted.effects, []);
      await restarted.finish();
      assert.deepEqual(restarted.effects.map(({ sourceMessageId, content }) => [sourceMessageId, content]), [[message.sourceId, message.content]],
        "runtime reattachment retains the original source identity and authored input");
      assert.equal((await restarted.read()).status, "consumed");
    }
  });

  await assertContractCase("FR-RUNTIME-003/008/009: redirect joins exact stop settlement and never cancels a successor attempt", async () => {
    const stopping = Promise.withResolvers(), stopped = Promise.withResolvers(), interrupts = [];
    const f = fixture({ controls: controls({ interrupt: async input => { interrupts.push(input); stopping.resolve(); await stopped.promise; },
      steer: async () => assert.fail("redirect is not native injection") }) });
    const redirected = { ...message, intent: { ...intent, mode: "redirect" } };
    const delivery = f.owner.deliver(redirected);
    await stopping.promise;
    assert.deepEqual(interrupts.map(({ tenantId, projectId, agentId, agentAttemptId, idempotencyKey }) => ({ tenantId, projectId, agentId, agentAttemptId, idempotencyKey })),
      [{ tenantId: "tenant-1", projectId: "project-1", agentId: "agent-1", agentAttemptId: "attempt-1", idempotencyKey: "redirect:message-1" }]);
    assert.equal((await f.read()).agentInput.state, "queued");
    assert.equal(f.queue.busy(message.projectId), false, "correction is not queued before the addressed stop settles");
    assert.deepEqual(f.effects, []);
    stopped.resolve(); await delivery; await f.finish();
    assert.equal(f.effects.length, 1);
    assert.equal(f.effects[0].content, message.content);
    const successor = fixture({ controls: controls({ active: [{ ...intent, agentAttemptId: "attempt-2", state: "running" }],
      interrupt: async () => assert.fail("a successor attempt cannot be stopped by the old target"),
      steer: async () => assert.fail("a successor attempt cannot receive the old target's input") }) });
    await successor.hold(); await successor.owner.deliver(redirected);
    assert.deepEqual(successor.effects, []);
    await successor.finish();
    assert.equal(successor.effects.length, 1);
  });

  await assertContractCase("FR-RUNTIME-008/UI-165: cancellation cannot race native admission while pending storage awaits", async () => {
    const recording = Promise.withResolvers(), release = Promise.withResolvers();
    let injected = 0;
    const f = fixture({ controls: controls({ steer: async () => { injected++; return true; } }),
      wrapAttention: attention => ({ recordPending: async (...args) => { const state = await attention.recordPending(...args); recording.resolve(); await release.promise; return state; },
        read: attention.read.bind(attention), consume: attention.consume.bind(attention), updateAgentInput: attention.updateAgentInput.bind(attention) }) });
    const delivery = f.owner.deliver(message);
    await recording.promise;
    await assert.rejects(f.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId, expectedVersion: 1, idempotencyKey: "cancel-1" }),
      error => error.message === "AGENT_INPUT_DELIVERY_IN_PROGRESS" && error.statusCode === 409);
    assert.equal(injected, 0);
    assert.equal((await f.read()).agentInput.state, "queued");
    release.resolve(); await delivery;
    assert.equal(injected, 1);
    assert.equal((await f.read()).agentInput.state, "delivered");
  });

  await assertContractCase("UI-165/FR-RUNTIME-008: queued cancellation is durable and an identical retry survives response loss and restart", async () => {
    const f = fixture({ events: new CancelFaultEventStore("after") });
    await f.hold(); await f.owner.deliver({ ...message, intent: undefined });
    const command = { projectId: message.projectId, sourceMessageId: message.sourceId, expectedVersion: 1, idempotencyKey: "cancel-1" };
    await assert.rejects(f.owner.cancel(command), error => error.message === "CANCEL_RESPONSE_LOST" && error.statusCode === 409);
    assert.equal((await f.read()).agentInput.state, "cancelled");
    assert.equal((await f.read()).status, "consumed");
    await f.finish();
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.skipped, [message.sourceId], "stored cancellation fences restored queue state after an unknown append outcome");
    const persistedCount = f.events.events.length;
    const replay = await f.owner.cancel(command);
    assert.deepEqual(replay, { agentId: "agent-1", version: 2, state: "cancelled" });
    const restarted = fixture({ events: f.events });
    assert.deepEqual(await restarted.owner.cancel(command), replay);
    await restarted.owner.deliver({ ...message, intent: undefined });
    assert.deepEqual(restarted.effects, []);
    assert.equal(f.events.events.length, persistedCount);
    await assert.rejects(restarted.owner.cancel({ ...command, expectedVersion: 2 }), /AGENT_INPUT_IDEMPOTENCY_CONFLICT/u);
    await assert.rejects(restarted.owner.cancel({ ...command, idempotencyKey: "different-command" }), /AGENT_INPUT_VERSION_CONFLICT/u);
    await assert.rejects(restarted.owner.cancel({ ...command, projectId: "other-project" }), error => error.message === "AGENT_INPUT_NOT_FOUND" && error.statusCode === 404);
    await assert.rejects(fixture({ events: f.events, tenantId: "other-tenant" }).owner.cancel(command), error => error.message === "AGENT_INPUT_NOT_FOUND" && error.statusCode === 404);
  });

  await assertContractCase("FR-RUNTIME-008/UI-165: a failed cancellation save restores the queued message and preserves subsequent input", async () => {
    const f = fixture({ events: new CancelFaultEventStore("before") });
    await f.hold(); await f.owner.deliver({ ...message, intent: undefined });
    await assert.rejects(f.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId, expectedVersion: 1, idempotencyKey: "cancel-1" }), /CANCEL_STORAGE_UNAVAILABLE/u);
    assert.equal((await f.read()).agentInput.state, "queued");
    assert.equal((await f.read()).status, "pending");
    await f.owner.deliver({ ...message, sourceId: "message-2", content: "Next instruction", intent: undefined });
    await f.finish();
    assert.deepEqual(f.effects.map(({ sourceMessageId }) => sourceMessageId), ["message-1", "message-2"]);
    assert.equal((await f.read()).agentInput.state, "delivered");
    assert.equal((await f.read("message-2")).agentInput.state, "delivered");
  });

  await assertContractCase("FR-RUNTIME-008: queue cancellation reserves before append, rejects running input, and version conflicts do not discard messages", async () => {
    const storage = Promise.withResolvers(), saving = Promise.withResolvers(), execution = Promise.withResolvers(), started = Promise.withResolvers();
    const queued = new ManagerTurnOwner({ tenantId: "tenant-1", now: () => now, attention: {}, execute: async () => { started.resolve(); await execution.promise; } });
    queued.queue({ projectId: "project-1", sourceMessageId: "queued-source", trigger: "humanMessage", content: "Saved instruction" });
    const pending = queued.pending();
    const cancelled = queued.cancelQueued("project-1", "queued-source", async () => { saving.resolve(); return storage.promise; });
    await saving.promise;
    storage.resolve("saved-cancellation");
    assert.equal(await cancelled, "saved-cancellation");
    await Promise.all(pending);
    assert.equal(queued.busy("project-1"), false);
    queued.queue({ projectId: "project-1", sourceMessageId: "active-source", trigger: "humanMessage", content: "Active instruction" });
    await started.promise;
    await assert.rejects(queued.cancelQueued("project-1", "active-source", async () => assert.fail("running cancellation cannot append")), /AGENT_INPUT_ALREADY_RUNNING/u);
    execution.resolve(); await Promise.all(queued.pending());
    const f = fixture(); await f.hold(); await f.owner.deliver({ ...message, intent: undefined });
    await assert.rejects(f.owner.cancel({ projectId: message.projectId, sourceMessageId: message.sourceId, expectedVersion: 7, idempotencyKey: "stale-version" }), /AGENT_INPUT_VERSION_CONFLICT/u);
    await f.finish();
    assert.equal(f.effects.length, 1, "failed optimistic cancellation cannot discard queued input");
  });

  await assertContractCase("FR-RUNTIME-008: competing cancellation commands commit once and retain payload-sensitive receipts", async () => {
    const f = fixture(); await f.hold(); await f.owner.deliver({ ...message, intent: undefined });
    const input = { sourceId: message.sourceId, expectedVersion: 1, state: "cancelled", idempotencyKey: "first-cancel" };
    const authority = f.authority(message.projectId, message.sourceId);
    const raced = await Promise.allSettled([f.attention.updateAgentInput(input, authority),
      f.attention.updateAgentInput({ ...input, idempotencyKey: "second-cancel" }, authority)]);
    assert.equal(raced.filter(({ status }) => status === "fulfilled").length, 1);
    assert.equal(raced.find(({ status }) => status === "rejected").reason.message, "AGENT_INPUT_VERSION_CONFLICT");
    assert.equal((await f.read()).agentInput.version, 2);
    assert.equal(f.events.events.filter(event => event.payload.snapshot.agentInput?.state === "cancelled").length, 1);
    const before = f.events.events.length;
    await f.attention.updateAgentInput(input, authority);
    assert.equal(f.events.events.length, before);
    await assert.rejects(f.attention.updateAgentInput({ ...input, state: "delivered" }, authority), /AGENT_INPUT_IDEMPOTENCY_CONFLICT/u);
    await f.finish(); assert.deepEqual(f.effects, []);
  });

  await assertContractCase("FR-RUNTIME-008: a joined cancellation reserves the queue again after the preceding save fails", async () => {
    for (const latestOutcome of ["saved", "failed"]) {
      const firstSave = Promise.withResolvers(), nextSave = Promise.withResolvers(), nextSaving = Promise.withResolvers(), effects = [];
      const queue = new ManagerTurnOwner({ tenantId: "tenant-1", now: () => now, attention: {}, execute: async input => { effects.push(input.sourceMessageId); } });
      queue.queue({ projectId: "project-1", sourceMessageId: "queued-source", trigger: "humanMessage", content: "Instruction" });
      const pending = queue.pending();
      const first = queue.cancelQueued("project-1", "queued-source", () => firstSave.promise);
      const rejected = assert.rejects(first, /CANCEL_STORAGE_UNAVAILABLE/u);
      const next = queue.cancelQueued("project-1", "queued-source", async () => { nextSaving.resolve(); return nextSave.promise; });
      firstSave.reject(new Error("CANCEL_STORAGE_UNAVAILABLE"));
      await rejected; await nextSaving.promise;
      // Yield one event-loop boundary while the replacement append stays deliberately pending.
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(effects, [], "a replacement cancellation append must reserve the queue before a restored input can start");
      if (latestOutcome === "saved") {
        nextSave.resolve("cancelled"); assert.equal(await next, "cancelled");
      } else {
        const nextRejected = assert.rejects(next, /CANCEL_STORAGE_UNAVAILABLE/u);
        nextSave.reject(new Error("CANCEL_STORAGE_UNAVAILABLE")); await nextRejected;
      }
      await Promise.all(pending);
      assert.deepEqual(effects, latestOutcome === "saved" ? [] : ["queued-source"], "only the latest failed save restores the instruction");
    }
  });
}
