/** Regression coverage for the provider boundary that stopped a 505-call Ollama Task loop. */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { ProviderConsumptionGuard, waitForRequestRoom } from
  "../../integrations/acp/runtime-host/provider-consumption-guard.js";
import { createProviderUsageCollector, parseProviderUsage } from "../../integrations/acp/runtime-host/provider-usage.js";
import { normalizedFailureCode, normalizeTurnResult } from "../../integrations/acp/runtime-host/turn-result.js";
import { RuntimeServiceState } from "../../integrations/acp/runtime-host/runtime-service-state.js";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";

test("ADR-304/FR-COST-003: raw input does not impose a second token budget; the saved request ceiling still fences", () => {
  const guard = new ProviderConsumptionGuard();
  guard.configure("task-1", 2);
  assert.deepEqual(guard.admit("task-1"), { admitted: true });
  guard.observe("task-1", { inputTokens: 2_000_000 });
  assert.deepEqual(guard.admit("task-1"), { admitted: true }, "only the saved Task budget decides whether tokens are exhausted");
  assert.deepEqual(guard.admit("task-1"), { admitted: false, newlyExhausted: true,
    reason: "budgetExceeded", requests: 2, inputTokens: 2_000_000 });
  assert.equal(guard.admit("task-1").newlyExhausted, false);
  assert.deepEqual(guard.admit("task-2"), { admitted: true });
  assert.equal(guard.admit("task-1").admitted, false, "another session cannot reset an exhausted Task");
});

test("ADR-304: real JSON and SSE cache-read fields are measured once in the provider guard", () => {
  const response = JSON.stringify({ usage: { input_tokens: 100_000, output_tokens: 9_000,
    cache_read_input_tokens: 850_000, cache_creation_input_tokens: 50_000 } });
  for (const body of [response, `data: ${response}\n\ndata: [DONE]\n\n`]) {
    const guard = new ProviderConsumptionGuard();
    guard.configure("task-1", 1);
    assert.equal(guard.admit("task-1").admitted, true);
    const usage = parseProviderUsage(body);
    assert.equal(usage.cacheReadTokens, 850_000);
    guard.observe("task-1", usage);
    assert.equal(guard.admit("task-1").inputTokens, 1_000_000, "the proxy cache-read field is included; output is excluded");
  }
  const aliases = new ProviderConsumptionGuard();
  aliases.configure("aliases", 1);
  aliases.admit("aliases");
  aliases.observe("aliases", { inputTokens: 100_000, cacheReadTokens: 850_000, cachedReadTokens: 850_000,
    cacheWriteTokens: 50_000, cachedWriteTokens: 50_000 });
  assert.equal(aliases.admit("aliases").inputTokens, 1_000_000, "aliases never double-count a cache observation");
});

test("P10ACPREVIEW-01/FR-COST-003: a long streamed reply still records its usage", () => {
  // One OpenRouter-style token per SSE record, about 280 bytes each, then the usage record.
  const record = `data: ${JSON.stringify({ id: "gen-1700000000-abcdefghijklmnop", provider: "Moonshot", model: "moonshotai/kimi-k3",
    object: "chat.completion.chunk", created: 1_700_000_000, choices: [{ index: 0, delta: { role: "assistant", content: " tok" },
      finish_reason: null, native_finish_reason: null, logprobs: null }] })}\n\n`;
  const usage = `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 120_000, completion_tokens: 32_000, cost: 0.42 } })}\n\ndata: [DONE]\n\n`;
  for (const tokens of [100, 32_000]) {
    const collector = createProviderUsageCollector();
    for (let index = 0; index < tokens; index += 1) collector.push(Buffer.from(record));
    collector.push(Buffer.from(usage));
    // Before the fix, a reply past 4 MiB (about 16,000 tokens here) lost its input, output and cost.
    assert.deepEqual(collector.finish(), { inputTokens: 120_000, outputTokens: 32_000, costUsd: "0.420000" }, `${tokens} streamed tokens`);
  }
  // A long reply split mid-record keeps only complete records.
  const split = createProviderUsageCollector();
  const body = Buffer.from(record.repeat(20_000) + usage);
  for (let offset = 0; offset < body.length; offset += 65_521) split.push(body.subarray(offset, offset + 65_521));
  assert.equal(split.finish()?.inputTokens, 120_000);
});

test("FR-COST-003/FR-RUNTIME-008: absent provider usage still has a fixed request ceiling", () => {
  let monotonicTime = 0;
  const guard = new ProviderConsumptionGuard({ now: () => { const current = monotonicTime; monotonicTime += 1_001; return current; } });
  // P10LIMITGUIDANCE-01/ADR-303: the human-selected default permits 500 requests before the hard stop.
  // Use the authored limit here so changing the implementation cannot silently weaken this boundary.
  assert.equal(guard.requestLimit("task-1"), 500);
  for (let index = 0; index < 500; index += 1) {
    assert.equal(guard.admit("task-1").admitted, true, `request ${index + 1} must be admitted`);
    guard.observe("task-1", { inputTokens: null });
  }
  const refused = guard.admit("task-1");
  assert.equal(refused.admitted, false);
  assert.equal(refused.requests, 500);
  assert.equal(refused.newlyExhausted, true);
  assert.equal(guard.admit("task-1").admitted, false, "the hard stop remains latched after request 500");
  assert.deepEqual(guard.admit(undefined), { admitted: true });
  guard.configure("custom", 2);
  assert.equal(guard.requestLimit("custom"), 2);
  assert.equal(guard.admit("custom").admitted, true);
  guard.configure("custom", 100); // A continuation never replaces the admitted execution's budget.
  assert.equal(guard.admit("custom").admitted, true);
  assert.equal(guard.admit("custom").admitted, false);
  guard.configure("custom", null);
  assert.equal(guard.admit("custom").admitted, false, "changing settings cannot reopen an exhausted execution");
  guard.configure("off", null);
  for (let index = 0; index < 550; index += 1) assert.equal(guard.admit("off").admitted, true);
  assert.equal(guard.requestLimit("off"), null);
  guard.observe("off", { inputTokens: 2_000_000 });
  assert.equal(guard.admit("off").admitted, true, "token enforcement belongs to the saved Task budget");
  for (const invalid of [0, -1, 1.5, "500", NaN, 10_001]) {
    assert.throws(() => guard.configure("invalid", invalid), /ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_INVALID/u);
  }
});

test("P10RATELIMIT-01/ADR-340: request 61 in a rolling minute waits for room instead of ending the execution, even when the total cap is off", () => {
  let now = 0;
  const guard = new ProviderConsumptionGuard({ now: () => now });
  guard.configure("fast", null);
  assert.equal(guard.requestsPerMinute("fast"), 60);
  for (let index = 0; index < 60; index += 1) assert.deepEqual(guard.admit("fast"), { admitted: true });
  assert.deepEqual(guard.admit("fast"), { admitted: false, reason: "paced", waitMs: 60_000, maximumRequestsPerMinute: 60, windowSeconds: 60 });
  now = 59_999;
  assert.equal(guard.admit("fast").waitMs, 1, "the wait lasts until the oldest request leaves the minute");
  now = 60_000;
  assert.deepEqual(guard.admit("fast"), { admitted: true }, "a paced execution continues once the minute has room");
  guard.configure("fast", null, 10_000);
  assert.equal(guard.requestsPerMinute("fast"), 60, "continuations cannot replace the admitted pace");
  for (let index = 1; index < 60; index += 1) assert.equal(guard.admit("fast").admitted, true);
  assert.equal(guard.admit("fast").reason, "paced", "the captured pace still applies after a continuation");
  assert.equal(guard.admit("new-execution").admitted, true, "a new execution has its own window");
  for (const invalid of [null, 0, -1, 1.5, "60", NaN, Infinity, 10_001]) {
    assert.throws(() => guard.configure("invalid", null, invalid), /ACP_RUNTIME_PROVIDER_REQUEST_RATE_LIMIT_INVALID/u);
  }
});

test("P10RATELIMIT-01/ADR-340: under a token budget the ceiling counts only responses without token reports; without one, every request counts", () => {
  const guard = new ProviderConsumptionGuard({ now: () => 0 });
  guard.configure("reported", 2, 1_000, "unreportedUsage");
  for (let index = 0; index < 10; index += 1) {
    assert.equal(guard.admit("reported").admitted, true, "the token budget measures each reported response");
    guard.observe("reported", { inputTokens: 1_200, outputTokens: 40 });
  }
  // P10RELIABILITY-01: responses that report nothing count again, even after reported ones.
  assert.equal(guard.admit("reported").admitted, true);
  guard.observe("reported", { inputTokens: null, outputTokens: 0 });
  assert.equal(guard.admit("reported").admitted, true);
  guard.observe("reported", {});
  assert.deepEqual(guard.admit("reported"), { admitted: false, newlyExhausted: true, reason: "budgetExceeded", requests: 2, inputTokens: 12_000 });
  guard.configure("silent", 2, 1_000, "unreportedUsage");
  guard.admit("silent");
  guard.observe("silent", { inputTokens: null });
  guard.admit("silent");
  assert.deepEqual(guard.admit("silent"), { admitted: false, newlyExhausted: true, reason: "budgetExceeded", requests: 2, inputTokens: 0 });
  guard.configure("budget-off", 2, 1_000, "all");
  guard.admit("budget-off");
  guard.observe("budget-off", { inputTokens: 1_200, outputTokens: 40 });
  guard.admit("budget-off");
  assert.equal(guard.admit("budget-off").admitted, false, "with the token budget off the ceiling still counts every request");
  guard.configure("default", 1);
  guard.admit("default");
  guard.observe("default", { outputTokens: 5 });
  assert.equal(guard.admit("default").admitted, false, "an unspecified scope counts every request, as before");
  for (const invalid of [null, "none", 1, ""]) {
    assert.throws(() => guard.configure("invalid", 2, 60, invalid), /ACP_RUNTIME_PROVIDER_REQUEST_LIMIT_SCOPE_INVALID/u);
  }
});

test("P10RATELIMIT-01/ADR-340: a paced wait ends when its timer fires, or at once when the request is cancelled", async () => {
  const timers = new Map();
  let serial = 0;
  const clock = { schedule(fn, delay) { timers.set(++serial, { fn, delay }); return serial; }, unschedule(id) { timers.delete(id); } };
  const waiting = waitForRequestRoom(30_000, new AbortController().signal, clock);
  assert.deepEqual([...timers.values()].map(({ delay }) => delay), [30_000]);
  [...timers.values()][0].fn();
  await waiting;
  timers.clear();
  const abort = new AbortController();
  const cancelled = waitForRequestRoom(30_000, abort.signal, clock);
  abort.abort();
  await assert.rejects(cancelled, { code: "ACP_RUNTIME_PROVIDER_REQUEST_ABORTED" });
  assert.equal(timers.size, 0, "a cancelled wait leaves no timer behind");
  const already = new AbortController();
  already.abort();
  await assert.rejects(waitForRequestRoom(5, already.signal, clock), { code: "ACP_RUNTIME_PROVIDER_REQUEST_ABORTED" });
  assert.equal(timers.size, 0);
});

test("P10LIMITGUIDANCE-01/FR-RUNTIME-008: the request window rolls at the exact 60-second boundary instead of resetting each calendar minute", () => {
  let now = 0;
  const guard = new ProviderConsumptionGuard({ now: () => now });
  guard.configure("paced", null, 2);
  assert.equal(guard.admit("paced").admitted, true);
  now = 1;
  assert.equal(guard.admit("paced").admitted, true);
  now = 60_000;
  assert.equal(guard.admit("paced").admitted, true, "only the request exactly 60 seconds old leaves the window");
  now = 60_001;
  assert.equal(guard.admit("paced").admitted, true);
  const crossing = new ProviderConsumptionGuard({ now: () => now });
  crossing.configure("crossing", null, 2);
  now = 59_000;
  assert.equal(crossing.admit("crossing").admitted, true);
  now = 59_999;
  assert.equal(crossing.admit("crossing").admitted, true);
  now = 60_000;
  assert.deepEqual(crossing.admit("crossing"), { admitted: false, reason: "paced", waitMs: 59_000, maximumRequestsPerMinute: 2,
    windowSeconds: 60 }, "a calendar-minute boundary does not erase recent requests");
});

test("FR-RUNTIME-008/009: working-set inputs retain one execution budget; a new execution resets it", () => {
  const state = new RuntimeServiceState({ binding: { id: "agent" }, now: Date.now, newId: () => "lease" });
  const request = { requestId: "original-task", binding: { id: "agent" }, receipt: { correlationId: "journey" } };
  state.bindExecution(request);
  state.admitTurn({ sessionKey: "s", requestId: "original-task" });
  state.acceptTurn({ sessionKey: "s", requestId: "original-task" });
  const guard = new ProviderConsumptionGuard({ now: () => 0 });
  guard.configure(state.providerConsumptionKey(), null, 1);
  assert.equal(guard.admit(state.providerConsumptionKey()).admitted, true);
  assert.equal(state.providerConsumptionKey(), "original-task");
  state.bindInput({ inputId: "working-set-2", receipt: { correlationId: "journey" } });
  state.admitTurn({ sessionKey: "s", requestId: "working-set-2" });
  state.acceptTurn({ sessionKey: "s", requestId: "working-set-2" }, { queued: true });
  assert.equal(state.activeTurnKey(), "s\0original-task", "queued inputs cannot take ownership of provider calls");
  assert.equal(state.isActiveTurn({ sessionKey: "s", requestId: "working-set-2" }), false);
  assert.equal(state.providerConsumptionKey(), "original-task");
  guard.configure(state.providerConsumptionKey(), null, 100);
  assert.equal(guard.admit(state.providerConsumptionKey()).admitted, false, "working-set inputs retain the original rate window");
  state.observe({ kind: "turn.result", sessionKey: "s", requestId: "original-task", result: { status: "completed" } });
  assert.equal(state.restoreExecution({ id: "agent" }).finished, false);
  state.observe({ kind: "turn.event", sessionKey: "s", requestId: "working-set-2", event: { type: "status", tag: "turn_started" } });
  assert.equal(state.activeTurnKey(), "s\0working-set-2");
  assert.equal(state.providerConsumptionKey(), "original-task");
  assert.equal(guard.admit(state.providerConsumptionKey()).admitted, false, "dispatching the queued tail cannot reset an exhausted counter");
  state.observe({ kind: "turn.result", sessionKey: "s", requestId: "working-set-2", result: { status: "completed" } });
  assert.equal(state.providerConsumptionKey(), "original-task", "terminal adapters cannot fall back to an unbound fresh budget");
  assert.equal(guard.admit(state.providerConsumptionKey()).admitted, false);
  state.bindExecution({ requestId: "next-task", binding: { id: "agent" }, receipt: { correlationId: "next" } });
  assert.equal(state.providerConsumptionKey(), "next-task");
  assert.equal(guard.admit(state.providerConsumptionKey()).admitted, true);

  const standalone = new RuntimeServiceState({ binding: { id: "manager" }, now: () => 0, newId: () => "lease" });
  const first = { sessionKey: "s", requestId: "first" }, tail = { sessionKey: "s", requestId: "tail" };
  standalone.admitTurn(first); standalone.acceptTurn(first);
  standalone.admitTurn(tail); standalone.acceptTurn(tail, { queued: true });
  const separate = new ProviderConsumptionGuard({ now: () => 0 });
  separate.configure(standalone.providerConsumptionKey(first), 1, 60);
  separate.configure(standalone.providerConsumptionKey(tail), 2, 60);
  assert.equal(standalone.providerConsumptionKey(), "s\0first");
  assert.equal(separate.admit(standalone.providerConsumptionKey()).admitted, true);
  assert.equal(separate.admit(standalone.providerConsumptionKey()).admitted, false);
  standalone.observe({ kind: "turn.result", ...first, result: { status: "completed" } });
  standalone.observe({ kind: "turn.event", ...tail, event: { type: "status", tag: "turn_started" } });
  assert.equal(standalone.providerConsumptionKey(), "s\0tail");
  assert.equal(separate.requestLimit(standalone.providerConsumptionKey()), 2, "a standalone queued turn retains its authored future ceiling");
  assert.equal(separate.admit(standalone.providerConsumptionKey()).admitted, true);
  assert.equal(separate.admit(standalone.providerConsumptionKey()).admitted, true);
  assert.equal(separate.admit(standalone.providerConsumptionKey()).admitted, false);
});

test("FR-RUNTIME-008: a provider budget failure is terminal rather than a Task retry", async t => {
  assert.equal(normalizedFailureCode({ code: "TURN_LIMIT_EXCEEDED" }), "TURN_LIMIT_EXCEEDED");
  assert.deepEqual(normalizeTurnResult({ status: "failed", error: { code: "TURN_LIMIT_EXCEEDED", retryable: true } }),
    { status: "failed", error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } });
  const state = new RuntimeServiceState({ binding: { id: "agent" }, now: Date.now, newId: () => "lease" });
  state.admitTurn({ sessionKey: "session", requestId: "turn" });
  state.markProviderBudgetExhausted("session\0turn");
  const terminal = state.observe({ kind: "turn.result", sessionKey: "session", requestId: "turn",
    result: { status: "completed" } });
  assert.deepEqual(terminal.payload.result,
    { status: "failed", error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } });
  state.admitTurn({ sessionKey: "session", requestId: "next-turn" });
  state.markProviderBudgetExhausted("session\0next-turn");
  const failed = state.observe({ kind: "turn.failure", sessionKey: "session", requestId: "next-turn",
    code: "ACP_RUNTIME_FAILURE", retryable: true, message: "provider response" });
  assert.equal(failed.payload.code, "TURN_LIMIT_EXCEEDED");
  assert.equal(failed.payload.retryable, false);
  assert.equal(failed.payload.message, undefined);
  await verifyBudgetQueueStop(t);
});

/** Exercise the actual proxy/host boundary with an isolated scripted child and a local fake provider. */
async function verifyBudgetQueueStop(t) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-budget-queue-"));
  let providerCalls = 0;
  const upstream = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Consume only fixture input. */ }
    providerCalls += 1;
    response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"usage":{"prompt_tokens":1}}');
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const runtimeEntry = join(root, "host.mjs");
  await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
let active, cancelCalls=0, steerCalls=0;
const send=value=>process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',...value})+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line); let result={};
 if(request.method==='turn.start'){
  if(request.params.requestId==='refused'){send({kind:'response',id:request.id,ok:false,error:{code:'ACP_RUNTIME_CANCELLATION_PENDING'}});return;}
  const queued=active!==undefined;
  if(!queued)active=request.params;
  send({kind:'turn.event',sessionKey:request.params.sessionKey,requestId:request.params.requestId,event:{type:'status',tag:queued?'turn_queued':'turn_started'}});
  result={requestId:request.params.requestId,status:'accepted',queued};
 }
 if(request.method==='turn.cancel'){
  cancelCalls++;
  if(active)send({kind:'turn.result',sessionKey:active.sessionKey,requestId:active.requestId,result:{status:'completed'}});
  active=undefined; result={cancelled:true};
 }
 if(request.method==='turn.steer'){
  steerCalls++;
  if(request.params.requestId==='steer-uncertain'){send({kind:'response',id:request.id,ok:false,error:{code:'ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN'}});return;}
  result={requestId:request.params.requestId,status:request.params.requestId==='steer-declined'?'promptRequired':'injected',activeRequestId:active.requestId};
  if(result.status==='injected')send({kind:'turn.event',sessionKey:request.params.sessionKey,requestId:request.params.requestId,event:{type:'status',tag:'input_delivered',delivery:'steered',activeRequestId:active.requestId}});
 }
 if(request.method==='models.list')result={cancelCalls,steerCalls,baseUrl:process.env.ORCHESTRA_OPENROUTER_BASE_URL,token:process.env.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN};
 send({kind:'response',id:request.id,ok:true,result});
});`);
  const binding = { tenantId: "fixture", projectId: "budget", attemptId: "attempt" };
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const runtime = await startRuntimeService({ binding, instanceId: "fixture", configurationDigest: "fixture",
    token: "fixture-runtime-token", descriptorPath: join(root, "connection.json"), executable: process.execPath,
    runtimeEntry, cwd: root, environment: { ORCHESTRA_ACP_AGENT: "openrouter", ORCHESTRA_OPENROUTER_BASE_URL: upstreamUrl } },
    { providerClock: { now: () => 0 } });
  t.after(async () => {
    await runtime.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-budget-queue-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  });
  const post = (path, body, lease) => fetch(`${runtime.baseUrl}${path}`, { method: "POST", headers: {
    Authorization: "Bearer fixture-runtime-token", "Content-Type": "application/json",
    ...(lease === undefined ? {} : { "x-orchestra-runtime-lease": lease }),
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
  const attached = await post("/runtime/v1/attach", { binding, configurationDigest: "fixture", controllerId: "controller:fixture",
    provider: { kind: "openrouter", baseUrl: upstreamUrl, token: "provider-adapter-00000000-0000-0000-0000-000000000001" } });
  assert.equal(attached.status, 200);
  const { lease } = await attached.json();
  const command = (method, params) => post("/runtime/v1/request", { method, params }, lease);
  const request = { binding, requestId: "original", receipt: { correlationId: "journey" } };
  assert.equal((await command("execution.bind", { request })).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "session", requestId: "original", providerRequestLimit: 1 })).status, 200);
  const discovery = await command("models.list", {}), { result: route } = await discovery.json();
  const inference = () => fetch(`${route.baseUrl}/chat/completions`, { method: "POST", headers: {
    Authorization: `Bearer ${route.token}`, "Content-Type": "application/json",
  }, body: '{"model":"fixture-model","messages":[]}', signal: AbortSignal.timeout(5_000) });
  assert.equal((await inference()).status, 200);
  for (const [id, status] of [["steer-declined", "promptRequired"], ["steer-delivered", "injected"]]) {
    const input = { inputId: id, receipt: { correlationId: "journey" } };
    assert.equal((await command("execution.input", { input })).status, 200);
    const params = { sessionKey: "session", requestId: id, providerRequestLimit: 500 };
    const first = await command("turn.steer", params);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).result.status, status);
    assert.equal((await command("turn.steer", params)).status, 200);
    assert.equal(runtime.state.activeTurnKey(), "session\0original");
    assert.deepEqual(runtime.state.restoreExecution(binding).pendingInputs, []);
    assert.deepEqual(JSON.parse(await readFile(join(root, "execution.json"), "utf8")).pendingInputs, []);
  }
  assert.equal((await (await command("models.list", {})).json()).result.steerCalls, 2, "duplicate native receipts do not invoke the host twice");
  const uncertainInput = { inputId: "steer-uncertain", receipt: { correlationId: "journey" } };
  assert.equal((await command("execution.input", { input: uncertainInput })).status, 200);
  const uncertainParams = { sessionKey: "session", requestId: "steer-uncertain" };
  for (let retry = 0; retry < 2; retry++) {
    const uncertain = await command("turn.steer", uncertainParams);
    assert.equal(uncertain.status, 409);
    assert.equal((await uncertain.json()).error.code, "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN");
  }
  assert.deepEqual(runtime.state.restoreExecution(binding).pendingInputs, [uncertainInput]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "execution.json"), "utf8")).pendingInputs, [uncertainInput],
    "a child error after possible injection is not a definite dispatch refusal");
  assert.equal((await (await command("models.list", {})).json()).result.steerCalls, 3);
  assert.equal((await command("execution.input", { input: { inputId: "refused", receipt: { correlationId: "journey" } } })).status, 200);
  const refused = await command("turn.start", { sessionKey: "session", requestId: "refused" });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error.code, "ACP_RUNTIME_CANCELLATION_PENDING");
  assert.deepEqual(runtime.state.restoreExecution(binding).pendingInputs, [uncertainInput]);
  assert.deepEqual(JSON.parse(await readFile(join(root, "execution.json"), "utf8")).pendingInputs, [uncertainInput],
    "a definite child refusal rolls back the durable reservation");
  assert.equal((await command("execution.input", { input: { inputId: "tail", receipt: { correlationId: "journey" } } })).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "session", requestId: "tail", providerRequestLimit: 500 })).status, 200);
  assert.equal(runtime.state.activeTurnKey(), "session\0original");
  assert.equal((await inference()).status, 422);
  const stopped = await command("models.list", {});
  assert.equal((await stopped.json()).result.cancelCalls, 1, "proxy exhaustion cancels the host queue rather than relying on adapter stop reason");
  assert.equal(providerCalls, 1);
  assert.equal(runtime.state.providerConsumptionKey(), "original");
  assert.deepEqual(runtime.state.restoreExecution(binding).pendingInputs, []);
  const terminal = runtime.state.events(0).find(entry => entry.payload.kind === "turn.result");
  assert.equal(terminal.payload.result.error.code, "TURN_LIMIT_EXCEEDED", "native completed cannot erase the local hard stop");
  assert.equal((await inference()).status, 422, "late work cannot receive a fresh unbound counter");
  assert.equal(providerCalls, 1);
  assert.equal((await command("execution.bind", { request: { ...request, requestId: "explicit-next" } })).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "session", requestId: "explicit-next", providerRequestLimit: 1 })).status, 200);
  assert.equal((await inference()).status, 200, "only explicit new execution admission resets the counter");
  assert.equal(providerCalls, 2);
}
