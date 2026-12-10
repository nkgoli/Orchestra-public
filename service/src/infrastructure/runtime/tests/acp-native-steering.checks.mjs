/** Checks native input delivery without creating another execution owner or replaying uncertain effects. */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { FakeAcpRuntimeHostClient, FakeAgentTaskEvidenceCollector, agentTaskManifest } from "../../../../../testkit/src/index.mjs";
import { AcpAgentBackend, AgentBackendPersistentSessionFactory, CompositeAgentBackend } from "../../../../dist/infrastructure/runtime/index.js";
import { AcpRuntimeHostClientError } from "../../../../dist/infrastructure/runtime/acp-runtime-host-client.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const observedAt = "2026-10-02T20:00:00.000Z";
const capability = {
  capabilityId: "acp:claude", backendId: "acp-runtime",
  runtime: { family: "externalHarness", runtimeId: "claude", version: "0.81.2" },
  modelId: null, observedAt, contextWindowTokens: null, tools: ["workspace"],
  permissions: ["workspaceRead", "workspaceWrite", "processExecute"], approvalModes: ["never"],
  workspace: { access: "readWrite", isolatedWorktree: true },
  supports: { send: true, cancel: true, resume: false, toolEvents: true, approvals: false, usage: true, artifacts: false },
  readiness: "ready", quality: "experimental",
};

/** Make a controlled promise; tests settle transport independently of native observations. */
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

/** Supply exact execution coordinates and separately attributed steering input. */
function records() {
  return {
    request: {
      requestId: "request-1", idempotencyKey: "start-1", capabilityId: capability.capabilityId,
      binding: { tenantId: "tenant-1", projectId: "project-1", taskId: "task-1", attemptId: "attempt-1", workReceiptId: "work-1" },
      receipt: { contextReceiptId: "context-1", correlationId: "correlation-1", causationId: "work-event-1" },
      manifest: agentTaskManifest({ contextReceiptId: "context-1" }), instruction: "Complete the bounded Task.", instructionDigest: "sha256:instruction-1",
    },
    input: {
      inputId: "input-1", idempotencyKey: "steer-1", kind: "steer",
      receipt: { contextReceiptId: "context-2", correlationId: "correlation-1", causationId: "input-event-1" },
      content: "Use the updated instruction.", contentDigest: "sha256:input-1",
    },
  };
}

/** Build a local fake transport with explicit lifecycle barriers and no provider process. */
function fixture(t, options = {}) {
  const { request, input } = records();
  let sessionKey, session, nextId = 0;
  const usage = [], events = [], waiters = [];
  const evidence = new FakeAgentTaskEvidenceCollector();
  const client = new FakeAcpRuntimeHostClient(async ({ method, params }) => {
    if (method === "execution.bind") return { bound: true };
    if (method === "execution.input") return { accepted: true };
    if (method === "execution.restore") return { request, ...options.restore };
    if (method === "session.start") {
      sessionKey = params.sessionKey;
      return { sessionKey, backend: "acpx", features: { nativeSteering: options.nativeSteering !== false } };
    }
    if (method === "turn.start" || method === "turn.attach") {
      return await options.start?.(params, api) ?? { requestId: params.requestId, status: "accepted" };
    }
    if (method === "turn.steer") return await options.steer?.(params, api) ?? {
      requestId: params.requestId, status: "injected", activeRequestId: "request-1",
    };
    if (method === "turn.cancel") return { sessionKey, cancelled: true };
    if (method === "session.close") return { sessionKey, closed: true };
    throw new Error(`Unexpected fake method ${method}`);
  });
  client.reconnectable = true;
  const backend = new AcpAgentBackend({ client, agent: "claude", evidenceCollector: evidence,
    discovery: { async health() { return { backendId: "acp-runtime", status: "ready", checkedAt: observedAt }; },
      async capabilities() { return [structuredClone(capability)]; } },
    clock: { now: () => observedAt }, ids: { nextId: () => `event-${++nextId}` },
    onUsage: (value) => usage.push(value),
  });
  let drained;
  /** Record the neutral stream, resolving predicates when their observation arrives. */
  function watch() {
    drained = (async () => {
      for await (const event of backend.events(session.sessionId)) {
        events.push(event);
        for (const waiter of waiters.slice()) if (waiter.predicate(event)) {
          waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(event);
        }
      }
      return events;
    })();
  }
  const api = { backend, client, request, input, evidence, usage, events,
    async start() { session = await backend.start(request); watch(); return session; },
    async recover() { const restored = await backend.recover(request.binding, request.requestId); session = restored.session; watch(); return session; },
    event(requestId, event, metadata = {}) { client.emit({ kind: "event", payload: { kind: "turn.event", sessionKey, requestId, event, ...metadata } }); },
    finish(requestId = request.requestId) { client.emit({ kind: "event", payload: { kind: "turn.result", sessionKey, requestId, result: { status: "completed" } } }); },
    wait(predicate) {
      const prior = events.find(predicate);
      return prior === undefined ? new Promise((resolve) => waiters.push({ predicate, resolve })) : Promise.resolve(prior);
    },
    async completed() { await api.wait((event) => event.type === "TaskCompleted"); return drained; },
  };
  t.after(async () => { if (session !== undefined) await backend.close(session.sessionId); await client.close(); await drained; });
  return api;
}

/** Exercise delivery receipts, exact deduplication, restored state and completion races. */
export async function verifyContract() {
  await assertContractCase("ADR-341/FR-RUNTIME-008/FR-COST-003: retained usage identity survives reconnect and remains scoped to its original execution", { timeout: 3_000 }, async (t) => {
    const captures = [];
    for (const mode of ["live", "recovered", "newAttempt"]) {
      const f = fixture(t);
      if (mode === "newAttempt") {
        f.request.binding.attemptId = "attempt-2";
        f.request.manifest.workspace.attemptId = "attempt-2";
      }
      if (mode === "recovered") await f.recover();
      else await f.start();
      f.event("request-1", { type: "status", tag: "usage_update", used: 38, size: 32768,
        breakdown: { inputTokens: 31, outputTokens: 7, cachedReadTokens: 200 } },
      { runtimeSequence: 41, observedAt, ...(mode === "recovered" ? { replayed: true } : {}) });
      await f.wait((event) => event.type === "UsageReported");
      f.finish();
      await f.completed();
      assert.equal(f.usage.length, 1);
      assert.equal(f.usage[0].turnId, f.request.requestId);
      assert.deepEqual(f.usage[0].binding, f.request.binding);
      assert.match(f.usage[0].eventId, /^acp-usage:[a-f0-9]{64}$/u);
      captures.push(f.usage[0]);
    }
    assert.equal(captures[0].eventId, captures[1].eventId, "the retained observation must use the same durable usage key");
    assert.notEqual(captures[0].eventId, captures[2].eventId, "the same native sequence in another attempt is distinct spending");
    const uncursored = fixture(t);
    await uncursored.start();
    for (const tokens of [31, 32]) uncursored.event("request-1", { type: "status", tag: "usage_update",
      breakdown: { inputTokens: tokens, outputTokens: 7 } });
    await uncursored.wait((event) => event.type === "UsageReported" && event.inputTokens === 32);
    uncursored.finish();
    await uncursored.completed();
    assert.equal(uncursored.usage.length, 2);
    assert.equal(uncursored.usage.every((usage) => usage.eventId === undefined), true,
      "without a retained native cursor each usage increment keeps its independent capture identity");
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-003/008: early native injection keeps original output, usage and terminal attribution", { timeout: 3_000 }, async (t) => {
    const reply = deferred(), entered = deferred();
    const f = fixture(t, { steer: async (params, api) => {
      entered.resolve();
      api.event(params.requestId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "wrong-owner" });
      api.event(params.requestId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "request-1" });
      return reply.promise;
    } });
    const session = await f.start();
    const delivery = f.backend.trySteer(session.sessionId, f.input);
    await entered.promise;
    f.event("request-1", { type: "text_delta", stream: "output", messageId: "answer-1", text: "Completed." });
    f.event("request-1", { type: "status", tag: "usage_update", used: 38, size: 32768, breakdown: { inputTokens: 31, outputTokens: 7 } });
    f.finish();
    await f.wait((event) => event.type === "UsageReported");
    await setImmediate();
    assert.equal(f.evidence.calls.length, 0, "native receipt pending must hold original completion");
    reply.resolve({ requestId: f.input.inputId, status: "injected", activeRequestId: "request-1" });
    assert.equal(await delivery, true);
    const events = await f.completed();
    const delivered = events.filter((event) => event.type === "InputDelivered");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].inputId, f.input.inputId);
    assert.equal(delivered[0].receipt.contextReceiptId, f.input.receipt.contextReceiptId);
    for (const event of events.filter((value) => ["MessageDelta", "UsageReported", "TaskCompleted"].includes(value.type))) {
      assert.equal(event.receipt.contextReceiptId, f.request.receipt.contextReceiptId);
      if (event.type !== "TaskCompleted") assert.equal(event.inputId, f.request.requestId);
    }
    assert.equal(f.usage[0].turnId, f.request.requestId);
    assert.equal(f.evidence.calls.length, 1);
    assert.equal(events.filter((event) => event.type === "TaskCompleted").length, 1);
    assert.equal(f.client.requests.filter((call) => call.method === "turn.start").length, 1);
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-003: auto checkpoint steering drains early delivery and resumes original completion", { timeout: 3_000 }, async (t) => {
    const f = fixture(t, { start: async (params, api) => {
      if (params.requestId === "request-1") return { requestId: params.requestId, status: "accepted" };
      api.event(params.requestId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "request-1" });
      api.finish();
      await setImmediate();
      return { requestId: params.requestId, status: "accepted", delivery: "steered", activeRequestId: "request-1" };
    } });
    const session = await f.start();
    await f.backend.send(session.sessionId, f.input);
    const events = await f.completed();
    assert.equal(events.filter((event) => event.type === "InputDelivered" && event.inputId === f.input.inputId).length, 1);
    assert.equal(events.at(-1).receipt.contextReceiptId, f.request.receipt.contextReceiptId);
    assert.equal(f.evidence.calls.length, 1);
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-008: definite promptRequired withdraws reservation without stranding original completion", { timeout: 3_000 }, async (t) => {
    const f = fixture(t, { steer: async (params) => ({ requestId: params.requestId, status: "promptRequired" }) });
    const session = await f.start();
    assert.equal(await f.backend.trySteer(session.sessionId, f.input), false);
    assert.equal(await f.backend.trySteer(session.sessionId, f.input), false);
    f.finish();
    const events = await f.completed();
    assert.equal(events.filter((event) => event.type === "InputDelivered").length, 0);
    assert.equal(events.at(-1).receipt.contextReceiptId, f.request.receipt.contextReceiptId);
    assert.equal(f.client.requests.filter((call) => call.method === "turn.steer").length, 1);
    assert.equal(f.evidence.calls.length, 1);
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-005/008: unknown native outcome never replays or creates an unhandled rejection", { timeout: 3_000 }, async (t) => {
    const unhandled = [];
    const listener = (error) => unhandled.push(error);
    process.on("unhandledRejection", listener);
    t.after(() => process.off("unhandledRejection", listener));
    const failure = new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
    const f = fixture(t, { steer: async () => { throw failure; } });
    const session = await f.start();
    const uncertain = (error) => error.reasonCode === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN";
    await assert.rejects(f.backend.trySteer(session.sessionId, f.input), uncertain);
    await assert.rejects(f.backend.trySteer(session.sessionId, f.input), uncertain);
    await assert.rejects(f.backend.send(session.sessionId, f.input), uncertain);
    await assert.rejects(f.backend.trySteer(session.sessionId, { ...f.input, content: "Changed." }), (error) => error.code === "INVALID_REQUEST");
    await setImmediate();
    assert.deepEqual(unhandled, []);
    assert.equal(f.client.requests.filter((call) => call.method === "execution.input").length, 1);
    assert.equal(f.client.requests.filter((call) => call.method === "turn.steer").length, 1);
    assert.equal(f.client.requests.filter((call) => call.method === "turn.start").length, 1);
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-008/009: injected duplicates validate fingerprint and exact active owner", { timeout: 3_000 }, async (t) => {
    const f = fixture(t);
    const session = await f.start();
    assert.equal(await f.backend.trySteer(session.sessionId, f.input), true);
    assert.equal(await f.backend.trySteer(session.sessionId, structuredClone(f.input)), true);
    await assert.rejects(f.backend.trySteer(session.sessionId, { ...f.input, contentDigest: "sha256:changed" }), (error) => error.code === "INVALID_REQUEST");
    f.finish(); await f.completed();
    assert.equal(await f.backend.trySteer(session.sessionId, f.input), true, "terminal retries retain known delivery");
    assert.equal(f.client.requests.filter((call) => call.method === "turn.steer").length, 1);
    const wrong = fixture(t, { steer: async (params) => ({ requestId: params.requestId, status: "injected", activeRequestId: "different-run" }) });
    const wrongSession = await wrong.start();
    await assert.rejects(wrong.backend.trySteer(wrongSession.sessionId, wrong.input), (error) => error.reasonCode === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
    assert.equal(wrong.client.requests.filter((call) => call.method === "turn.start").length, 1);
  });

  await assertContractCase("ADR-341/FR-RUNTIME-005/008: retained injection acknowledgement repairs a lost steering reply without replay", { timeout: 3_000 }, async (t) => {
    for (const [outcome, early] of [["lost", true], ["lost", false], ["malformed", true], ["malformed", false], ["promptRequired", true]]) {
      const failure = new AcpRuntimeHostClientError("TRANSPORT_FAILURE", false, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
      const f = fixture(t, { steer: async (params, api) => {
        if (early) api.event(params.requestId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "request-1" });
        await setImmediate();
        if (outcome === "malformed") return { requestId: params.requestId, status: "injected", activeRequestId: "different-run" };
        if (outcome === "promptRequired") return { requestId: params.requestId, status: "promptRequired" };
        throw failure;
      } });
      const session = await f.start();
      const injection = f.backend.trySteer(session.sessionId, f.input);
      if (early) assert.equal(await injection, true, "authenticated injection proof settles a failed command reply");
      else {
        await assert.rejects(injection, (error) => outcome === "lost" ? error === failure : error.reasonCode === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
        f.finish();
        f.event(f.input.inputId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "wrong-owner" });
        await setImmediate();
        assert.equal(f.evidence.calls.length, 0, "an unrelated execution acknowledgement cannot settle the reservation");
        f.event(f.input.inputId, { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "request-1" });
      }
      await f.wait((event) => event.type === "InputDelivered");
      assert.equal(await f.backend.trySteer(session.sessionId, structuredClone(f.input)), true);
      if (early) f.finish();
      const events = await f.completed();
      assert.equal(events.filter((event) => event.type === "InputDelivered").length, 1);
      assert.equal(events.filter((event) => event.type === "TaskCompleted").length, 1);
      assert.deepEqual(events.at(-1).receipt, f.request.receipt);
      assert.equal(f.evidence.calls.length, 1);
      assert.equal(f.client.requests.filter((call) => call.method === "turn.steer").length, 1);
      assert.equal(f.client.requests.filter((call) => call.method === "turn.start").length, 1);
    }
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-005/008: restored delivered inputs deduplicate while queued or uncertain inputs refuse native replay", { timeout: 3_000 }, async (t) => {
    for (const delivered of [true, false]) {
      const { input } = records();
      const f = fixture(t, { restore: delivered ? { deliveredInputs: [input] } : { pendingInputs: [input] } });
      const session = await f.recover();
      if (delivered) {
        const proof = await f.wait((event) => event.type === "InputDelivered");
        assert.equal(proof.inputId, input.inputId);
        assert.equal(proof.delivery, "steered");
        assert.deepEqual(proof.binding, f.request.binding);
        assert.deepEqual(proof.receipt, input.receipt);
        assert.equal(await f.backend.trySteer(session.sessionId, input), true);
      }
      else await assert.rejects(f.backend.trySteer(session.sessionId, input), (error) => error.reasonCode === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
      await assert.rejects(f.backend.trySteer(session.sessionId, { ...input, content: "Different input." }), (error) => error.code === "INVALID_REQUEST");
      assert.equal(f.client.requests.filter((call) => call.method === "turn.steer" || call.method === "turn.start").length, 0);
      assert.deepEqual(f.client.requests.filter((call) => call.method === "turn.attach").map((call) => call.params.requestId), delivered ? ["request-1"] : ["request-1", "input-1"]);
      if (delivered) {
        f.finish();
        const restoredEvents = await f.completed();
        assert.equal(restoredEvents.filter((event) => event.type === "InputDelivered").length, 1);
        const terminal = restoredEvents.find((event) => event.type === "TaskCompleted");
        assert.deepEqual(terminal.binding, f.request.binding);
        assert.deepEqual(terminal.receipt, f.request.receipt);
      }
    }
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-009: composite forwards native steering only to the existing exact route", { timeout: 3_000 }, async (t) => {
    const f = fixture(t);
    const composite = new CompositeAgentBackend({ backendId: "acp-runtime", routes: [f.backend] });
    const session = await composite.start(f.request);
    assert.equal(composite.inputDeliveryMode(session.sessionId), "explicit", "modern ACP retains exact prompt delivery proof through the composite");
    assert.equal(await composite.trySteer(session.sessionId, f.input), true);
    await assert.rejects(composite.trySteer("unknown-session", f.input), (error) => error.code === "SESSION_NOT_FOUND");
    await composite.close(session.sessionId);
    assert.equal(f.client.requests.filter((call) => call.method === "session.start").length, 1);
    assert.equal(f.client.requests.filter((call) => call.method === "turn.steer").length, 1);
  });

  await assertContractCase("P10NATIVESTEER-01/FR-RUNTIME-003/008: persistent recovery projects each retained source delivery without changing output or usage", { timeout: 3_000 }, async (t) => {
    for (const projectionFailure of [false, true]) {
      const { request, input } = records();
      request.receipt.causationId = "original-source";
      const deliveries = [], starts = [], sends = [];
      const retainedSession = { sessionId: "retained-native-session", backendId: "acp-runtime", capabilityId: capability.capabilityId,
        binding: request.binding, initialReceipt: request.receipt, lifecycle: "active" };
      const backend = {
        async capabilities() { return [structuredClone(capability)]; },
        async recover() { return { session: retainedSession, request }; },
        async start(value) { starts.push(value); throw new Error("Recovery must not submit a new prompt"); },
        async send(...value) { sends.push(value); },
        async cancel() {}, async close() {},
        async *events() {
          let sequence = 0;
          const envelope = (event) => ({ schemaVersion: "orchestra.agent-backend.v1", backendId: "acp-runtime",
            sessionId: retainedSession.sessionId, observedAt, binding: request.binding, receipt: request.receipt,
            eventId: `retained-event-${++sequence}`, sequence, ...event });
          const delivery = { type: "InputDelivered", inputId: input.inputId, delivery: "steered", receipt: input.receipt, replayed: true };
          yield envelope(delivery);
          if (projectionFailure) yield envelope(delivery);
          yield envelope({ type: "InputDelivered", inputId: request.requestId, delivery: "prompt" });
          yield envelope({ type: "MessageDelta", inputId: request.requestId, messageId: "answer-1", text: "Completed.", provisional: true });
          yield envelope({ type: "UsageReported", inputId: request.requestId, inputTokens: 31, outputTokens: 7, cacheReadTokens: 0 });
          yield envelope({ type: "TaskCompleted", inputId: request.requestId, summaryCode: "completed", result: {} });
        },
      };
      const persistent = new AgentBackendPersistentSessionFactory({ backendId: "acp-runtime", backend }).open({
        profile: { runtimeKind: "claude-code-cli", program: "claude", target: { runtimeKind: "claude-code-cli", packageOrBinaryVersion: "test",
          configurationDigest: "test", configuredModel: "user-configured" } },
        cwd: "C:\\workspace", env: {}, role: "manager", sandbox: "read-only", executionBackendId: "acp-runtime",
        authority: { ...request.binding, correlationId: request.receipt.correlationId, logicalAgentId: "agent-1" },
      });
      t.after(() => persistent.close());
      const completion = await persistent.runTurn({ prompt: "Continue the retained work.", clientTurnId: "retry-source",
        contextReceiptId: request.receipt.contextReceiptId, timeoutMs: 1_000,
        async onInputDelivered(sourceId, delivery, receipt) {
          deliveries.push([sourceId, delivery, receipt]);
          if (projectionFailure && deliveries.length === 1) throw new Error("Projection temporarily unavailable");
        },
      });
      assert.deepEqual(deliveries, [...(projectionFailure ? [[input.inputId, "steered", input.receipt]] : []),
        [input.inputId, "steered", input.receipt], ["original-source", "prompt", request.receipt]]);
      assert.equal(completion.finalMessage, "Completed.");
      assert.equal(completion.usage.inputTokens, 31);
      assert.equal(completion.usage.outputTokens, 7);
      assert.deepEqual(starts, []);
      assert.deepEqual(sends, []);
    }
  });
}
