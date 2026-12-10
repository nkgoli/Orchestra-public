/** FR-RUNTIME-003/008/009, NFR-REL-001: no overlapping retained-session
 * prompts, prompt admission remains responsive, and cancellation joins work. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { ConversationTurnQueue } from "../../integrations/acp/runtime-host/conversation-turn-queue.js";
import { RuntimeServiceState } from "../../integrations/acp/runtime-host/runtime-service-state.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const scheduled = [], deadlines = [], history = [], gates = new Map();
  const queue = new ConversationTurnQueue({ schedule: callback => scheduled.push(callback),
    scheduleDeadline: callback => { deadlines.push(callback); return callback; },
    clearDeadline: callback => { const index = deadlines.indexOf(callback); if (index >= 0) deadlines.splice(index, 1); } });
  let active = 0, maximum = 0;
  return { queue, scheduled, deadlines, history, gates, maximum: () => maximum,
    add(sessionKey, id) {
      const gate = deferred(); gates.set(id, gate);
      return queue.enqueue(sessionKey, {
        queued: () => history.push([id, "queued"]), started: () => history.push([id, "started"]),
        discarded: () => history.push([id, "discarded"]),
        run: async signal => {
          active++; maximum = Math.max(maximum, active);
          history.push([id, "run", signal]);
          try { return await gate.promise; } finally { active--; }
        },
      });
    },
  };
}

test("one conversation runs FIFO while other conversations remain independent", async () => {
  const f = fixture();
  assert.deepEqual(f.add("conversation", "first"), { queued: false });
  assert.deepEqual(f.add("conversation", "second"), { queued: true });
  assert.deepEqual(f.add("conversation", "third"), { queued: true });
  assert.equal(f.scheduled.length, 1);
  const first = f.scheduled.shift()();
  f.gates.get("first").resolve({ status: "completed" }); await first;
  assert.equal(f.scheduled.length, 1);
  const second = f.scheduled.shift()();
  f.gates.get("second").resolve({ status: "completed" }); await second;
  const third = f.scheduled.shift()();
  f.gates.get("third").resolve({ status: "completed" }); await third;
  assert.deepEqual(f.history.filter(item => item[1] === "started").map(item => item[0]), ["first", "second", "third"]);
  assert.equal(f.maximum(), 1);

  f.add("left", "left"); f.add("right", "right");
  const left = f.scheduled.shift()(), right = f.scheduled.shift()();
  assert.equal(f.maximum(), 2);
  f.gates.get("left").resolve({ status: "completed" }); f.gates.get("right").resolve({ status: "completed" });
  await Promise.all([left, right]);
});

test("a failed predecessor discards its queued instructions without replaying any work", async () => {
  const f = fixture(); f.add("same", "first"); f.add("same", "queued");
  const first = f.scheduled.shift()();
  f.gates.get("first").resolve({ status: "failed" }); await first;
  assert.equal(f.scheduled.length, 0);
  assert.deepEqual(f.history.filter(item => item[1] === "discarded"), [["queued", "discarded"]]);
  assert.equal(f.history.some(item => item[0] === "queued" && item[1] === "run"), false);
});

test("cancellation acknowledgement alone cannot release the lane or discard receipts early", async () => {
  const f = fixture(); f.add("same", "first"); f.add("same", "queued");
  const first = f.scheduled.shift()();
  let settled = false;
  const cancellation = f.queue.cancel("same", async () => {}, 100).then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(f.history.find(item => item[1] === "run")[2].aborted, true);
  assert.equal(f.history.some(item => item[1] === "discarded"), false);
  assert.throws(() => f.add("same", "replacement"), /ACP_RUNTIME_CANCELLATION_PENDING/u);
  f.gates.get("first").resolve({ status: "cancelled" }); await first; await cancellation;
  assert.equal(settled, true);
  assert.deepEqual(f.history.filter(item => item[1] === "discarded"), [["queued", "discarded"]]);
  assert.deepEqual(f.add("same", "fresh"), { queued: false });
});

test("a cancellation deadline leaves the old conversation fenced until its run ends and cancellation is confirmed", async () => {
  const f = fixture(); f.add("same", "first");
  const first = f.scheduled.shift()();
  const cancellation = f.queue.cancel("same", async () => {}, 100);
  f.deadlines[0]();
  await assert.rejects(cancellation, /ACP_RUNTIME_CANCEL_OUTCOME_UNCERTAIN/u);
  assert.throws(() => f.add("same", "unsafe"), /ACP_RUNTIME_CANCELLATION_PENDING/u);
  f.gates.get("first").resolve({ status: "cancelled" }); await first;
  assert.throws(() => f.add("same", "still-fenced"), /ACP_RUNTIME_CANCELLATION_PENDING/u);
  await f.queue.cancel("same", async () => {}, 100);
  assert.deepEqual(f.add("same", "safe"), { queued: false });
});

test("cancellation before scheduled prompt preparation aborts it before submission", async () => {
  const f = fixture(); f.add("same", "first");
  const cancellation = f.queue.cancel("same", async () => {}, 100);
  const first = f.scheduled.shift()();
  assert.equal(f.history.find(item => item[1] === "run")[2].aborted, true);
  f.gates.get("first").resolve({ status: "cancelled" }); await first; await cancellation;
});

test("simultaneous Stop callers share one cancellation and cannot delete a successor lane", async () => {
  const f = fixture(); f.add("same", "first");
  const first = f.scheduled.shift()();
  const acknowledgement = deferred(); let cancellations = 0;
  const stop = () => { cancellations++; return acknowledgement.promise; };
  const a = f.queue.cancel("same", stop, 100), b = f.queue.cancel("same", stop, 100);
  assert.equal(cancellations, 1);
  f.gates.get("first").resolve({ status: "cancelled" }); await first;
  acknowledgement.resolve(); await a;
  f.add("same", "successor");
  const successor = f.scheduled.shift()();
  await b;
  assert.deepEqual(f.add("same", "tail"), { queued: true });
  assert.equal(f.scheduled.length, 0);
  assert.equal(f.maximum(), 1);
  f.gates.get("successor").resolve({ status: "failed" }); await successor;
});

test("native steering stays on the active lane, is ordered, and joins before a queued replacement", async () => {
  const f = fixture(); f.add("same", "original");
  const original = f.scheduled.shift()();
  const first = deferred(), second = deferred(), calls = [];
  const a = f.queue.trySteer("same", async signal => { calls.push(["a", signal]); return first.promise; });
  const b = f.queue.trySteer("same", async signal => { calls.push(["b", signal]); return second.promise; });
  f.add("same", "tail");
  assert.equal(f.queue.trySteer("same", () => { throw new Error("overtook tail"); }), undefined);
  await Promise.resolve();
  assert.deepEqual(calls.map(([id]) => id), ["a"]);
  const activeSignal = f.history.find(item => item[1] === "run")[2];
  assert.equal(calls[0][1], activeSignal);
  f.gates.get("original").resolve({ status: "completed" });
  await Promise.resolve();
  assert.equal(f.scheduled.length, 0, "an outstanding delivery decision retains the lane");
  first.resolve({ outcome: "injected" }); await a;
  await Promise.resolve();
  assert.deepEqual(calls.map(([id]) => id), ["a", "b"]);
  second.resolve({ outcome: "injected" }); await b; await original;
  assert.equal(f.maximum(), 1);
  assert.equal(f.scheduled.length, 1);
  const tail = f.scheduled.shift()(); f.gates.get("tail").resolve({ status: "completed" }); await tail;
});

test("an uncertain injection fences the lane and is never replayed through a queued prompt", async () => {
  const f = fixture(); f.add("same", "original");
  const original = f.scheduled.shift()();
  const delivery = f.queue.trySteer("same", async () => { throw Object.assign(new Error("uncertain"), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" }); });
  await assert.rejects(delivery, { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
  assert.throws(() => f.add("same", "replacement"), /CANCELLATION_PENDING/u);
  f.gates.get("original").resolve({ status: "completed" }); await original;
  assert.equal(f.scheduled.length, 0);
  assert.throws(() => f.add("same", "still-fenced"), /CANCELLATION_PENDING/u);
  await f.queue.cancel("same", async () => {}, 100);
  assert.deepEqual(f.add("same", "after-stop"), { queued: false });
});

/** Execute the host's production delivery functions without launching the entry
 * point, a provider, or a native child. All effects are injected fixtures. */
async function hostDeliveryFixture({ supported = true, steer = async () => ({ outcome: "injected" }),
  loadAttachments = async (_cwd, attachments) => attachments } = {}) {
  const source = await readFile(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8");
  const functions = source.slice(source.indexOf("function reserveTurn(params)"), source.indexOf("/** Forward normalized activity"));
  const f = fixture(), events = [], nativeTurns = new Map(), turns = new Map();
  const sessions = new Map([["same", { cwd: "fixture", handle: {}, features: { nativeSteering: supported } }]]);
  let nativeCalls = 0;
  const native = { requestId: "original", steer: async input => { nativeCalls++; return steer(input); } };
  const host = new Function("deps", `const {sessions,turns,nativeTurns,turnQueue,send,streamTurn,loadPromptAttachments}=deps;
    let turnOrdinal=0; const PROTOCOL_VERSION='fixture', OPEN_CODE_PROVIDERS={}, agent='claude';
    const requiredText=value=>{if(typeof value!=='string'||!value)throw codedError('INVALID_ARGUMENT');return value;};
    const codedError=code=>Object.assign(new Error(code),{code});
    const turnLimits=()=>({}), runtimeLimits=()=>({runtimeStartMs:90000});
    const rememberTurn=(key,receipt)=>turns.set(key,receipt);
    ${functions}; return {startTurn,steerTurn};`)({ sessions, turns, nativeTurns, turnQueue: f.queue,
    send: value => events.push(value), loadPromptAttachments: loadAttachments,
    streamTurn: async (_session, id, _handle, _params, signal) => {
      const gate = deferred(); f.gates.set(id, gate); nativeTurns.set("same", native);
      f.history.push([id, "run", signal]); return gate.promise;
    } });
  const params = id => ({ sessionKey: "same", requestId: id, text: "fixture input", mode: "steer" });
  await host.startTurn({ ...params("original"), mode: "prompt" });
  const original = f.scheduled.shift()();
  return { ...f, host, params, events, original, nativeCalls: () => nativeCalls };
}

test("host steering receipts are immutable, native injection is once, and original output owns the turn", async () => {
  const f = await hostDeliveryFixture(); const params = f.params("injected");
  const first = f.host.steerTurn(params), duplicate = f.host.steerTurn(params);
  assert.equal(first, duplicate);
  assert.deepEqual(await first, { requestId: "injected", status: "injected", activeRequestId: "original" });
  assert.equal(f.nativeCalls(), 1);
  assert.deepEqual(await f.host.startTurn(params), { requestId: "injected", status: "accepted", queued: false,
    delivery: "steered", activeRequestId: "original" });
  assert.equal(f.nativeCalls(), 1);
  assert.equal(f.scheduled.length, 0, "injection does not schedule a second native prompt");
  assert.deepEqual(f.events.filter(event => event.requestId === "injected").map(event => event.event),
    [{ type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "original" }]);
  assert.throws(() => f.host.steerTurn({ ...params, text: "changed" }), /TURN_CHANGED/u);
  f.gates.get("original").resolve({ status: "completed" }); await f.original;
});

test("a definite no-running native reply falls back once in original input order; unsupported routes stay FIFO", async () => {
  const decision = deferred();
  const f = await hostDeliveryFixture({ steer: () => decision.promise });
  const params = f.params("earlier");
  const steering = f.host.steerTurn(params);
  // Let the first injection enter the public operation before reserving a tail.
  for (let index = 0; index < 8 && f.nativeCalls() === 0; index++) await Promise.resolve();
  await f.host.startTurn({ ...f.params("later"), mode: "prompt" });
  decision.resolve({ outcome: "promptRequired", reason: "noRunningTurn" });
  assert.equal((await steering).status, "promptRequired");
  assert.equal((await f.host.startTurn(params)).delivery, "queued");
  assert.equal(f.nativeCalls(), 1, "definite fallback never retries native injection");
  f.gates.get("original").resolve({ status: "completed" }); await f.original;
  const earlier = f.scheduled.shift()();
  assert.ok(f.gates.has("earlier"), "earlier input retains its FIFO position while the extension replied");
  f.gates.get("earlier").resolve({ status: "completed" }); await earlier;
  const later = f.scheduled.shift()(); f.gates.get("later").resolve({ status: "completed" }); await later;
  const unsupported = await hostDeliveryFixture({ supported: false });
  assert.equal((await unsupported.host.startTurn(unsupported.params("follow-up"))).delivery, "queued");
  assert.equal(unsupported.nativeCalls(), 0);
  unsupported.gates.get("original").resolve({ status: "failed" }); await unsupported.original;
});

test("host unknown injection is retained across exact retries, never FIFO-fallback or silently replayed", async () => {
  const f = await hostDeliveryFixture({ steer: async () => { throw Object.assign(new Error("private provider text"), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" }); } });
  const params = f.params("uncertain");
  await assert.rejects(f.host.steerTurn(params), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
  await assert.rejects(f.host.startTurn(params), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
  await assert.rejects(f.host.steerTurn(params), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
  assert.equal(f.nativeCalls(), 1); assert.equal(f.scheduled.length, 0);
  f.gates.get("original").resolve({ status: "completed" }); await f.original;
});

test("ADR-341: native steering attachment preparation preserves admission order and the captured active lane", async () => {
  const preparation = deferred(), entered = deferred(), calls = [];
  const f = await hostDeliveryFixture({
    loadAttachments: async (_cwd, attachments) => {
      if (attachments?.[0] === "earlier") { entered.resolve(); await preparation.promise; }
      return attachments;
    },
    steer: async ({ text }) => { calls.push(text); return { outcome: "injected" }; },
  });
  const earlier = f.host.steerTurn({ ...f.params("earlier"), text: "earlier", attachments: ["earlier"] });
  await entered.promise;
  const later = f.host.steerTurn({ ...f.params("later"), text: "later", attachments: ["later"] });
  for (let index = 0; index < 12; index++) await Promise.resolve();
  assert.deepEqual(calls, [], "later preparation cannot overtake the reserved earlier native decision");
  await f.host.startTurn({ ...f.params("tail"), mode: "prompt" });
  f.gates.get("original").resolve({ status: "completed" });
  await Promise.resolve();
  assert.equal(f.scheduled.length, 0, "preparation must retain the original lane until the decision settles");
  preparation.resolve();
  assert.equal((await earlier).status, "injected");
  assert.equal((await later).status, "injected");
  assert.deepEqual(calls, ["earlier", "later"]);
  await f.original;
  const tail = f.scheduled.shift()(); f.gates.get("tail").resolve({ status: "completed" }); await tail;
});

test("ADR-341: native refusal concurrent with original completion queues its fallback before a later prompt", async () => {
  const decision = deferred();
  const f = await hostDeliveryFixture({ steer: () => decision.promise });
  const earlier = f.host.startTurn(f.params("earlier"));
  for (let index = 0; index < 12 && f.nativeCalls() === 0; index++) await Promise.resolve();
  assert.equal(f.nativeCalls(), 1);
  await f.host.startTurn({ ...f.params("later"), mode: "prompt" });
  f.gates.get("original").resolve({ status: "completed" });
  for (let index = 0; index < 12; index++) await Promise.resolve();
  assert.equal(f.scheduled.length, 0);
  decision.resolve({ outcome: "promptRequired", reason: "noRunningTurn" });
  assert.equal((await earlier).delivery, "queued");
  await f.original;
  const first = f.scheduled.shift()();
  assert.ok(f.gates.has("earlier"), "the native refusal must reserve fallback before terminal lane release");
  f.gates.get("earlier").resolve({ status: "completed" }); await first;
  const later = f.scheduled.shift()(); f.gates.get("later").resolve({ status: "completed" }); await later;
});

test("ADR-341: a definite local steering preparation failure does not poison the active lane or later valid input", async () => {
  const f = await hostDeliveryFixture({ loadAttachments: async (_cwd, attachments) => {
    if (attachments?.[0] === "unavailable") throw Object.assign(new Error("attachment unavailable"), { code: "ACP_RUNTIME_IMAGE_INPUT_INVALID" });
    return attachments;
  } });
  const invalid = { ...f.params("invalid"), attachments: ["unavailable"] };
  await assert.rejects(f.host.steerTurn(invalid), { code: "ACP_RUNTIME_IMAGE_INPUT_INVALID" });
  assert.equal((await f.host.steerTurn(f.params("valid"))).status, "injected");
  assert.equal(f.nativeCalls(), 1, "local preparation never submitted invalid input");
  assert.equal((await f.host.startTurn({ ...f.params("tail"), mode: "prompt" })).delivery, "queued");
  f.gates.get("original").resolve({ status: "completed" }); await f.original;
  const tail = f.scheduled.shift()(); f.gates.get("tail").resolve({ status: "completed" }); await tail;
});

test("ADR-341: a rejected queued notification never leaves a ghost native prompt", async () => {
  const f = fixture(); f.add("same", "original");
  const original = f.scheduled.shift()();
  assert.throws(() => f.queue.enqueue("same", { queued: () => { throw new Error("notification failed"); },
    run: () => { throw new Error("rejected input must not execute"); } }), /notification failed/u);
  f.gates.get("original").resolve({ status: "completed" }); await original;
  assert.equal(f.scheduled.length, 0);
});

test("ADR-341: failing failure and discard callbacks cannot strand queue settlement or hide later discards", async () => {
  for (const failureNotification of [false, true]) {
    const scheduled = [], gate = deferred(), history = [];
    const queue = new ConversationTurnQueue({ schedule: callback => scheduled.push(callback) });
    queue.enqueue("same", { run: async () => {
      await gate.promise;
      if (failureNotification) throw new Error("native failure");
      return { status: "cancelled" };
    }, failed: () => { history.push("failed"); throw new Error("failure observer failed"); } });
    queue.enqueue("same", { run: () => { throw new Error("discarded input executed"); },
      discarded: () => { history.push("first discard"); throw new Error("discard observer failed"); } });
    queue.enqueue("same", { run: () => { throw new Error("discarded input executed"); },
      discarded: () => history.push("second discard") });
    const original = scheduled.shift()();
    const stop = queue.cancel("same", async () => {}, 1_000);
    gate.resolve();
    await assert.doesNotReject(original);
    await stop;
    assert.deepEqual(history, [...(failureNotification ? ["failed"] : []), "first discard", "second discard"]);
    assert.deepEqual(queue.enqueue("same", { run: async () => ({ status: "completed" }) }), { queued: false });
    await scheduled.shift()();
  }
});

test("delivered native inputs retain receipt and reconnect dedup without changing execution ownership or counters", () => {
  const state = new RuntimeServiceState({ binding: { id: "agent" }, now: () => 0, newId: () => "lease" });
  state.attach("controller-a");
  state.bindExecution({ requestId: "original", binding: { id: "agent" }, receipt: { correlationId: "journey" } });
  const original = { sessionKey: "s", requestId: "original" };
  state.admitTurn(original); state.acceptTurn(original); state.startTurn(original);
  const input = { inputId: "steered", receipt: { correlationId: "journey" }, text: "retained input" };
  state.bindInput(input);
  const params = { sessionKey: "s", requestId: "steered" };
  state.admitTurn(params, { nativeOnly: true });
  state.observe({ kind: "turn.event", ...params, event: { type: "status", tag: "input_delivered", delivery: "steered", activeRequestId: "original" } });
  // Event proof may arrive before the response and survive controller replacement.
  state.attach("controller-b");
  assert.equal(state.activeTurnKey(), "s\0original");
  assert.equal(state.providerConsumptionKey(), "original");
  assert.equal(state.isActiveTurn(params), false);
  assert.deepEqual(state.restoreExecution({ id: "agent" }).pendingInputs, []);
  assert.deepEqual(state.restoreExecution({ id: "agent" }).deliveredInputs, [input]);
  assert.deepEqual(state.attachTurn(params), { requestId: "steered", status: "accepted", delivery: "steered", activeRequestId: "original" });
  state.acceptSteering(params, { status: "injected", activeRequestId: "original" });
  state.bindInput(input);
  assert.deepEqual(state.restoreExecution({ id: "agent" }).pendingInputs, []);
  state.observe({ kind: "turn.result", ...original, result: { status: "completed" } });
  assert.equal(state.restoreExecution({ id: "agent" }).finished, true);
  assert.equal(state.activeTurnKey(), undefined);
  assert.equal(state.providerConsumptionKey(), "original");
  assert.throws(() => state.deliverSteeredInput(params, "another-turn"), /STEERING_BINDING_INVALID/u);
});

test("native promptRequired permits exact FIFO fallback while an unknown steering outcome does not", () => {
  const state = new RuntimeServiceState({ binding: {}, now: () => 0, newId: () => "lease" });
  const original = { sessionKey: "s", requestId: "original" }, input = { sessionKey: "s", requestId: "input" };
  state.admitTurn(original); state.acceptTurn(original); state.startTurn(original);
  state.admitTurn(input, { nativeOnly: true }); state.acceptSteering(input, { status: "promptRequired" });
  assert.equal(state.admitTurn(input), true);
  state.acceptTurn(input, { queued: true, delivery: "queued" });
  assert.equal(state.activeTurnKey(), "s\0original");
  const unknown = { sessionKey: "s", requestId: "unknown" };
  state.admitTurn(unknown, { nativeOnly: true });
  assert.throws(() => state.acceptSteering(unknown, { status: "startedNewTurn" }), /STEER_OUTCOME_UNCERTAIN/u);
  assert.equal(state.admitTurn(unknown), false);
  assert.throws(() => state.attachTurn(unknown), /TURN_OUTCOME_UNCERTAIN/u);
});
