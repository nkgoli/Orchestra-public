/** FR-RUNTIME-006/008/009: one recovery owner, retained effects and a finite overflow budget. */
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { runWithContextRecovery, CONTEXT_CONTINUATION } from "../../integrations/acp/runtime-host/bounded-context-recovery.js";
import { museCommandPrompt } from "../../integrations/acp/runtime-host/http-mcp-capability.js";
import { normalizeTurnResult } from "../../integrations/acp/runtime-host/turn-result.js";
import { RUNTIME_LIMIT_DEFAULTS } from "../../integrations/acp/runtime-host/runtime-limits.js";
import { createPermissionDiagnostics } from "../../integrations/acp/runtime-host/permission-diagnostics.js";

const overflow = { status: "failed", error: { code: "CONTEXT_WINDOW_EXCEEDED", message: "maximum context length exceeded" } };
const completed = { status: "completed", stopReason: "end_turn" };

/** Scripted ACP lifecycle: one call consumes one script, preserving the handle identity. */
function runtime(scripts) {
  const calls = [];
  return { calls, startTurn(input) {
    calls.push(input);
    const script = scripts.shift();
    assert.ok(script, "no extra native requests");
    return { events: (async function* () { yield* script.events ?? []; })(), result: Promise.resolve(script.result ?? script) };
  } };
}
async function consume(stream) {
  const events = [];
  for (;;) { const next = await stream.next(); if (next.done) return { events, result: next.value }; events.push(next.value); }
}
const input = () => ({ handle: { backendSessionId: "retained" }, text: "original request", attachments: [{ data: "original image" }], requestId: "turn", mode: "prompt", timeoutMs: 900_000 });

test("ACP overflow gets one manual compaction and continuation without replaying original effects or attachments", async () => {
  // The real pinned ACP adapter removes the provider's explicit context code.
  const nativeOverflow = { status: "failed", error: { code: "ACP_ERROR", message: "Internal error: Context window exceeded" } };
  const owner = runtime([{ events: [{ type: "tool_call", toolCallId: "written-once", status: "completed" }], result: nativeOverflow }, completed, completed]);
  const request = input();
  const result = await consume(runWithContextRecovery({ runtime: owner, input: request, enabled: true, limits: RUNTIME_LIMIT_DEFAULTS }));
  assert.equal(result.result.status, "completed");
  assert.deepEqual(owner.calls.map(call => call.text), [request.text, "/compact", CONTEXT_CONTINUATION]);
  assert.deepEqual(owner.calls.map(call => call.attachments), [request.attachments, undefined, undefined]);
  assert.ok(owner.calls.every(call => call.handle === request.handle));
  assert.equal(new Set(owner.calls.map(call => call.requestId)).size, 3);
  assert.equal(result.events.filter(event => event.toolCallId === "written-once").length, 1);
  assert.deepEqual(result.events.filter(event => event.tag?.startsWith("compaction_")).map(event => event.tag), ["compaction_started", "compaction_completed"]);
});

test("FR-RUNTIME-008: size pressure permits one same-handle continuation, with no replay or extra retry budget", async () => {
  const large = { status: "failed", error: { message: 'HTTP 413 {"code":"ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE"}' } };
  for (const [scripts, attempts, enabled, status, expected] of [
    [[large, completed, completed], 1, true, "completed", 3],
    [[large, completed, large], 4, true, "failed", 3],
    [[large, large], 1, true, "failed", 2],
    [[large, { status: "cancelled" }], 1, true, "cancelled", 2],
    [[large], 1, false, "failed", 1],
    [[large], 0, true, "failed", 1],
  ]) {
    const owner = runtime(scripts), request = input();
    const { result, events } = await consume(runWithContextRecovery({ runtime: owner, input: request, enabled,
      limits: { ...RUNTIME_LIMIT_DEFAULTS, overflowCompactionAttempts: attempts } }));
    assert.equal(result.status, status);
    if (status === "failed") assert.equal(result.error.code, "PROVIDER_REQUEST_TOO_LARGE");
    assert.deepEqual(owner.calls.map(call => call.text), [request.text, "/compact", CONTEXT_CONTINUATION].slice(0, expected));
    assert.ok(owner.calls.every(call => call.handle === request.handle));
    assert.ok(owner.calls.slice(1).every(call => call.attachments === undefined));
    if (expected > 1) assert.equal(events.find(e => e.tag === "compaction_started").reason, "requestSize");
  }
});

test("a second overflow ends the same turn; recovery can be disabled or given a finite owner limit", async () => {
  for (const attempts of [0, 1, 2]) {
    const scripts = [overflow];
    for (let index = 0; index < attempts; index += 1) scripts.push(completed, overflow);
    const owner = runtime(scripts);
    const result = await consume(runWithContextRecovery({ runtime: owner, input: input(), enabled: true,
      limits: { ...RUNTIME_LIMIT_DEFAULTS, overflowCompactionAttempts: attempts } }));
    assert.deepEqual(result.result, { status: "failed", error: { code: "CONTEXT_WINDOW_EXCEEDED", retryable: false, message: overflow.error.message } });
    assert.equal(owner.calls.length, 1 + attempts * 2);
  }
});

test("other adapters, cancellation and unrelated failures never start compaction", async () => {
  const failures = ["PROVIDER_RATE_LIMITED", "PROVIDER_QUOTA_EXHAUSTED", "PERMISSION_DENIED", "TURN_TIMEOUT"];
  for (const terminal of [{ status: "cancelled" }, ...failures.map(code => ({ status: "failed", error: { code, message: code } }))]) {
    const owner = runtime([terminal]);
    await consume(runWithContextRecovery({ runtime: owner, input: input(), enabled: true, limits: RUNTIME_LIMIT_DEFAULTS }));
    assert.equal(owner.calls.length, 1);
  }
  const owner = runtime([overflow]);
  await consume(runWithContextRecovery({ runtime: owner, input: input(), enabled: false, limits: RUNTIME_LIMIT_DEFAULTS }));
  assert.equal(owner.calls.length, 1);
  const beforeSubmission = runtime([{ status: "cancelled" }]);
  const start = beforeSubmission.startTurn.bind(beforeSubmission);
  beforeSubmission.startTurn = input => ({ ...start(input), promptStarted: Promise.reject(new Error("cancelled before submission")) });
  const cancelled = await consume(runWithContextRecovery({ runtime: beforeSubmission, input: input(), enabled: false, limits: RUNTIME_LIMIT_DEFAULTS }));
  assert.equal(cancelled.result.status, "cancelled");
  assert.equal(cancelled.events.some(event => event.tag === "prompt_started"), false);
});

test("compaction failure prevents continuation and recovery never renews the overall turn timeout", async () => {
  const owner = runtime([overflow, { status: "failed", error: { code: "COMPACTION_FAILED", message: "summary failed" } }]);
  let now = 0;
  const start = owner.startTurn.bind(owner);
  owner.startTurn = request => { const turn = start(request); now += 1_000; return turn; };
  const result = await consume(runWithContextRecovery({ runtime: owner, input: input(), enabled: true, limits: RUNTIME_LIMIT_DEFAULTS, now: () => now }));
  assert.equal(result.result.error.code, "COMPACTION_FAILED");
  assert.deepEqual(owner.calls.map(call => call.timeoutMs), [900_000, 899_000]);
  const exhausted = runtime([overflow]);
  await assert.rejects(consume(runWithContextRecovery({ runtime: exhausted, input: { ...input(), timeoutMs: 1 }, enabled: true,
    limits: RUNTIME_LIMIT_DEFAULTS, now: () => exhausted.calls.length })), /TURN_TIMEOUT/u);
  assert.equal(exhausted.calls.length, 1);
});

test("reported occupancy compacts before the next prompt reaches its effective input allowance", async () => {
  const owner = runtime([completed, completed]);
  await consume(runWithContextRecovery({ runtime: owner, input: input(), enabled: true, limits: RUNTIME_LIMIT_DEFAULTS,
    contextUsage: { used: 24_000, size: 32_000 } }));
  assert.deepEqual(owner.calls.map(call => call.text), ["/compact", "original request"]);
});

/** Run the production stream owner with local scripted native turns and frame capture. */
async function streamOwner(scripts) {
  const source = await readFile(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function streamTurn("), source.indexOf("/** Provider prose"));
  const owner = runtime(scripts), frames = [];
  const run = new Function("deps", `const {runtime,runWithContextRecovery,normalizeTurnResult,send,museCommandPrompt,permissionDiagnostics}=deps;
    const sessions=new Map([['same',{cwd:'fixture',contextUsage:{used:24000,size:32000}}]]),nativeTurns=new Map(),toolPermissions=undefined;
    const agent='ollama',OPEN_CODE_PROVIDERS={ollama:{}},turnLimits=()=>({}),runtimeLimits=()=>deps.limits;
    const loadPromptAttachments=async()=>[],turnQueue={settleSteering:async()=>{}},PROTOCOL_VERSION='fixture';
    const publicCommentary={observe:()=>undefined},RepeatedToolGuard=class{observe(){return false;}};
    const projectRuntimeActivityEvent=event=>event,requiredText=value=>value,catalogServerNames=()=>new Set(),openCodeOwnServers=[];
    const codedError=code=>Object.assign(new Error(code),{code}),errorCode=error=>error.code??'ACP_RUNTIME_FAILURE';
    const turnFailureRetryable=()=>false,runtimeErrorMessage=()=>undefined;
    ${body}; return streamTurn('same','outer',{},deps.input,new AbortController().signal);`);
  const result = await run({ runtime: owner, runWithContextRecovery, normalizeTurnResult,
    send: frame => frames.push(frame), museCommandPrompt, permissionDiagnostics: createPermissionDiagnostics(),
    input: input(), limits: RUNTIME_LIMIT_DEFAULTS });
  return { frames, calls: owner.calls, result };
}

test("ADR-341: proactive housekeeping compaction cannot acknowledge an authored input that never starts", async () => {
  for (const result of [{ status: "failed", error: { code: "COMPACTION_FAILED", message: "fixture failure" } }, { status: "cancelled" }]) {
    const observed = await streamOwner([result]);
    assert.deepEqual(observed.calls.map(call => call.text), ["/compact"]);
    assert.equal(observed.frames.some(frame => frame.event?.tag === "input_delivered"), false);
    assert.equal(observed.result.status, result.status);
  }
  const completedOwner = await streamOwner([completed, completed]);
  assert.deepEqual(completedOwner.calls.map(call => call.text), ["/compact", "original request"]);
  assert.equal(completedOwner.frames.filter(frame => frame.event?.tag === "input_delivered").length, 1);
  const housekeeping = completedOwner.frames.findIndex(frame => frame.event?.tag === "compaction_completed");
  const delivered = completedOwner.frames.findIndex(frame => frame.event?.tag === "input_delivered");
  assert.ok(delivered > housekeeping, "only the authored native prompt acknowledges its input");
});

test("host cancellation uses the captured turn during preparation and observes rejected native cancel", async () => {
  const signalOwner = new AbortController();
  let cancelCount = 0, finish, started;
  const result = new Promise(resolve => { finish = resolve; });
  const promptStarted = new Promise(resolve => { started = resolve; });
  let captured;
  const owner = { startTurn(request) {
    assert.equal(request.signal, undefined, "do not use the pinned ACPX unobserved abort handler");
    return { promptStarted, events: (async function* () {})(), result,
      cancel: async () => { cancelCount++; throw new Error("notification write failed"); } };
  } };
  const consumption = consume(runWithContextRecovery({ runtime: owner,
    input: { ...input(), signal: signalOwner.signal }, enabled: true,
    limits: RUNTIME_LIMIT_DEFAULTS, onTurnStarted: turn => { captured = turn; } }));
  signalOwner.abort();
  await assert.rejects(captured.cancel(), /notification write failed/u);
  assert.equal(cancelCount, 1, "Stop and signal share the same captured cancellation promise");
  started(); finish({ status: "cancelled" });
  assert.equal((await consumption).result.status, "cancelled");

  const unused = runtime([]);
  const cancelled = await consume(runWithContextRecovery({ runtime: unused,
    input: { ...input(), signal: signalOwner.signal }, enabled: true, limits: RUNTIME_LIMIT_DEFAULTS }));
  assert.equal(cancelled.result.status, "cancelled");
  assert.equal(unused.calls.length, 0);
  assert.equal(cancelled.events.some(event => event.tag === "prompt_started"), false);
});
