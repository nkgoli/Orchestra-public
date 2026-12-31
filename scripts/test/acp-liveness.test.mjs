/** FR-RUNTIME-008/009: model silence and compaction stalls cannot strand a waiter. */
import assert from "node:assert/strict";
import test from "node:test";
import { ActivityDeadline, ModelStreamActivity } from "../../integrations/acp/runtime-host/activity-deadline.js";
import { AcpModelIdle, portableModelIdleApplies } from "../../integrations/acp/runtime-host/acp-model-idle.js";
import { runtimeLimits } from "../../integrations/acp/runtime-host/runtime-limits.js";
import { fakeDeadlineClock } from "../../testkit/src/fake-command-process.mjs";
import { RuntimeServiceState } from "../../integrations/acp/runtime-host/runtime-service-state.js";
import { turnTimingReport } from "../turn-timing.mjs";

test("FR-RUNTIME-008: terminal timings count concurrent waits once and mark unobserved gaps as quiet", async () => {
  let now = 0;
  const state = new RuntimeServiceState({ binding: {}, now: () => now, timingNow: () => now });
  const identity = { sessionKey: "session", requestId: "request" };
  const send = event => state.observe({ kind: "turn.event", ...identity, event });
  const sample = stream => send({ type: "text_delta", text: "sensitive-content", stream });
  const tool = (toolCallId, status) => send({ type: "tool_call", toolCallId, status });
  const permission = status => state.observePrivateActivity({ ...identity,
    activity: { type: "tool_call", toolCallId: "permission:secret", status } });
  state.admitTurn(identity);
  now = 500; send({ type: "status", tag: "turn_started" });
  now = 600; sample("thought");
  now = 700; sample("thought");
  now = 3_700; sample("thought"); // A multi-second gap is not evidence of reasoning.
  now = 3_800; sample("output");
  now = 3_900; sample("output");
  now = 4_000; tool("A", "pending");
  now = 4_050; tool("A", "in_progress");
  now = 4_100; tool("B", "pending");
  now = 4_200; permission("pending");
  now = 4_300; tool("A", "completed");
  now = 4_800; permission("completed");
  now = 4_900; tool("B", "failed");
  now = 5_000;
  const terminal = state.observe({ kind: "turn.failure", ...identity, code: "MODEL_IDLE_TIMEOUT" });
  const { toolActivity, ...legacy } = terminal.turnTiming;
  assert.equal(toolActivity.foregroundMs, 300);
  assert.equal(toolActivity.parallelMs, 100);
  assert.equal(toolActivity.peakTools, 2);
  assert.deepEqual(legacy, {
    durationMs: 4_500, outputMs: 100, reasoningMs: 100, toolWaitMs: 300, permissionWaitMs: 600, quietMs: 3_400,
    tools: 2, permissions: 1, outputEvents: 2, reasoningEvents: 3, firstOutputMs: 3_300, firstToolMs: 3_500, firstActivityMs: 100,
  });
  assert.equal(JSON.stringify(state.events(0)).includes("permission:secret"), false);
  assert.equal(terminal.payload.turnTiming, undefined);
  assert.equal(state.observe({ kind: "turn.result", ...identity }).turnTiming, undefined, "late result cannot add a sample");
  const record = { code: "ACP_TURN_TIMING", diagnosticId: "private", durationMs: 4500, counters: terminal.turnTiming };
  const report = await turnTimingReport([record, record, { ...record, diagnosticId: "bad", durationMs: 1 }]);
  assert.equal(report.turns, 1);
  assert.equal(report.totals.quietMs, 3400);
  assert.equal(report.firstOutputMs.median, 3300);
  assert.equal(JSON.stringify(report).includes("private"), false);
  assert.equal((await turnTimingReport([])).turns, 0);
});

test("FR-RUNTIME-008: overlapping provider requests count once and preserve permission attribution", async () => {
  let now = 0;
  const state = new RuntimeServiceState({ binding: {}, now: () => now, timingNow: () => now });
  const identity = { sessionKey: "session", requestId: "respond" };
  state.admitTurn(identity);
  state.startTurn(identity);
  const permission = status => state.observePrivateActivity({ ...identity,
    activity: { type: "tool_call", toolCallId: "permission:1", status } });
  assert.equal(state.waitForProvider("unknown"), undefined);
  now = 10; const first = state.waitForProvider(state.activeTurnKey());
  now = 20; const second = state.waitForProvider(state.activeTurnKey());
  now = 25; permission("pending");
  now = 30; first(); first();
  now = 45; permission("completed");
  now = 60; second();
  now = 100;
  const { turnTiming } = state.observe({ kind: "turn.result", ...identity, result: { status: "completed" } });
  assert.equal(turnTiming.providerWaitMs, 30);
  assert.equal(turnTiming.permissionWaitMs, 20);
  assert.equal(turnTiming.quietMs, 80, "provider time is a subset of the existing quiet-time bucket");
  const sample = { code: "ACP_TURN_TIMING", durationMs: 100, counters: turnTiming, diagnosticId: "first" };
  const report = await turnTimingReport([sample, sample,
    { ...sample, diagnosticId: "second", outcome: "failed", reasonCode: "MODEL_IDLE_TIMEOUT" }]);
  assert.deepEqual(report.bottlenecks, { measuredProviderTurns: 2, providerWaitMs: 60, unclassifiedMs: 100,
    timeouts: { model: 1, tool: 0, compaction: 0 } });
  assert.equal(report.totalAgentMs, 200);
  assert.equal(state.waitForProvider("session\0respond"), undefined);
});

test("FR-RUNTIME-008: no reported thought or visible output leaves silence unclassified on a successful turn", () => {
  let now = 0;
  const state = new RuntimeServiceState({ binding: {}, now: () => now, timingNow: () => now });
  const identity = { sessionKey: "session", requestId: "normal" };
  state.admitTurn(identity);
  state.startTurn(identity);
  now = 100;
  state.observePrivateActivity({ ...identity, activity: { type: "tool_call", toolCallId: "mirrored", status: "pending" } });
  now = 500;
  state.observe({ kind: "turn.event", ...identity, event: { type: "status", tag: "usage_update" } });
  now = 1_000;
  const { turnTiming } = state.observe({ kind: "turn.result", ...identity, result: { status: "completed" } });
  assert.equal(turnTiming.quietMs, 1000);
  assert.equal(turnTiming.tools, 0);
  assert.equal(turnTiming.reasoningMs, 0);
  assert.equal(turnTiming.firstOutputMs, undefined);
});

/** Drain promise-only native clock responses without advancing either time source. */
async function settleClock() { for (let turn = 0; turn < 16; turn += 1) await Promise.resolve(); }

test("P10SLEEPAWAREIDLE-01: model inactivity excludes system sleep and wall-clock changes, then expires once after 600 awake seconds", async () => {
  const clock = fakeDeadlineClock(), failed = [];
  let awake = 0;
  const deadline = new ActivityDeadline({ ...clock, readNow: async () => awake,
    timeoutMs: 600_000, code: "MODEL_IDLE_TIMEOUT", expired: error => failed.push(error.code) });
  const result = assert.rejects(deadline.wait(new Promise(() => {})), /MODEL_IDLE_TIMEOUT/);
  await settleClock();
  awake = 3_000;
  clock.advance(17 * 60_000); // The PC slept; the scheduling clock jumps on wake.
  await settleClock();
  assert.deepEqual(failed, []);
  assert.equal(deadline.due, 600_000, "clock observations never reset the activity budget");
  awake = 599_999;
  clock.advance(597_000);
  await settleClock();
  assert.deepEqual(failed, []);
  awake += 1; clock.advance(1); await settleClock();
  await result;
  assert.deepEqual(failed, ["MODEL_IDLE_TIMEOUT"]);
  deadline.progress(); clock.advance(10_000_000); await settleClock();
  assert.equal(failed.length, 1);
  assert.equal(clock.pendingCount, 0);
});

test("P10SLEEPAWAREIDLE-01: actual awake event-loop stalls still expire model inactivity", async () => {
  const clock = fakeDeadlineClock(), failed = [];
  let awake = 50;
  const deadline = new ActivityDeadline({ ...clock, now: () => -1_000_000,
    readNow: async () => awake, timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT", expired: () => failed.push("idle") });
  await settleClock();
  awake += 2_000; clock.advance(2_000); await settleClock();
  assert.deepEqual(failed, ["idle"], "a delayed callback alone is never treated as sleep");
  deadline.dispose();
});

test("P10SLEEPAWAREIDLE-01: unavailable or regressed awake samples do not invent a timeout or reset an existing deadline", async () => {
  for (const unavailable of [() => { throw new Error("unavailable"); }, () => -1, () => NaN, () => 1.5, () => Number.MAX_SAFE_INTEGER]) {
    const clock = fakeDeadlineClock(), failed = [];
    let read = () => 20, warnings = 0;
    const deadline = new ActivityDeadline({ ...clock, readNow: async () => read(), timeoutMs: 100,
      code: "MODEL_IDLE_TIMEOUT", clockUnavailable: () => { warnings += 1; }, expired: () => failed.push("idle") });
    await settleClock();
    read = unavailable; clock.advance(100); await settleClock();
    assert.deepEqual(failed, []);
    assert.equal(warnings, 1);
    assert.equal(deadline.due, 120);
    read = () => 19; clock.advance(100); await settleClock();
    assert.deepEqual(failed, [], "a backwards native sample is not a valid deadline observation");
    read = () => 120; clock.advance(100); await settleClock();
    assert.deepEqual(failed, ["idle"], "recovered clock observes the original awake deadline");
    deadline.dispose(); assert.equal(clock.pendingCount, 0);
  }
});

test("P10SLEEPAWAREIDLE-01: pending awake reads cannot expire a progressed, paused, cancelled or disposed deadline", async () => {
  const clock = fakeDeadlineClock(), reads = [], failed = [];
  const deadline = new ActivityDeadline({ ...clock, readNow: () => new Promise(resolve => reads.push(resolve)),
    timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT", expired: () => failed.push("idle") });
  await settleClock();
  deadline.progress(); deadline.progress();
  reads.shift()(10_000); await settleClock();
  assert.deepEqual(failed, []);
  assert.equal(reads.length, 1, "progress coalesces pending work but obtains a new authoritative sample");
  reads.shift()(20); await settleClock();
  assert.equal(deadline.due, 120);
  clock.advance(100); await settleClock();
  deadline.pause(); reads.shift()(120); await settleClock();
  assert.deepEqual(failed, []); assert.equal(clock.pendingCount, 0);
  deadline.progress(); await settleClock();
  deadline.dispose(); reads.shift()(120); await settleClock();
  assert.deepEqual(failed, []); assert.equal(clock.pendingCount, 0);
  const controller = new AbortController();
  const cancelled = new ActivityDeadline({ ...clock, signal: controller.signal,
    readNow: () => new Promise(resolve => reads.push(resolve)), timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT" });
  const pending = assert.rejects(cancelled.wait(new Promise(() => {})), /CANCELLED/);
  await settleClock(); controller.abort(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" }));
  reads.shift()(120); await settleClock(); await pending;
  assert.equal(clock.pendingCount, 0);
});

test("P10SLEEPAWAREIDLE-01: awake model clocks do not relax open-tool or compaction deadlines", async () => {
  const clock = fakeDeadlineClock(), failed = [];
  let awake = 0;
  const watcher = new AcpModelIdle({ ...clock, modelClock: { readNow: async () => awake }, timeoutMs: 100,
    toolOpenMs: 200, expired: () => failed.push("model"), toolExpired: () => failed.push("tool") });
  const frame = event => ({ kind: "turn.event", sessionKey: "quiet", requestId: "one", event });
  watcher.observe(frame({ type: "status", tag: "prompt_started" })); await settleClock();
  watcher.observe(frame({ type: "tool_call", toolCallId: "tool", status: "pending" }));
  clock.advance(200); await settleClock();
  assert.deepEqual(failed, ["tool"]);
  watcher.observe(frame({ type: "tool_call", toolCallId: "tool", status: "completed" })); await settleClock();
  const compaction = new ActivityDeadline({ ...clock, timeoutMs: 180, code: "COMPACTION_TIMEOUT", expired: () => failed.push("compact") });
  watcher.observe(frame({ type: "status", tag: "compaction_started" }));
  clock.advance(180); await settleClock();
  assert.deepEqual(failed, ["tool", "compact"]);
  watcher.observe(frame({ type: "status", tag: "compaction_completed" })); await settleClock();
  awake = 99; clock.advance(100); await settleClock();
  assert.equal(failed.includes("model"), false);
  awake = 100; clock.advance(1); await settleClock();
  assert.deepEqual(failed, ["tool", "compact", "model"]);
  watcher.dispose(); compaction.dispose(); assert.equal(clock.pendingCount, 0);
});

test("active native dispatch is bounded before acknowledgement, without charging queue or model time", () => {
  const clock = fakeDeadlineClock(), failed = [];
  const watcher = new AcpModelIdle({ ...clock, startupMs: 30, timeoutMs: 100, expired: id => failed.push(id.requestId) });
  const send = (requestId, tag) => watcher.observe({ kind: "turn.event", sessionKey: "s", requestId, event: { type: "status", tag } });
  send("later", "turn_queued");
  clock.advance(1_000);
  send("stuck", "turn_started");
  clock.advance(29);
  send("stuck", "turn_started");
  assert.deepEqual(failed, []);
  clock.advance(1);
  assert.deepEqual(failed, ["stuck"]);
  send("later", "turn_started");
  clock.advance(29);
  send("later", "prompt_started");
  clock.advance(99);
  send("later", "prompt_started");
  assert.deepEqual(failed, ["stuck"]);
  clock.advance(1);
  assert.deepEqual(failed, ["stuck", "later"]);
  watcher.dispose();
  assert.equal(clock.pendingCount, 0);
});

test("a permission wait protects startup, and a terminal tool error releases its clock", () => {
  const clock = fakeDeadlineClock(), failed = [];
  const watcher = new AcpModelIdle({ ...clock, startupMs: 30, timeoutMs: 100, toolOpenMs: 1_000,
    expired: () => failed.push("model"), toolExpired: () => failed.push("tool") });
  const send = event => watcher.observe({ kind: "turn.event", sessionKey: "s", requestId: "one", event });
  const tool = (toolCallId, status) => send({ type: "tool_call", toolCallId, status });
  send({ type: "status", tag: "turn_started" });
  tool("permission:p", "pending");
  clock.advance(200);
  send({ type: "status", tag: "prompt_started" });
  clock.advance(200);
  tool("work", "in_progress");
  tool("permission:p", "completed");
  clock.advance(200);
  tool("other", "pending");
  tool("work", "error");
  clock.advance(200);
  tool("other", "cancelled");
  clock.advance(99);
  assert.deepEqual(failed, []);
  clock.advance(1_000);
  assert.deepEqual(failed, ["model"]);
  watcher.dispose();
  assert.equal(clock.pendingCount, 0);
});

test("Claude/Codex ACP tool waits pause model inactivity, and duplicate tool updates cannot rearm it", () => {
  // FR-RUNTIME-008/ADR-335: the production default tolerates quiet reasoning
  // past the old two-minute cutoff, then stops exactly at ten minutes.
  {
    const clock = fakeDeadlineClock(), failed = [];
    const watcher = new AcpModelIdle({ ...clock, timeoutMs: runtimeLimits({}).modelIdleMs,
      expired: identity => failed.push(identity) });
    watcher.observe({ kind: "turn.event", sessionKey: "quiet", requestId: "default",
      event: { type: "status", tag: "prompt_started" } });
    clock.advance(120_000); assert.equal(failed.length, 0);
    clock.advance(479_999); assert.equal(failed.length, 0);
    clock.advance(1); assert.deepEqual(failed, [{ sessionKey: "quiet", requestId: "default" }]);
    watcher.dispose(); assert.equal(clock.pendingCount, 0);
  }
  const clock = fakeDeadlineClock(), failed = [];
  const watcher = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => failed.push(identity) });
  const frame = event => ({ kind: "turn.event", sessionKey: "retained", requestId: "one", event });
  watcher.observe(frame({ type: "status", tag: "prompt_started" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "tool", status: "pending" }));
  clock.advance(5000); assert.equal(failed.length, 0, "a long tool is not model silence");
  watcher.observe(frame({ type: "tool_call", toolCallId: "tool", status: "completed" }));
  clock.advance(99);
  watcher.observe(frame({ type: "text_delta", text: "reasoning", stream: "thought" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "tool", status: "in_progress" }));
  clock.advance(100);
  assert.deepEqual(failed, [{ sessionKey: "retained", requestId: "one" }]);
  watcher.dispose(); assert.equal(clock.pendingCount, 0);
});

test("ADR-373/FR-RUNTIME-008: every agent outside OpenCode gets the watchdog, and a tool call open past its ceiling stops the turn once", () => {
  for (const agent of ["claude", "codex", "muse", "copilot"]) assert.equal(portableModelIdleApplies(agent), true, agent);
  for (const agent of ["ollama", "openrouter", "custom", "nvidia", "", undefined]) assert.equal(portableModelIdleApplies(agent), false, String(agent));
  assert.equal(runtimeLimits({}).toolOpenMs, 3_600_000, "one hour by default");
  const clock = fakeDeadlineClock(), idle = [], open = [];
  const watcher = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => idle.push(identity),
    toolOpenMs: 1_000, toolExpired: call => open.push(call) });
  const frame = event => ({ kind: "turn.event", sessionKey: "copilot", requestId: "one", event });
  watcher.observe(frame({ type: "status", tag: "prompt_started" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "quick", title: "Read file", kind: "read", status: "pending" }));
  clock.advance(900);
  watcher.observe(frame({ type: "tool_call", toolCallId: "quick", status: "completed" }));
  watcher.observe(frame({ type: "text_delta", text: "next step" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "stuck", title: "Run tests", kind: "execute", status: "pending" }));
  clock.advance(500);
  watcher.observe(frame({ type: "tool_call", toolCallId: "stuck", status: "in_progress" }));
  clock.advance(499); assert.deepEqual(open, [], "duplicate updates neither rearm nor end the open call early");
  clock.advance(1);
  assert.deepEqual(open, [{ sessionKey: "copilot", requestId: "one", toolCallId: "stuck", toolTitle: "Run tests", toolKind: "execute" }]);
  assert.deepEqual(idle, [], "an open tool call is not model silence");
  clock.advance(10_000); assert.equal(open.length, 1);
  watcher.dispose(); assert.equal(clock.pendingCount, 0);
  // A watcher without a ceiling keeps today's behavior: tools wait for the longest-turn limit.
  const unbounded = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => idle.push(identity) });
  unbounded.observe(frame({ type: "status", tag: "prompt_started" }));
  unbounded.observe(frame({ type: "tool_call", toolCallId: "long", status: "pending" }));
  clock.advance(86_400_000); assert.deepEqual([idle, open.length], [[], 1]);
  unbounded.observe({ kind: "turn.result", sessionKey: "copilot", requestId: "one" });
  assert.equal(clock.pendingCount, 0);
});

test("a model-idle deadline settles a producer which ignores abort, once, including late rejection", async () => {
  const clock = fakeDeadlineClock(), failures = [];
  const deadline = new ActivityDeadline({ ...clock, timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT", expired: error => failures.push(error.code) });
  let lateReject;
  const result = deadline.wait(new Promise((_, reject) => { lateReject = reject; }));
  const rejected = assert.rejects(result, /MODEL_IDLE_TIMEOUT/u);
  clock.advance(100); await rejected;
  deadline.progress(); clock.advance(1000);
  lateReject(new Error("late producer failure"));
  assert.deepEqual(failures, ["MODEL_IDLE_TIMEOUT"]);
  assert.equal(clock.pendingCount, 0);
});

test("FR-RUNTIME-008: compaction owns its deadline independently of model silence and overlapping tools", () => {
  const clock = fakeDeadlineClock(), failed = [];
  const watcher = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => failed.push(identity) });
  const frame = event => ({ kind: "turn.event", sessionKey: "retained", requestId: "compact", event });
  watcher.observe(frame({ type: "status", tag: "prompt_started" }));
  clock.advance(90);
  watcher.observe(frame({ type: "status", tag: "compaction_started" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "during-compact", status: "in_progress" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "during-compact", status: "completed" }));
  watcher.observe(frame({ type: "text_delta", text: "summary output" }));
  clock.advance(500); assert.deepEqual(failed, [], "summarizer silence uses the absolute compaction deadline");
  watcher.observe(frame({ type: "tool_call", toolCallId: "after-compact", status: "pending" }));
  watcher.observe(frame({ type: "status", tag: "compaction_completed" }));
  clock.advance(500); assert.deepEqual(failed, [], "compaction completion cannot time out a tool still running");
  watcher.observe(frame({ type: "tool_call", toolCallId: "after-compact", status: "completed" }));
  clock.advance(99);
  watcher.observe(frame({ type: "status", tag: "compaction_completed" }));
  clock.advance(1);
  assert.deepEqual(failed, [{ sessionKey: "retained", requestId: "compact" }], "duplicate completion cannot extend model reasoning");
  watcher.dispose(); assert.equal(clock.pendingCount, 0);
});

test("Muse native compaction uses its own deadline while ordinary overlapping tools keep their ceiling", () => {
  const clock = fakeDeadlineClock(), idle = [], open = [];
  const watcher = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => idle.push(identity),
    toolOpenMs: 200, toolExpired: call => open.push(call.toolCallId) });
  const frame = event => ({ kind: "turn.event", sessionKey: "muse", requestId: "compact", event });
  watcher.observe(frame({ type: "status", tag: "prompt_started" }));
  watcher.observe(frame({ type: "status", tag: "compaction_started" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "compact-tool", status: "in_progress",
    rawInput: { orchestraRuntimePhase: "compaction" } }));
  clock.advance(500);
  assert.deepEqual([idle, open], [[], []], "tool timeout cannot preempt the compaction deadline");
  watcher.observe(frame({ type: "tool_call", toolCallId: "ordinary-tool", status: "in_progress" }));
  clock.advance(200);
  assert.deepEqual(open, ["ordinary-tool"], "real tools retain their ceiling during compaction");
  watcher.observe(frame({ type: "tool_call", toolCallId: "ordinary-tool", status: "completed" }));
  watcher.observe(frame({ type: "status", tag: "compaction_completed" }));
  watcher.observe(frame({ type: "tool_call", toolCallId: "compact-tool", status: "completed",
    rawInput: { orchestraRuntimePhase: "compaction" } }));
  clock.advance(99); assert.deepEqual(idle, []);
  watcher.observe({ kind: "turn.result", sessionKey: "muse", requestId: "compact" });
  clock.advance(500); assert.deepEqual(idle, []);
  watcher.dispose(); assert.equal(clock.pendingCount, 0);
});

test("FR-RUNTIME-008: proactive compaction submission starts paused and terminal cleanup disarms its wait", () => {
  const clock = fakeDeadlineClock(), failed = [];
  const watcher = new AcpModelIdle({ ...clock, timeoutMs: 100, expired: identity => failed.push(identity) });
  const frame = event => ({ kind: "turn.event", sessionKey: "retained", requestId: "proactive", event });
  watcher.observe(frame({ type: "status", tag: "compaction_started" }));
  watcher.observe(frame({ type: "status", tag: "prompt_started", phase: "compact" }));
  clock.advance(500); assert.deepEqual(failed, []);
  watcher.observe(frame({ type: "status", tag: "compaction_completed" }));
  clock.advance(99); assert.deepEqual(failed, []);
  watcher.observe({ kind: "turn.failure", sessionKey: "retained", requestId: "proactive" });
  clock.advance(500); assert.deepEqual(failed, []);
  assert.equal(clock.pendingCount, 0); watcher.dispose();
});

test("headers and real model deltas reset inactivity; heartbeats, partial bytes and tool activity do not", async () => {
  const clock = fakeDeadlineClock(), failures = [], activity = new ModelStreamActivity();
  const deadline = new ActivityDeadline({ ...clock, timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT", expired: () => failures.push("idle") });
  const chunk = text => { const value = activity.observe(Buffer.from(text)); if (value.progress) deadline.progress(); return value; };
  clock.advance(75); deadline.progress(); // Headers.
  clock.advance(75); chunk(': heartbeat\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
  clock.advance(20);
  assert.equal(failures.length, 0);
  chunk('data: {"choices":[{"delta":{"reasoning_content":"working"}}]}\n\n');
  clock.advance(95);
  assert.equal(failures.length, 0);
  chunk('data: {"choices":[{"delta":{"tool_calls":[{"index":0}]}}]}\n\n');
  clock.advance(100);
  assert.deepEqual(failures, ["idle"]);
  assert.equal(chunk('data: [DONE]\n\n').finished, true);
});

test("a compaction deadline remains absolute while a separate model stream stays active", async () => {
  const clock = fakeDeadlineClock(), failed = [];
  const compact = new ActivityDeadline({ ...clock, timeoutMs: 180, code: "COMPACTION_TIMEOUT", expired: error => failed.push(error.code) });
  const model = new ActivityDeadline({ ...clock, timeoutMs: 100, code: "MODEL_IDLE_TIMEOUT", expired: error => failed.push(error.code) });
  for (let i = 0; i < 3; i += 1) { clock.advance(60); model.progress(); }
  assert.deepEqual(failed, ["COMPACTION_TIMEOUT"]);
  compact.dispose(); model.dispose(); assert.equal(clock.pendingCount, 0);
});

test("caller cancellation and downstream backpressure settle/disarm deadlines without inventing model timeouts", async () => {
  const clock = fakeDeadlineClock(), controller = new AbortController(), failed = [];
  const deadline = new ActivityDeadline({ ...clock, signal: controller.signal, timeoutMs: 10, code: "MODEL_IDLE_TIMEOUT", expired: error => failed.push(error.code) });
  deadline.pause(); clock.advance(100); assert.deepEqual(failed, []);
  deadline.progress();
  const waiting = assert.rejects(deadline.wait(new Promise(() => {})), /CANCELLED/u);
  controller.abort(Object.assign(new Error("CANCELLED"), { code: "CANCELLED" })); await waiting;
  clock.advance(100); assert.deepEqual(failed, []); assert.equal(clock.pendingCount, 0);
});
