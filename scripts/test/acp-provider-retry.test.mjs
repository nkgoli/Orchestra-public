/** FR-RUNTIME-007/008/009: real loopback proxy retry and stream boundaries. */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, writeFile, readFile, realpath, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";
import { providerFailureDetails, providerFailureResponse, providerRetryOwner } from "../../integrations/acp/runtime-host/provider-request-retry.js";
import { turnTimingReport } from "../turn-timing.mjs";
import { fakeDeadlineClock } from "../../testkit/src/fake-command-process.mjs";
import { deliverTerminalNotification } from "../../integrations/acp/managed-runtime/terminal-notification.mjs";

const MODEL = "selected/exact-model:cloud";
const BODY = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "test" }], stream: true });
const TOKEN = "provider-adapter-00000000-0000-0000-0000-000000000001";

/** Settle fresh native clock observations without moving the timer or awake clocks. */
async function settleAwakeClock() { for (let step = 0; step < 16; step += 1) await Promise.resolve(); }

test("P10SLEEPAWAREIDLE-01: native ACP agents survive system sleep and expire only after awake model silence", async t => {
  for (const agent of ["claude", "codex"]) {
    const clock = fakeDeadlineClock();
    let awake = 0;
    const f = await fixture(t, "openrouter", agent, { noProvider: true, ignoreCancellation: true,
      deadlineClock: clock, modelClock: { readNow: async () => awake }, limits: { modelIdleMs: 10_000 } });
    const identity = { sessionKey: agent, requestId: "sleeping" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    await command("turn.start", { ...identity, text: "work" });
    await command("models.list", { testEvent: { kind: "turn.event", ...identity,
      event: { type: "status", tag: "prompt_started" } } });
    await settleAwakeClock();
    awake = 3_000; clock.advance(17 * 60_000); await settleAwakeClock();
    assert.equal(f.runtime.state.events(0).some(entry => entry.payload.kind === "turn.failure"), false, agent);
    assert.equal((await f.post("/runtime/v1/heartbeat", {}, f.lease)).status, 200);
    awake = 10_000; clock.advance(7_000); await settleAwakeClock();
    const failures = f.runtime.state.events(0).filter(entry => entry.payload.kind === "turn.failure");
    assert.equal(failures.length, 1);
    assert.equal(failures[0].payload.code, "MODEL_IDLE_TIMEOUT");
    assert.equal((await command("turn.start", { ...identity, requestId: "replay", text: "work" })).status, 409);
    assert.equal(f.requests.length, 0, "native model work is not replayed by timer recovery");
  }
});

test("P10SLEEPAWAREIDLE-01: OpenCode provider waits use awake time and retain the no-replay terminal fence", async t => {
  const clock = fakeDeadlineClock();
  let awake = 0;
  const f = await fixture(t, "openrouter", "openrouter", { ignoreCancellation: true,
    deadlineClock: clock, modelClock: { readNow: async () => awake }, limits: { modelIdleMs: 10_000 } });
  const identity = { sessionKey: "provider", requestId: "sleeping" };
  await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, text: "work" } }, f.lease);
  const arrived = Promise.withResolvers();
  f.setHandler(() => arrived.resolve());
  const sending = f.send();
  await arrived.promise; await settleAwakeClock();
  awake = 1_000; clock.advance(17 * 60_000); await settleAwakeClock();
  assert.equal(f.runtime.state.events(0).some(entry => entry.payload.kind === "turn.failure"), false);
  assert.equal((await f.post("/runtime/v1/heartbeat", {}, f.lease)).status, 200);
  awake = 10_000; clock.advance(9_000); await settleAwakeClock();
  assert.equal((await sending).status, 409);
  const failures = f.runtime.state.events(0).filter(entry => entry.payload.kind === "turn.failure");
  assert.equal(failures.length, 1); assert.equal(failures[0].payload.code, "MODEL_IDLE_TIMEOUT");
  assert.equal(f.requests.length, 1, "the single admitted provider request is never replayed");
});

test("FR-RUNTIME-008/009: explicit cancellation disarms new model/compaction watches and late progress cannot rearm them", async t => {
  for (const agent of ["claude", "codex", "openrouter"]) {
    const clock = fakeDeadlineClock();
    const f = await fixture(t, "openrouter", agent, { noProvider: agent !== "openrouter", deadlineClock: clock,
      limits: { modelIdleMs: 10_000, compactionMs: 15_000 } });
    const identity = { sessionKey: agent, requestId: "cancelled-turn" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    const event = tag => command("models.list", { testEvent: { kind: "turn.event", ...identity, event: { type: "status", tag } } });
    await command("turn.start", { ...identity, text: "work" });
    await event("prompt_started"); await event("compaction_started");
    await command("turn.cancel", { sessionKey: identity.sessionKey });
    await event("prompt_started"); await event("compaction_started"); clock.advance(900_000);
    assert.equal(f.runtime.state.events(0).some(e => e.payload.kind === "turn.failure"), false, agent);
    assert.equal(clock.pendingCount, 0, "Stop owns cancellation; no model timeout is invented");
  }
});

test("Claude and Codex native compaction have one deadline without adding provider recovery", async t => {
  for (const agent of ["claude", "codex"]) {
    const clock = fakeDeadlineClock();
    const f = await fixture(t, "openrouter", agent, { noProvider: true, deadlineClock: clock, ignoreCancellation: true,
      limits: { compactionMs: 15_000 } });
    const identity = { sessionKey: agent, requestId: "native-compaction" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    await command("turn.start", { ...identity, text: "work" });
    await command("models.list", { testEvent: { kind: "turn.event", ...identity,
      event: { type: "status", tag: "compaction_started" } } });
    clock.advance(15_000);
    const failures = f.runtime.state.events(0).filter(e => e.payload.kind === "turn.failure");
    assert.equal(failures.length, 1, agent); assert.equal(failures[0].payload.code, "COMPACTION_TIMEOUT");
    assert.equal(failures[0].payload.retryable, false);
    assert.equal(f.requests.length, 0, "native engines own compaction; Orchestra adds no inference retry");
  }
});

test("Claude and Codex share ACP model inactivity supervision while native and MCP tools retain their own waits", async t => {
  for (const agent of ["claude", "codex"]) {
    const clock = fakeDeadlineClock();
    const f = await fixture(t, "openrouter", agent, { noProvider: true, deadlineClock: clock, ignoreCancellation: true,
      limits: { modelIdleMs: 10_000 } });
    const identity = { sessionKey: agent, requestId: "portable-idle" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    await command("turn.start", { ...identity, text: "work" });
    const event = value => command("models.list", { testEvent: { kind: "turn.event", ...identity, event: value } });
    const activity = value => command("models.list", { testEvent: { kind: "turn.activity", ...identity, activity: value } });
    await event({ type: "status", tag: "prompt_started" });
    await activity({ type: "tool_call", toolCallId: "native-or-mcp", status: "in_progress" });
    clock.advance(120_000);
    assert.equal(f.runtime.state.events(0).filter(e => e.payload.kind === "turn.failure").length, 0);
    await activity({ type: "tool_call", toolCallId: "native-or-mcp", status: "completed" });
    clock.advance(9_999);
    await event({ type: "text_delta", text: "progress", stream: "thought" });
    clock.advance(10_000);
    const failures = f.runtime.state.events(0).filter(e => e.payload.kind === "turn.failure");
    assert.equal(failures.length, 1); assert.equal(failures[0].payload.code, "MODEL_IDLE_TIMEOUT", agent);
    assert.equal(f.runtime.state.events(0).some(e => e.payload.kind === "turn.activity"), false, "private wait metadata never reaches the journal");
    assert.equal((await command("turn.start", { ...identity, requestId: "late", text: "work" })).status, 409);
  }
});

test("ACP model-idle watchdog fences delayed headers and ignores a late cancellation success", async t => {
  const clock = fakeDeadlineClock();
  const f = await fixture(t, "openrouter", "openrouter", { deadlineClock: clock, ignoreCancellation: true, limits: { modelIdleMs: 10_000 } });
  const identity = { sessionKey: "idle", requestId: "idle-turn" };
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, text: "work" } }, f.lease)).status, 200);
  let observed;
  const arrived = new Promise(resolve => { observed = resolve; });
  f.setHandler(() => observed());
  const sending = f.send();
  await arrived; clock.advance(10_000);
  assert.equal((await sending).status, 409);
  const terminal = f.runtime.state.events(0).filter(event => event.payload.kind === "turn.failure");
  assert.equal(terminal.length, 1); assert.equal(terminal[0].payload.code, "MODEL_IDLE_TIMEOUT");
  assert.equal(terminal[0].payload.retryable, false);
  const next = await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, requestId: "later", text: "again" } }, f.lease);
  assert.equal(next.status, 409); assert.equal((await next.json()).error.code, "MODEL_IDLE_TIMEOUT");
  assert.equal(f.requests.length, 1, "the admitted inference is never replayed");
});

test("ACP SSE heartbeats do not conceal model silence, and an ended protocol need not wait for EOF", async t => {
  const clock = fakeDeadlineClock();
  const f = await fixture(t, "openrouter", "openrouter", { deadlineClock: clock, limits: { modelIdleMs: 10_000 } });
  await f.post("/runtime/v1/request", { method: "turn.start", params: { sessionKey: "s", requestId: "stream", text: "work" } }, f.lease);
  let upstream;
  f.setHandler((_request, response) => { upstream = response; response.writeHead(200, { "Content-Type": "text/event-stream" }); response.write(": heartbeat\n\n"); });
  const response = await f.send(), reader = response.body.getReader();
  await reader.read(); clock.advance(9_999); upstream.write(": heartbeat\n\n"); await reader.read();
  clock.advance(1); await assert.rejects(reader.read());
  assert.equal(f.runtime.state.events(0).find(event => event.payload.kind === "turn.failure").payload.code, "MODEL_IDLE_TIMEOUT");
  const healthy = await fixture(t, "openrouter", "openrouter", { deadlineClock: fakeDeadlineClock() });
  await healthy.post("/runtime/v1/request", { method: "turn.start", params: { sessionKey: "s", requestId: "ended", text: "work" } }, healthy.lease);
  healthy.setHandler((_request, stream) => { stream.writeHead(200, { "Content-Type": "text/event-stream" }); stream.write('data: {"choices":[{"delta":{"content":"done"}}]}\n\ndata: [DONE]\n\n'); });
  assert.match(await (await healthy.send()).text(), /\[DONE\]/u, "SSE terminal data closes the downstream even while upstream retains its socket");
});

test("FR-RUNTIME-008/009: compaction inference has its absolute deadline without a shorter model-idle timeout", async t => {
  for (const finish of ["deadline", "completed"]) {
    const clock = fakeDeadlineClock();
    const f = await fixture(t, "openrouter", "openrouter", { deadlineClock: clock, ignoreCancellation: true,
      limits: { modelIdleMs: 10_000, compactionMs: 15_000 } });
    const identity = { sessionKey: "compact", requestId: "separate-deadlines" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    const event = tag => command("models.list", { testEvent: { kind: "turn.event", ...identity, event: { type: "status", tag } } });
    await command("turn.start", { ...identity, text: "work" });
    await event("compaction_started");
    let upstream, arrived;
    const arrival = new Promise(resolve => { arrived = resolve; });
    f.setHandler((_request, response) => { upstream = response; arrived(); });
    const summary = f.send();
    await arrival; clock.advance(10_000);
    assert.equal(f.runtime.state.events(0).some(frame => frame.payload.kind === "turn.failure"), false,
      "valid compaction work must not be stopped by the model-idle clock");
    if (finish === "deadline") {
      clock.advance(5_000);
      assert.equal((await summary).status, 499, "the absolute deadline aborts the in-flight provider request");
      assert.equal(f.runtime.state.events(0).find(frame => frame.payload.kind === "turn.failure").payload.code, "COMPACTION_TIMEOUT");
    } else {
      upstream.writeHead(200); upstream.end('{"ok":true}');
      await (await summary).text();
      await event("compaction_completed");
      let continuationArrived;
      const continuationArrival = new Promise(resolve => { continuationArrived = resolve; });
      f.setHandler(() => continuationArrived());
      const continuation = f.send();
      await continuationArrival; clock.advance(10_000);
      assert.equal((await continuation).status, 409);
      assert.equal(f.runtime.state.events(0).find(frame => frame.payload.kind === "turn.failure").payload.code, "MODEL_IDLE_TIMEOUT",
        "ordinary inference resumes its model-idle supervision after compaction");
    }
  }
});

test("ACP compaction deadline covers pre-provider work and native summarizer failure prevents continuation", async t => {
  for (const failureKind of ["deadline", "http", "sse", "json", "size"]) {
    const failedProvider = failureKind !== "deadline";
    const clock = fakeDeadlineClock();
    const f = await fixture(t, "openrouter", "openrouter", { deadlineClock: clock, ignoreCancellation: true, limits: { compactionMs: 15_000 } });
    const identity = { sessionKey: "compact", requestId: "compact-turn" };
    const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
    await command("turn.start", { ...identity, text: "work" });
    await command("models.list", { testEvent: { kind: "turn.event", ...identity, event: { type: "status", tag: "compaction_started" } } });
    if (failedProvider) {
      f.setHandler((_request, response) => {
        response.writeHead(failureKind === "http" ? 400 : 200, { "Content-Type": failureKind === "sse" ? "text/event-stream" : "application/json" });
        response.end(failureKind === "sse" ? 'data: {"error":{"message":"summary failed"}}\n\ndata: [DONE]\n\n'
          : '{"error":{"message":"context too large to compact"}}');
      });
      const result = await f.send(undefined, failureKind === "size" ? Buffer.alloc(16 * 1024 * 1024 + 1) : BODY);
      assert.equal(result.status, failureKind === "size" ? 413 : failureKind === "http" ? 400 : 200);
      await result.text();
      await command("models.list", { testEvent: { kind: "turn.event", ...identity, event: { type: "status", tag: "compaction_completed" } } });
    } else clock.advance(15_000);
    const terminal = f.runtime.state.events(0).filter(event => event.payload.kind === "turn.failure");
    assert.equal(terminal.length, 1); assert.equal(terminal[0].payload.code,
      failureKind === "size" ? "PROVIDER_REQUEST_TOO_LARGE" : failedProvider ? "COMPACTION_FAILED" : "COMPACTION_TIMEOUT");
    assert.equal(terminal[0].payload.retryable, false);
    assert.equal((await f.send()).status, 409, "no continuation inference reaches the provider");
  }
});

/** Builds the deterministic inputs used by this script contract. */ async function fixture(t, kind = "openrouter", agent, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-provider-retry-"));
  const requests = [];
  let handler = (_request, response) => { response.writeHead(200); response.end('{"ok":true}'); };
  const upstream = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, body: Buffer.concat(chunks).toString(), authorization: request.headers.authorization });
    handler(request, response, requests.length);
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const runtimeEntry = join(root, "host.mjs");
  await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 if(request.method==='turn.start') globalThis.activeTurn=request.params;
 if(request.method==='turn.cancel' && ${options.ignoreCancellation === true}) {
  process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'turn.result',
   sessionKey:globalThis.activeTurn?.sessionKey,requestId:globalThis.activeTurn?.requestId,result:{status:'completed'}})+'\\n');
  return;
 }
 if(request.params?.testEvent) process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',...request.params.testEvent})+'\\n');
 const result={baseUrl:process.env.ORCHESTRA_${kind.toUpperCase()}_BASE_URL, token:process.env.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN,
 bridgeUrl:process.env.ORCHESTRA_AGENT_BRIDGE_URL, bridgeToken:process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN};
 process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:request.id,ok:true,result})+'\\n');
});`);
  const binding = { tenantId: "test", projectId: "retry", attemptId: "same-attempt" };
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ORCHESTRA_(OLLAMA|NVIDIA|OPENROUTER)_BASE_URL$/u.test(key)));
  delete environment.ORCHESTRA_ACP_AGENT;
  if (agent !== undefined) environment.ORCHESTRA_ACP_AGENT = agent;
  const runtime = await startRuntimeService({ binding, instanceId: "retry-test", configurationDigest: "same-model-and-provider",
    token: "runtime-test-auth-token", descriptorPath: join(root, "descriptor.json"), executable: process.execPath,
    runtimeEntry, cwd: root, environment: { ...environment, ...(options.noProvider ? {} : { [`ORCHESTRA_${kind.toUpperCase()}_BASE_URL`]: `${base}/v1` }), ORCHESTRA_AGENT_BRIDGE_URL: base,
      ...(options.limits === undefined ? {} : { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify(options.limits) }) } }, options);
  t.after(async () => {
    await runtime.stop();
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    const actual = await realpath(root);
    const suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-provider-retry-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  });
  const post = (path, body, lease) => fetch(`${runtime.baseUrl}${path}`, { method: "POST", headers: {
    Authorization: "Bearer runtime-test-auth-token", "Content-Type": "application/json",
    ...(lease === undefined ? {} : { "x-orchestra-runtime-lease": lease }),
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const attached = await post("/runtime/v1/attach", { binding, configurationDigest: "same-model-and-provider", controllerId: "controller:test",
    ...(options.noProvider ? {} : { provider: { kind, baseUrl: `${base}/v1`, token: TOKEN } }),
    ...(options.withoutBridge ? {} : { bridge: { baseUrl: base, token: "bridge-test-auth-token" } }) });
  assert.equal(attached.status, 200);
  const { lease } = await attached.json();
  const discovered = await post("/runtime/v1/request", { method: "models.list", params: {} }, lease);
  const { result: route } = await discovered.json();
  return { runtime, requests, upstream, route, post, lease, receiptRoot: root, /** Replaces the fixture transport handler for the next retry outcome. */ setHandler(value) { handler = value; },
    /** Reattaches the client to the retained provider session. */ reattach(provider) { return post("/runtime/v1/attach", { binding, configurationDigest: "same-model-and-provider", controllerId: "controller:replacement",
      provider: { kind, ...provider }, bridge: { baseUrl: base, token: "bridge-test-auth-token" } }); },
    /** Records input sent to the scripted backend session. */ send(signal, body = BODY) { return fetch(`${route.baseUrl}/chat/completions`, { method: "POST", headers: {
      Authorization: `Bearer ${route.token}`, "Content-Type": "application/json",
    }, body, signal: signal ?? AbortSignal.timeout(10000) }); } };
}

test("FR-RUNTIME-008: direct and proxied turns keep distinct first-response evidence across concurrent tools", async t => {
  const samples = [];
  for (const direct of [true, false]) {
    const f = await fixture(t, "openrouter", direct ? "codex" : "openrouter", { noProvider: direct });
    const identity = { sessionKey: "timing-session", requestId: direct ? "direct" : "proxy" };
    const command = async (method, params) => {
      const response = await f.post("/runtime/v1/request", { method, params }, f.lease);
      assert.equal(response.status, 200);
      await response.text();
    };
    const emit = (kind, payload) => command("models.list", { testEvent: { ...identity, kind, ...payload } });
    const tool = (id, status, privateFrame = false) => emit(privateFrame ? "turn.activity" : "turn.event",
      { [privateFrame ? "activity" : "event"]: { type: "tool_call", toolCallId: id, status } });
    await command("turn.start", { ...identity, text: "fixture" });
    await emit("turn.event", { event: { type: "status", tag: "turn_started" } });
    await wait(15);
    if (!direct) {
      // A loopback server delays the body after sending the headers.
      f.setHandler((_, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.flushHeaders();
        setTimeout(() => response.end('{"ok":true}'), 20);
      });
      assert.equal((await (await f.send()).json()).ok, true);
    }
    await tool("A", "pending");
    await tool("B", "in_progress");
    await wait(10);
    await tool("permission:first", "pending", true);
    await tool("B", "completed");
    await wait(10);
    await tool("permission:first", "completed", true);
    await tool("A", "completed");
    await emit("turn.result", { result: { status: "completed" } });
    const { turnTiming } = f.runtime.state.events(0).find(e => e.payload.kind === "turn.result");
    assert.equal(turnTiming.tools, 2);
    assert.equal(turnTiming.permissions, 1);
    assert.ok(turnTiming.permissionWaitMs > 0 && turnTiming.toolWaitMs > 0);
    if (direct) {
      assert.equal(turnTiming.firstActivityMs, turnTiming.firstToolMs);
      assert.ok(turnTiming.firstActivityMs > 0);
      assert.equal(turnTiming.providerWaitMs, undefined);
    } else {
      assert.ok(turnTiming.providerWaitMs >= 10);
      assert.equal(turnTiming.firstActivityMs, undefined);
    }
    samples.push({ diagnosticId: identity.requestId, code: "ACP_TURN_TIMING", durationMs: turnTiming.durationMs, counters: turnTiming });
  }
  const { bottlenecks, totals, totalAgentMs } = await turnTimingReport([...samples, ...samples]);
  assert.equal(bottlenecks.firstActivityTurns, 1);
  assert.equal(bottlenecks.measuredProviderTurns, 1);
  assert.equal(totals.toolWaitMs + totals.permissionWaitMs + bottlenecks.unclassifiedMs +
    bottlenecks.firstActivityMs + bottlenecks.providerWaitMs, totalAgentMs);
});

test("ADR-303: the saved request ceiling reaches the proxy and streamed frames consume one request", async t => {
  const f = await fixture(t);
  const start = (requestId, providerRequestLimit) => f.post("/runtime/v1/request", { method: "turn.start",
    params: { sessionKey: "settings-session", requestId, providerRequestLimit } }, f.lease);
  assert.equal((await start("invalid", 0)).status, 409);
  assert.equal(f.runtime.state.activeTurnKey(), undefined, "invalid settings cannot admit a turn");
  assert.equal((await start("limited", 2)).status, 200);
  f.setHandler((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    for (let index = 0; index < 20; index += 1) response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "chunk" } }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ usage: { prompt_tokens: 9_000_000, completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 9_000_000 } } })}\n\ndata: [DONE]\n\n`);
  });
  for (let index = 0; index < 2; index += 1) {
    const response = await f.send();
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal((await f.send()).status, 422);
  assert.equal(f.requests.length, 2, "the refused third request never reaches the provider");
  const exhausted = f.runtime.state.events(0).find(entry => entry.payload.event?.tag === "provider_budget_exhausted");
  assert.equal(exhausted.payload.event.breakdown.maximumProviderRequests, 2);
  assert.equal(exhausted.payload.event.budget, undefined, "legacy total-budget observations remain compatible");
  assert.equal(exhausted.payload.event.breakdown.inputTokens, 18_000_000, "streamed cache reads reach raw diagnostics once per response");
  assert.equal(exhausted.payload.event.breakdown.maximumInputTokens, undefined, "no hidden raw-token ceiling is advertised");
  f.runtime.state.observe({ kind: "turn.result", sessionKey: "settings-session", requestId: "limited", result: { status: "cancelled" } });
  assert.equal((await start("off", null)).status, 200);
  for (let index = 0; index < 3; index += 1) {
    const response = await f.send();
    assert.equal(response.status, 200);
    await response.text();
  }
});

test("P10RATELIMIT-01/ADR-340: a request beyond the captured rolling-minute pace waits for room before upstream; giving up ends the wait", async t => {
  const clock = fakeDeadlineClock();
  let paceScheduled, paceCancelled, paceId;
  /** Resolves with the delay of the next pace wait; model deadlines run far longer than one minute. */
  const nextPace = () => new Promise(resolve => { paceScheduled = resolve; });
  const providerClock = { now: clock.now,
    schedule(fn, delay) { const id = clock.schedule(fn, delay); if (delay <= 60_000) { paceId = id; paceScheduled?.(delay); } return id; },
    unschedule(id) { clock.unschedule(id); if (id === paceId) paceCancelled?.(); } };
  const f = await fixture(t, "openrouter", "openrouter", { providerClock, deadlineClock: providerClock });
  const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
  for (const providerRequestsPerMinute of [null, 0, 1.5, "60", 10_001]) {
    assert.equal((await command("turn.start", { sessionKey: "rate-session", requestId: "invalid", providerRequestsPerMinute })).status, 409);
    assert.equal(f.runtime.state.activeTurnKey(), undefined);
  }
  for (const providerRequestLimitScope of [null, "none", 1]) {
    assert.equal((await command("turn.start", { sessionKey: "rate-session", requestId: "invalid", providerRequestLimitScope })).status, 409);
    assert.equal(f.runtime.state.activeTurnKey(), undefined);
  }
  const request = { requestId: "rate-execution", binding: f.runtime.state.binding, receipt: { correlationId: "rate-journey" } };
  assert.equal((await command("execution.bind", { request })).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "rate-session", requestId: "rate-execution",
    providerRequestLimit: null, providerRequestsPerMinute: 2 })).status, 200);
  assert.equal((await f.send()).status, 200);
  assert.equal((await command("execution.input", { input: { inputId: "continued", receipt: { correlationId: "rate-journey" } } })).status, 200);
  f.runtime.state.observe({ kind: "turn.result", sessionKey: "rate-session", requestId: "rate-execution", result: { status: "completed" } });
  assert.equal((await command("turn.start", { sessionKey: "rate-session", requestId: "continued",
    providerRequestLimit: null, providerRequestsPerMinute: 999 })).status, 200);
  f.runtime.state.observe({ kind: "turn.event", sessionKey: "rate-session", requestId: "continued",
    event: { type: "status", tag: "turn_started" } });
  clock.advance(29_999);
  assert.equal((await f.send()).status, 200);
  // The continuation keeps the captured pace of two: the third request waits until the first leaves the minute.
  let paced = nextPace();
  const third = f.send();
  assert.equal(await paced, 30_001);
  assert.equal(f.requests.length, 2, "a waiting request has not reached the provider");
  clock.advance(30_001);
  assert.equal((await third).status, 200);
  assert.equal(f.requests.length, 3);
  // A request whose caller gives up while it waits never reaches the provider.
  paced = nextPace();
  const cancelled = new Promise(resolve => { paceCancelled = resolve; });
  const abandon = new AbortController();
  const fourth = f.send(abandon.signal).catch(error => error);
  assert.equal(await paced, 29_999);
  abandon.abort();
  await cancelled;
  await fourth;
  clock.advance(60_000);
  assert.equal(f.requests.length, 3);
  // Pacing never ends the execution.
  assert.equal(f.runtime.state.events(0).filter(entry => entry.payload.event?.tag === "provider_budget_exhausted").length, 0);
  assert.equal((await f.send()).status, 200);
});

test("P10RELIABILITY-01/ADR-340: requests waiting for the pace give up their slots, so other provider calls still go through", { timeout: 30_000 }, async t => {
  const clock = fakeDeadlineClock();
  let paced = 0, allWaiting;
  const waiting = new Promise(resolve => { allWaiting = resolve; });
  // Model deadlines run far longer than one minute, so short timers are the pace waits.
  const providerClock = { now: clock.now, unschedule: clock.unschedule,
    schedule(fn, delay) { const id = clock.schedule(fn, delay); if (delay <= 60_000 && ++paced === 9) allWaiting(); return id; } };
  const f = await fixture(t, "openrouter", "openrouter", { providerClock, deadlineClock: providerClock });
  const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
  assert.equal((await command("execution.bind", { request: { requestId: "slots-execution", binding: f.runtime.state.binding,
    receipt: { correlationId: "slots-journey" } } })).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "slots-session", requestId: "slots-execution",
    providerRequestLimit: null, providerRequestsPerMinute: 1 })).status, 200);
  assert.equal((await f.send()).status, 200);
  // Nine requests wait for the pace of one a minute: more than the eight requests a host forwards at a time.
  const abandon = new AbortController();
  const queued = Array.from({ length: 9 }, () => f.send(abandon.signal).catch(error => error));
  await waiting;
  const models = await fetch(`${f.route.baseUrl}/models`, { headers: { Authorization: `Bearer ${f.route.token}` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(models.status, 200, "a catalog request is not refused while requests wait for the pace");
  assert.equal(f.requests.length, 2, "the waiting requests have not reached the provider");
  abandon.abort();
  await Promise.all(queued);
});

test("P10RATELIMIT-01/ADR-340: under a token budget the request ceiling counts only while the provider reports no token use", async t => {
  const f = await fixture(t);
  const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
  const bind = requestId => command("execution.bind", { request: { requestId, binding: f.runtime.state.binding,
    receipt: { correlationId: `${requestId}-journey` } } });
  const send = async () => { const response = await f.send(); await response.text(); return response.status; };
  // A provider that reports token use is measured by the token budget, so the ceiling of two never stops it.
  assert.equal((await bind("reported-execution")).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "scope-session", requestId: "reported-execution",
    providerRequestLimit: 2, providerRequestLimitScope: "unreportedUsage" })).status, 200);
  f.setHandler((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 20 } }));
  });
  for (let index = 0; index < 4; index += 1) assert.equal(await send(), 200);
  f.runtime.state.observe({ kind: "turn.result", sessionKey: "scope-session", requestId: "reported-execution", result: { status: "completed" } });
  // A provider that reports nothing still stops at the ceiling.
  assert.equal((await bind("silent-execution")).status, 200);
  assert.equal((await command("turn.start", { sessionKey: "scope-session", requestId: "silent-execution",
    providerRequestLimit: 2, providerRequestLimitScope: "unreportedUsage" })).status, 200);
  f.setHandler((_request, response) => { response.writeHead(200, { "Content-Type": "application/json" }); response.end('{"choices":[]}'); });
  assert.deepEqual([await send(), await send(), await send()], [200, 200, 422]);
  assert.equal(f.requests.length, 6, "the refused request never reaches the provider");
  const exhausted = f.runtime.state.events(0).filter(entry => entry.payload.event?.tag === "provider_budget_exhausted");
  assert.equal(exhausted.length, 1);
  assert.deepEqual(exhausted[0].payload.event, { type: "status", tag: "provider_budget_exhausted",
    breakdown: { providerRequests: 2, inputTokens: 0, maximumProviderRequests: 2 } });
});

test("FR-RUNTIME-008/009: accepted bridge submission fences inference without ACP tool updates", async t => {
  const f = await fixture(t);
  const started = await f.post("/runtime/v1/request", { method: "turn.start",
    params: { sessionKey: "session-1", requestId: "request-1" } }, f.lease);
  assert.equal(started.status, 200);
  f.setHandler((request, response) => {
    assert.equal(request.url, "/agent/v1/updates");
    response.writeHead(202, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ eventRef: "event-1", attemptId: "same-attempt", kind: "submission" }));
  });
  const accepted = await fetch(`${f.route.bridgeUrl}/agent/v1/updates`, { method: "POST",
    headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "submission", summary: "private report" }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(accepted.status, 202);
  assert.equal((await f.send()).status, 409);
  const acceptedEvents = f.runtime.state.events(0).filter(entry =>
    entry.payload.event?.tag === "terminal_notification_accepted");
  assert.equal(acceptedEvents.length, 1);
  assert.deepEqual(acceptedEvents[0].payload.event, { type: "status", tag: "terminal_notification_accepted",
    kind: "submission", source: "bridge_receipt" });
  assert.equal(f.requests.filter(entry => entry.path === "/v1/chat/completions").length, 0);
  f.runtime.state.observe({ kind: "turn.result", sessionKey: "session-1", requestId: "request-1",
    result: { status: "cancelled" } });
  assert.equal((await f.send()).status, 409, "a finished turn cannot start inference without new admission");
  const continued = await f.post("/runtime/v1/request", { method: "turn.start",
    params: { sessionKey: "session-1", requestId: "request-2" } }, f.lease);
  assert.equal(continued.status, 200);
  f.setHandler((_request, response) => { response.writeHead(200); response.end('{"ok":true}'); });
  assert.equal((await f.send()).status, 200, "a later authorized turn is not fenced by the prior submission");

  // P10ACPDEEPREAD-01: the notifier retries a lost acknowledgement with the exact
  // same key and bytes; a second HTTP delivery must not imply a second Task effect.
  const replay = await fixture(t);
  let deliveries = 0, appends = 0, firstBody;
  replay.setHandler((request, response) => {
    assert.equal(request.url, "/agent/v1/updates");
    deliveries += 1;
    const body = replay.requests.at(-1).body;
    if (deliveries === 1) {
      firstBody = body; appends += 1;
      request.socket.destroy(); // The service accepted it, but its HTTP reply was lost.
      return;
    }
    assert.equal(body, firstBody, "the existing notifier reuses both the key and payload");
    response.writeHead(202, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ eventRef: "replayed-durable-event", attemptId: "same-attempt", kind: "submission" }));
  });
  assert.deepEqual(await deliverTerminalNotification("completion", { summary: "private-replay-report" }, {
    base: replay.route.bridgeUrl, token: replay.route.bridgeToken, previewEvidencePath: join(replay.receiptRoot, "absent-preview.jsonl"),
    wait: async () => {},
  }), { kind: "submission" });
  assert.equal(deliveries, 2); assert.equal(appends, 1);
  const receipts = await Promise.all((await readdir(replay.receiptRoot)).filter(name => name.startsWith("operation-"))
    .map(async name => JSON.parse(await readFile(join(replay.receiptRoot, name), "utf8"))));
  assert.equal(receipts.length, 2);
  const dispatched = receipts.find(value => value.state === "dispatching");
  const acceptedReplay = receipts.find(value => value.state === "terminalAccepted");
  assert.ok(dispatched); assert.ok(acceptedReplay);
  for (const field of ["requestIdentityHash", "requestDigest"]) {
    assert.match(dispatched[field], /^[a-f0-9]{64}$/u);
    assert.equal(dispatched[field], acceptedReplay[field], `${field} matches only the accepted exact replay`);
  }
  assert.equal(dispatched.attemptId, acceptedReplay.attemptId);
  assert.equal(dispatched.kind, acceptedReplay.kind);
  assert.equal(acceptedReplay.status, 202);
  assert.doesNotMatch(JSON.stringify(receipts), /private-replay-report|bridge-test-auth-token|terminal-[a-f0-9]{40}/u,
    "private custody stores hashes, never the report, key or credential");
});

test("FR-RUNTIME-008/009: accepted terminal receipt aborts in-flight inference", async t => {
  const f = await fixture(t);
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.start",
    params: { sessionKey: "session-1", requestId: "request-1" } }, f.lease)).status, 200);
  let sawProvider;
  let providerClosed;
  const providerStarted = new Promise(resolve => { sawProvider = resolve; });
  const providerStopped = new Promise(resolve => { providerClosed = resolve; });
  f.setHandler((request, response) => {
    if (request.url === "/v1/chat/completions") {
      response.once("close", providerClosed);
      sawProvider();
      return;
    }
    response.writeHead(202, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ eventRef: "event-2", attemptId: "same-attempt", kind: "submission" }));
  });
  const running = f.send();
  await Promise.race([providerStarted, wait(3_000).then(() => { throw new Error("provider did not start"); })]);
  const accepted = await fetch(`${f.route.bridgeUrl}/agent/v1/updates`, { method: "POST",
    headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "submission", summary: "private report" }), signal: AbortSignal.timeout(10_000) });
  assert.equal(accepted.status, 202);
  await Promise.race([providerStopped, wait(3_000).then(() => { throw new Error("provider was not aborted"); })]);
  const outcome = await Promise.allSettled([running]);
  assert.notEqual(outcome[0].status === "fulfilled" ? outcome[0].value.status : 0, 200);
});

test("FR-RUNTIME-008: only a controller-admitted media turn sets the private adapter hint", async t => {
  const f = await fixture(t, "custom", "custom");
  const flags = [];
  f.setHandler((req, res) => { flags.push(req.headers["x-orchestra-media-project"]); res.end("{}"); });
  const send = () => fetch(`${f.route.baseUrl}/chat/completions`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.token}`, "X-Orchestra-Media-Project": "1" }, body: BODY });
  const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
  const normal = { sessionKey: "normal", requestId: "a" };
  assert.equal((await command("turn.start", { ...normal, mediaProject: "true" })).status, 200);
  assert.equal((await send()).status, 200);
  await command("models.list", { testEvent: { kind: "turn.result", ...normal, result: { status: "completed" } } });
  assert.equal((await command("turn.start", { sessionKey: "media", requestId: "b", mediaProject: true })).status, 200);
  assert.equal((await send()).status, 200);
  assert.deepEqual(flags, [undefined, "1"]);
});

test("FR-RUNTIME-008: media allowance is turn-bound, trims prior screenshots and never forwards a project flag to Ollama", async t => {
  const f = await fixture(t, "ollama", "ollama");
  const MiB = 1024 * 1024;
  const id = { sessionKey: "media", requestId: "r1" };
  const command = (method, params) => f.post("/runtime/v1/request", { method, params }, f.lease);
  assert.equal((await command("turn.start", { ...id, mediaProject: true })).status, 200);
  const seen = [];
  f.setHandler((req, res) => { seen.push(req.headers["x-orchestra-media-project"]); res.end("{}"); });
  // 14 PNGs like the observed browser history, already larger than the previous ceiling.
  const image = size => ({ type: "image_url", image_url: { url: "data:image/png;base64," + "ABCD".repeat(size) } });
  const history = Array.from({ length: 14 }, (_, i) => ({ role: "tool", tool_call_id: "id" + i, content: [image(320_000)] }));
  const body = JSON.stringify({ model: MODEL, messages: history });
  assert.ok(body.length > 16 * MiB);
  assert.equal((await f.send(undefined, body)).status, 200);
  assert.equal(f.requests[0].body.length, body.length);
  assert.equal((await f.send(undefined, JSON.stringify({ model: MODEL, messages: [
    ...history, ...history, ...history, { role: "user", content: "Compare them" },
  ] }))).status, 200);
  assert.ok(f.requests[1].body.length < 32 * MiB);
  assert.ok(f.requests[1].body.endsWith('"Compare them"}]}'));
  assert.deepEqual(seen, [undefined, undefined]);
  const trace = f.runtime.state.events(0).find(e => e.payload.event?.tag === "provider_request_size").payload.event;
  assert.equal(trace.limitBytes, 64 * MiB);
  assert.ok(trace.removedImages > 0);
  assert.equal(trace.sentBytes, f.requests[1].body.length);
  assert.ok(!JSON.stringify(trace).includes("base64"));
  const refused = await f.send(undefined, Buffer.alloc(64 * MiB + 1));
  assert.equal(refused.status, 413);
  assert.deepEqual((await refused.json()).error, { code: "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE",
    limitBytes: 64 * MiB, retryable: false, attempts: 0 });
  assert.equal(f.requests.length, 2);
});

test("FR-RUNTIME-008/009: provider context has its own byte budget and a typed nonretryable size error", async t => {
  const f = await fixture(t);
  const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "x".repeat(1024 * 1024) }] });
  assert.equal((await f.send(undefined, body)).status, 200);
  assert.equal(f.requests[0].body, body);
  const tooLarge = "sensitive-canary:" + "x".repeat(16 * 1024 * 1024);
  const response = await f.send(undefined, tooLarge);
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE",
    retryable: false, attempts: 0, limitBytes: 16 * 1024 * 1024 } });
  assert.equal(f.requests.length, 1, "oversized requests never reach the provider or retry");
  const chunked = await new Promise((resolve, reject) => {
    const request = httpRequest(`${f.route.baseUrl}/chat/completions`, { method: "POST",
      headers: { Authorization: `Bearer ${f.route.token}`, "Content-Type": "application/json" } }, response => {
      let body = ""; response.setEncoding("utf8"); response.on("data", part => { body += part; });
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    });
    request.on("error", reject); request.setTimeout(10000, () => request.destroy(new Error("fixture timeout")));
    request.write(tooLarge.slice(0, 1024)); request.end(tooLarge.slice(1024));
  });
  assert.equal(chunked.status, 413, "a chunked request also receives the typed rejection");
  assert.equal(chunked.body.error.code, "ACP_RUNTIME_PROVIDER_REQUEST_TOO_LARGE");
  assert.equal(f.requests.length, 1);
  assert.equal((await f.send()).status, 200, "the rejected request does not poison the runtime");
  const control = await fetch(`${f.runtime.baseUrl}/runtime/v1/attach`, { method: "POST",
    headers: { Authorization: "Bearer runtime-test-auth-token", "Content-Type": "application/json" },
    body, signal: AbortSignal.timeout(10000) });
  assert.equal(control.status, 409);
  assert.equal((await control.json()).error.code, "ACP_RUNTIME_REQUEST_FRAME_TOO_LARGE",
    "provider budget changes do not enlarge the control-message bound");
});

test("FR-COST-003/FR-RUNTIME-008: the proxy refuses a runaway inference before another provider call", async t => {
  const f = await fixture(t, "ollama", "ollama");
  // ADR-304 retires the hidden raw-token ceiling; this refusal now follows the human's request setting.
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.start",
    params: { sessionKey: "ollama-session", requestId: "limited", providerRequestLimit: 3 } }, f.lease)).status, 200);
  f.setHandler((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ usage: { prompt_tokens: 400_000, completion_tokens: 1 } }));
  });
  for (let call = 0; call < 3; call += 1) {
    const response = await f.send();
    assert.equal(response.status, 200);
    await response.text();
  }
  const refused = await f.send();
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } });
  assert.equal(f.requests.length, 3, "no fourth request reaches Ollama");
});

for (const kind of ["openrouter", "ollama"]) test(`FR-RUNTIME-007/009: ${kind} retries a temporary rejection with the exact model and request`, async t => {
  const f = await fixture(t, kind);
  f.setHandler((_request, response, count) => {
    response.writeHead(count === 1 ? 503 : 200, { "Content-Type": "application/json" });
    response.end(count === 1 ? '{"error":"temporarily unavailable"}' : '{"reply":"once"}');
  });
  const result = await f.send();
  assert.equal(result.status, 200);
  assert.equal(await result.text(), '{"reply":"once"}');
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(request => request.path === "/v1/chat/completions" && request.body === BODY));
  if (kind === "openrouter") assert.ok(f.requests.every(request => request.authorization === `Bearer ${TOKEN}`));
});

test("FR-RUNTIME-008: retries stop after three attempts and retain the final provider error", async t => {
  const f = await fixture(t);
  f.setHandler((_request, response) => { response.writeHead(503, { "Retry-After": "0", "Content-Type": "application/json" }); response.end('{"error":{"message":"provider still overloaded"}}'); });
  const response = await f.send();
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "0");
  assert.equal(await response.text(), '{"error":{"message":"provider still overloaded"}}');
  assert.equal(f.requests.length, 3);
});

test("FR-RUNTIME-008/009: admitted OpenCode owns inference retries without multiplying proxy attempts", async t => {
  for (const agent of ["ollama", "nvidia", "openrouter", "custom"]) {
    const f = await fixture(t, agent, agent);
    f.setHandler((_request, response) => {
      response.writeHead(503, { "Retry-After": "0" }); response.end("upstream busy");
    });
    // Model V2's ten retries: eleven client calls must cause eleven,
    // not thirty-three, provider calls. The installed acceptance exercises OpenCode.
    for (let attempt = 1; attempt <= 11; attempt++) {
      const response = await f.send();
      assert.equal(response.status, 503);
      assert.equal(await response.text(), "upstream busy");
      assert.equal(f.requests.length, attempt);
    }
    f.setHandler((_request, response) => response.end("continued in the same runtime"));
    assert.equal(await (await f.send()).text(), "continued in the same runtime");
    assert.ok(f.requests.every(request => request.body === BODY));
    assert.equal(providerRetryOwner(agent, "GET"), "orchestra", "catalog reads retain their separate budget");
  }
  for (const agent of [undefined, "codex", "claude", "copilot", "untrusted-value"]) {
    assert.equal(providerRetryOwner(agent, "POST"), "orchestra");
  }
});

test("FR-RUNTIME-008/009: a retry uses the reattached adapter without changing the selected model", async t => {
  const f = await fixture(t);
  const freshToken = "provider-adapter-00000000-0000-0000-0000-000000000002";
  const received = [];
  const replacement = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({ body, authorization: request.headers.authorization });
    response.end("new adapter, same model");
  });
  await new Promise(resolve => replacement.listen(0, "127.0.0.1", resolve));
  t.after(async () => { replacement.closeAllConnections(); await new Promise(resolve => replacement.close(resolve)); });
  let first;
  const observed = new Promise(resolve => { first = resolve; });
  f.setHandler((_request, response) => { response.writeHead(429, { "Retry-After": "0" }); response.end("temporary"); first(); });
  const sending = f.send();
  await observed;
  assert.equal((await f.reattach({ baseUrl: `http://127.0.0.1:${replacement.address().port}/v1`, token: freshToken })).status, 200);
  assert.equal(await (await sending).text(), "new adapter, same model");
  assert.equal(f.requests.length, 1);
  assert.deepEqual(received, [{ body: BODY, authorization: `Bearer ${freshToken}` }]);
});

test("FR-RUNTIME-008: permanent rejection and long cooldown are returned without retry", async t => {
  const f = await fixture(t);
  for (const status of [400, 401, 402, 403, 404, 410, 413, 422, 429, 499]) {
    const before = f.requests.length;
    f.setHandler((_request, response) => { response.writeHead(status, { ...(status === 429 ? { "Retry-After": "60" } : {}) }); response.end(`provider-${status}`); });
    const response = await f.send();
    assert.equal(response.status, status);
    assert.equal(await response.text(), `provider-${status}`);
    assert.equal(f.requests.length, before + 1);
    if (status === 429) assert.equal(response.headers.get("retry-after"), "60");
  }
});

test("FR-RUNTIME-008: a pre-response socket failure retries but exhausted connections expose their cause", async t => {
  const f = await fixture(t);
  f.setHandler((request, response, count) => {
    if (count === 1) request.socket.destroy();
    else { response.writeHead(200); response.end("recovered"); }
  });
  assert.equal(await (await f.send()).text(), "recovered");
  assert.equal(f.requests.length, 2);
  f.upstream.closeAllConnections();
  await new Promise(resolve => f.upstream.close(resolve));
  const response = await f.send();
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.code, "ACP_RUNTIME_PROVIDER_UNAVAILABLE");
  assert.equal(error.retryable, true);
  assert.equal(error.causeCode, "ECONNREFUSED");
  assert.equal(error.attempts, 3);
});

test("FR-RUNTIME-008: a broken delivered stream and MCP tool request are never replayed", async t => {
  const f = await fixture(t);
  f.setHandler((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write("data: first\n\n");
    setTimeout(() => response.destroy(), 50);
  });
  const response = await f.send();
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /data: first/u);
  await assert.rejects(reader.read());
  assert.equal(f.requests.length, 1);
  f.setHandler(request => request.socket.destroy());
  const tool = await fetch(`${f.route.bridgeUrl}/agent/v1/test`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json",
  }, body: "{}", signal: AbortSignal.timeout(10000) });
  assert.equal(tool.status, 503);
  assert.equal((await tool.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
  assert.equal(f.requests.filter(request => request.path === "/agent/v1/test").length, 1);
  f.setHandler((_request, response) => { response.writeHead(200); response.end('{"recovered":true}'); });
  const next = await fetch(`${f.route.bridgeUrl}/agent/v1/next-read`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json",
  }, body: "{}", signal: AbortSignal.timeout(1000) });
  assert.equal(next.status, 200, "one uncertain request cannot strand future independent reads");
  assert.equal(f.requests.filter(request => request.path === "/agent/v1/test").length, 1, "uncertain request is not replayed");
});

test("P10MANAGERHOST-03/FR-RUNTIME-008: aborted MCP lifecycle and discovery cannot leave an uncertain tool-effect receipt", async t => {
  const f = await fixture(t);
  f.setHandler(request => request.socket.destroy());
  const send = async (method, id, httpMethod = "POST") => fetch(`${f.route.bridgeUrl}/agent/v1/mcp/bundled%3Afixture`, {
    method: httpMethod, headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
    ...(httpMethod === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) } : {}),
    signal: AbortSignal.timeout(10000),
  });
  for (const httpMethod of ["GET", "DELETE"]) {
    const response = await send(undefined, undefined, httpMethod);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_MCP_READ_FAILED", retryable: true } });
    assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), [],
      `${httpMethod} lifecycle request must not strand future Manager readiness`);
  }
  for (const [index, method] of ["initialize", "notifications/initialized", "ping", "tools/list",
    "resources/list", "resources/templates/list", "prompts/list",
    // P10ACPREVIEW-01: reads of a resource, prompt or completion run no tool either.
    "resources/read", "prompts/get", "completion/complete"].entries()) {
    const response = await send(method, index + 1);
    assert.equal(response.status, 503);
    assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), [],
      `${method} must not strand future Manager readiness`);
  }
  // P10ACPREVIEW-01: a client notification, such as the cancel sent when a turn stops, carries no ID and runs no tool.
  for (const method of ["notifications/cancelled", "notifications/progress", "notifications/roots/list_changed"]) {
    const response = await fetch(`${f.route.bridgeUrl}/agent/v1/mcp/bundled%3Afixture`, { method: "POST",
      headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params: {} }), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 503);
    assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), [],
      `${method} must not strand future Manager readiness`);
  }
  const tool = await fetch(`${f.route.bridgeUrl}/agent/v1/mcp/bundled%3Afixture`, { method: "POST",
    headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call",
      params: { name: "corpus_search", arguments: {}, annotations: { readOnlyHint: true } } }),
    signal: AbortSignal.timeout(10000) });
  assert.equal(tool.status, 503);
  assert.equal((await tool.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
  assert.equal((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")).length, 1,
    "an uncertain tool call still retains its effect fence");
  // P10ACPDEEPREAD-01: owned REST reads are tools too, but have no project effect to reconcile.
  const request = async (path, method = "POST") => fetch(`${f.route.bridgeUrl}${path}`, {
    method, headers: { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" },
    ...(method === "POST" ? { body: JSON.stringify({ requestId: "fixture-read", arguments: {} }) } : {}),
    signal: AbortSignal.timeout(10000),
  });
  const effectReceipts = () => readdir(f.receiptRoot).then(files => files.filter(name => name.startsWith("operation-")).sort());
  // P10OWNEDREADRECOVERY-01: an unidentified old receipt stays fenced regardless of new read classifications.
  const legacyPath = join(f.receiptRoot, "operation-00000000-0000-4000-8000-000000000001.json");
  const legacyReceipt = JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" });
  await writeFile(legacyPath, legacyReceipt);
  const retainedEffect = await effectReceipts();
  for (const command of ["get_project_context", "list_work", "read_project_context", "get_work", "plan_read", "get_playbook", "diagram_list", "diagram_read", "design_list", "design_read",
    "design_themes", "design_templates", "review_assets"]) {
    const path = `/agent/v1/manager/${command}`;
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_MCP_READ_FAILED", retryable: true } });
    assert.deepEqual(await effectReceipts(), retainedEffect, `${command} adds no effect fence and preserves the earlier uncertain tool`);
    assert.equal(f.requests.filter(value => value.path === path).length, 1, "failed reads are not automatically replayed");
  }
  for (const path of ["/agent/v1/task/context?section=contract&part=0", "/agent/v1/task/related?workItemId=related"]) {
    const response = await request(path, "GET");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_MCP_READ_FAILED", retryable: true } });
    assert.deepEqual(await effectReceipts(), retainedEffect, "query parameters do not turn an exact owned read into an effect");
  }
  for (const route of ["corpus/search", "corpus/fetch", "reports/read", "artifacts/list", "artifacts/read",
    "diagrams/list", "diagrams/read", "designs/list", "designs/read", "designs/skill", "engineering/skill", "diagnostics/read_trace", "diagnostics/investigate_failure",
    "designs/image", "designs/target"]) {
    const path = `/agent/v1/${route}`;
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_MCP_READ_FAILED", retryable: true } });
    assert.deepEqual(await effectReceipts(), retainedEffect, `${route} adds no effect fence and preserves uncertain earlier effects`);
    assert.equal(f.requests.filter(value => value.path === path).length, 1, "failed owned reads are not automatically replayed");
  }
  for (const [path, method] of [["/agent/v1/manager/delegate_work", "POST"], ["/agent/v1/manager/design_save", "POST"],
    ["/agent/v1/corpus/repository-reference", "POST"], ["/agent/v1/corpus/search-extra", "POST"],
    ["/agent/v1/corpus/search", "GET"], ["/agent/v1/artifacts/read", "DELETE"]]) {
    const before = (await effectReceipts()).length;
    const mutation = await request(path, method);
    assert.equal(mutation.status, 503);
    const { error } = await mutation.json();
    assert.deepEqual([error.code, error.retryable], ["ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN", false]);
    assert.match(error.message, /may or may not have taken effect, and it was not repeated/u, "ADR-388: the agent reads what to check");
    assert.equal((await effectReceipts()).length, before + 1, `${method} ${path} keeps its receipt for the record`);
  }
  const retainedMutations = await effectReceipts();
  f.setHandler((_request, response) => { response.writeHead(200); response.end("{}"); });
  assert.equal((await request("/agent/v1/manager/list_work")).status, 200, "a later independent read still succeeds");
  assert.deepEqual(await effectReceipts(), retainedMutations, "successful read does not reconcile the earlier mutation");
  assert.equal(await readFile(legacyPath, "utf8"), legacyReceipt, "existing unidentified receipt is never reclassified or rewritten");
});

test("FR-RUNTIME-008: late MCP failure cannot erase a replacement bridge", async t => {
  const f = await fixture(t);
  let release, observed;
  const arrived = new Promise(resolve => { observed = resolve; });
  f.setHandler(request => { release = () => request.socket.destroy(); observed(); });
  const read = () => fetch(`${f.route.bridgeUrl}/agent/v1/test`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json",
  }, body: "{}", signal: AbortSignal.timeout(1000) });
  const old = read();
  await arrived;
  await f.reattach({ baseUrl: `http://127.0.0.1:${f.upstream.address().port}/v1`, token: TOKEN });
  release();
  assert.equal((await old).status, 503);
  f.setHandler((_request, response) => { response.writeHead(200); response.end("{}"); });
  assert.equal((await read()).status, 200);
  assert.equal(f.requests.length, 2);
});

test("FR-RUNTIME-008: a lost MCP reply drains within its deadline and cannot strand the next read", async t => {
  const clock = fakeDeadlineClock();
  const f = await fixture(t, "openrouter", undefined, { deadlineClock: clock });
  const headers = { Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json" };
  for (const path of ["/agent/v1/corpus/search", "/agent/v1/cancelled"]) {
    let arrived, closed;
    const seen = new Promise(resolve => { arrived = resolve; });
    const disconnected = new Promise(resolve => { closed = resolve; });
    f.setHandler((_request, response) => { response.once("close", closed); arrived(); });
    const controller = new AbortController();
    const pending = fetch(`${f.route.bridgeUrl}${path}`, { method: "POST", headers, body: "{}", signal: controller.signal });
    await seen;
    controller.abort();
    await assert.rejects(pending);
    if (path === "/agent/v1/cancelled") clock.advance(125_000);
    await disconnected;
    assert.equal((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")).length,
      path === "/agent/v1/corpus/search" ? 0 : 1,
      "a cancelled owned read leaves no operation receipt; an unknown request retains its fence");
  }
  const [uncertainName] = (await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-"));
  const uncertainBefore = JSON.parse(await readFile(join(f.receiptRoot, uncertainName), "utf8"));
  assert.equal(uncertainBefore.state, "dispatching");
  f.setHandler((_request, response) => { response.writeHead(200); response.end("{}"); });
  const next = await fetch(`${f.route.bridgeUrl}/agent/v1/next`, { method: "POST", headers, body: "{}", signal: AbortSignal.timeout(1000) });
  assert.equal(next.status, 200);
  assert.deepEqual(f.requests.map(request => request.path), ["/agent/v1/corpus/search", "/agent/v1/cancelled", "/agent/v1/next"]);
  const receipts = [];
  for (const name of (await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-"))) {
    try { receipts.push({ name, value: JSON.parse(await readFile(join(f.receiptRoot, name), "utf8")) }); }
    catch (error) { if (error.code !== "ENOENT") throw error; } // An observed reply may finish its asynchronous cleanup.
  }
  assert.deepEqual(receipts.find(receipt => receipt.name === uncertainName)?.value, uncertainBefore,
    "later requests do not clear or rewrite an uncertain earlier effect");
  assert.equal(receipts.filter(receipt => receipt.value.state === "dispatching").length, 1);
  for (const receipt of receipts.filter(receipt => receipt.name !== uncertainName)) {
    assert.equal(receipt.value.state, "observed");
    assert.equal(receipt.value.status, 200, "a successful reply can still be present until its asynchronous unlink finishes");
  }
});

for (const outcome of ["renewed", "deadline", "callerCancelled", "turnStopped"]) {
  test("P10MCPCONTROLLER-01: expired controller waits within the tool budget: " + outcome, async t => {
    const clock = fakeDeadlineClock();
    const waiting = Promise.withResolvers(), released = Promise.withResolvers();
    let waitTimer;
    const deadlineClock = {
      ...clock,
      schedule(fn, delay) {
        const id = clock.schedule(fn, delay);
        if (delay === 30_000) { waitTimer = id; waiting.resolve(); }
        return id;
      },
      unschedule(id) { clock.unschedule(id); if (id === waitTimer) released.resolve(); },
    };
    const f = await fixture(t, "openrouter", "codex", { noProvider: true, deadlineClock, limits: { toolCallMs: 30_000 } });
    const identity = { sessionKey: "browser", requestId: "waiting-for-controller" };
    assert.equal((await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, text: "work" } }, f.lease)).status, 200);
    const baseline = Date.now();
    f.runtime.state.now = () => baseline + 20_000 + clock.now();
    assert.equal(f.runtime.state.controllerAvailable(), false, "simulate a delayed heartbeat without a real sleep");
    const abort = new AbortController();
    const headers = { Authorization: "Bearer " + f.route.bridgeToken, "Content-Type": "application/json" };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "effectful" } });
    const call = fetch(f.route.bridgeUrl + "/agent/v1/mcp/playwright", { method: "POST", headers, body, signal: abort.signal });
    const result = call.then(response => ({ response }), error => ({ error }));
    await waiting.promise;
    clock.advance(5_001);
    assert.equal(f.requests.length, 0, "nothing is dispatched at the former five-second cutoff");
    assert.equal(clock.pendingCount, 1, "the original tool allowance still bounds this wait");
    if (outcome === "renewed") {
      assert.equal((await f.post("/runtime/v1/heartbeat", {}, f.lease)).status, 200);
      const { response } = await result;
      assert.equal(response.status, 200); await response.text();
      assert.equal(f.requests.length, 1, "the original call dispatches exactly once after renewal");
    } else {
      if (outcome === "deadline") clock.advance(24_999);
      else if (outcome === "callerCancelled") abort.abort();
      else assert.equal((await f.post("/runtime/v1/request", { method: "turn.cancel", params: { sessionKey: identity.sessionKey } }, f.lease)).status, 200);
      const { response, error } = await result;
      if (outcome === "callerCancelled") assert.ok(error);
      else {
        assert.equal(response.status, outcome === "deadline" ? 503 : 409);
        const receipt = await response.json();
        assert.equal(receipt.error.code, outcome === "deadline" ? "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE" : "ACP_RUNTIME_MCP_REQUEST_ABORTED");
        if (outcome === "deadline") assert.equal(receipt.error.delivery, "notDispatched");
      }
      await released.promise;
      assert.equal((await f.post("/runtime/v1/heartbeat", {}, f.lease)).status, 200);
      assert.equal(f.requests.length, 0, "later renewal cannot dispatch a timed-out or cancelled call");
      assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), []);
    }
    assert.equal(clock.pendingCount, 0, "waiting and drain deadlines are released");
  });
}

test("P10MCPCONTROLLER-01: Stop preserves the single response of an already dispatched effect", async t => {
  const clock = fakeDeadlineClock();
  const f = await fixture(t, "openrouter", "codex", { noProvider: true, deadlineClock: clock, limits: { toolCallMs: 30_000 } });
  const identity = { sessionKey: "browser", requestId: "already-dispatched" };
  await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, text: "work" } }, f.lease);
  const arrived = Promise.withResolvers(); let upstream;
  f.setHandler((_request, response) => { upstream = response; arrived.resolve(); });
  const call = fetch(f.route.bridgeUrl + "/agent/v1/effect", { method: "POST", headers: {
    Authorization: "Bearer " + f.route.bridgeToken, "Content-Type": "application/json",
  }, body: "{}" });
  await arrived.promise;
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.cancel", params: { sessionKey: identity.sessionKey } }, f.lease)).status, 200);
  assert.equal(upstream.destroyed, false, "Stop cannot erase the outcome of an effect already sent");
  upstream.writeHead(200); upstream.end("{}");
  const response = await call; assert.equal(response.status, 200); await response.text();
  assert.equal(f.requests.length, 1); assert.equal(clock.pendingCount, 0);
});

test("P10MCPCONTROLLER-01: Stop still forwards MCP cancellation and session lifecycle", async t => {
  for (const method of ["POST", "GET", "DELETE"]) {
    const clock = fakeDeadlineClock(), waiting = Promise.withResolvers();
    const deadlineClock = { ...clock, schedule(fn, delay) {
      const id = clock.schedule(fn, delay); if (delay === 30_000) waiting.resolve(); return id;
    } };
    const f = await fixture(t, "openrouter", "codex", { noProvider: true, deadlineClock, limits: { toolCallMs: 30_000 } });
    const identity = { sessionKey: "browser-lifecycle", requestId: method };
    await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, text: "work" } }, f.lease);
    const baseline = Date.now(); f.runtime.state.now = () => baseline + 20_000 + clock.now();
    const call = fetch(f.route.bridgeUrl + "/agent/v1/mcp/playwright", { method, headers: {
      Authorization: "Bearer " + f.route.bridgeToken, "Content-Type": "application/json",
    }, ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 7 } }) } : {}) });
    await waiting.promise;
    assert.equal((await f.post("/runtime/v1/request", { method: "turn.cancel", params: { sessionKey: identity.sessionKey } }, f.lease)).status, 200);
    assert.equal((await f.post("/runtime/v1/heartbeat", {}, f.lease)).status, 200);
    const response = await call; assert.equal(response.status, 200); await response.text();
    assert.equal(f.requests.length, 1, method + " reaches its existing session after Stop");
    assert.equal(clock.pendingCount, 0);
    assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), []);
  }
});

test("FR-RUNTIME-008: missing MCP bridge returns bounded not-dispatched failure", async t => {
  const f = await fixture(t, "openrouter", undefined, { withoutBridge: true, bridgeWaitMs: 25 });
  const response = await fetch(`${f.route.bridgeUrl}/agent/v1/test`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json",
  }, body: "{}", signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: { code: "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE",
    retryable: true, delivery: "notDispatched" } });
  assert.equal(f.requests.length, 0);
  // ADR-388: a refused connection sends no request bytes, so an effectful call is not dispatched and leaves no receipt.
  const closed = createServer();
  await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  const reattached = await f.post("/runtime/v1/attach", { binding: { tenantId: "test", projectId: "retry", attemptId: "same-attempt" },
    configurationDigest: "same-model-and-provider", controllerId: "controller:refused",
    provider: { kind: "openrouter", baseUrl: `http://127.0.0.1:${f.upstream.address().port}/v1`, token: TOKEN },
    bridge: { baseUrl: `http://127.0.0.1:${closedPort}`, token: "bridge-test-auth-token" } });
  assert.equal(reattached.status, 200);
  const refused = await fetch(`${f.route.bridgeUrl}/agent/v1/manager/delegate_work`, { method: "POST", headers: {
    Authorization: `Bearer ${f.route.bridgeToken}`, "Content-Type": "application/json",
  }, body: JSON.stringify({ requestId: "refused-command" }), signal: AbortSignal.timeout(1000) });
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: { code: "ACP_RUNTIME_MCP_CONTROLLER_UNAVAILABLE",
    retryable: true, delivery: "notDispatched" } });
  assert.deepEqual((await readdir(f.receiptRoot)).filter(name => name.startsWith("operation-")), []);
});

test("FR-RUNTIME-008: cancellation interrupts retry backoff", async t => {
  const f = await fixture(t);
  let first;
  const observed = new Promise(resolve => { first = resolve; });
  f.setHandler((_request, response) => { response.writeHead(503); response.end("busy"); first(); });
  const controller = new AbortController();
  const sending = f.send(controller.signal);
  await observed;
  await wait(50);
  controller.abort();
  await assert.rejects(sending);
  await wait(600);
  assert.equal(f.requests.length, 1);
});

test("FR-RUNTIME-009: failure facts do not expose raw errors or make permanent failures retryable", () => {
  for (const code of ["ENOTFOUND", "CERT_HAS_EXPIRED", "UNRECOGNIZED_SECRET_VALUE"]) {
    const result = providerFailureDetails({ cause: { code, message: "secret-canary" } });
    assert.equal(result.retryable, false);
    assert.doesNotMatch(JSON.stringify(result), /secret-canary|UNRECOGNIZED_SECRET_VALUE/u);
  }
  assert.deepEqual(providerFailureDetails({ code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", providerCauseCode: undefined, providerAttempts: 1 }), { retryable: false, attempts: 1 });
  assert.deepEqual(providerFailureResponse({ code: "ACP_RUNTIME_PROVIDER_UNAVAILABLE", providerCauseCode: undefined, providerAttempts: 1 }),
    { status: 424, error: { code: "ACP_RUNTIME_PROVIDER_REQUEST_FAILED", retryable: false, attempts: 1 } });
  assert.deepEqual(providerFailureResponse({ name: "AbortError" }),
    { status: 499, error: { code: "ACP_RUNTIME_PROVIDER_ABORTED", retryable: false, causeCode: "ACP_RUNTIME_PROVIDER_ABORTED", attempts: 1 } });
  assert.equal(providerFailureResponse({ code: "ACP_RUNTIME_PROVIDER_BINDING_CHANGED" }).status, 409);
  assert.equal(providerFailureResponse({ cause: { code: "ECONNRESET" } }).status, 503);
  const permanent = providerFailureResponse({ cause: { code: "CERT_HAS_EXPIRED", message: "secret-canary" } });
  assert.equal(permanent.status, 424);
  assert.equal(permanent.error.causeCode, "CERT_HAS_EXPIRED");
  assert.doesNotMatch(JSON.stringify(permanent), /secret-canary/u);
});

test("FR-RUNTIME-008/009: stalled native shell quarantines its adapter even when cancellation never returns", async t => {
  let now = 0, serial = 0;
  const scheduled = new Map();
  const clock = { now: () => now,
    schedule(fn, delay) { const id = ++serial; scheduled.set(id, { fn, due: now + delay }); return id; },
    unschedule(id) { scheduled.delete(id); } };
  const advance = ms => {
    const until = now + ms;
    for (;;) {
      const next = [...scheduled].filter(([, v]) => v.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      now = next[1].due; scheduled.delete(next[0]); next[1].fn();
    }
    now = until;
  };
  const f = await fixture(t, "openrouter", undefined, { deadlineClock: clock, ignoreCancellation: true });
  const command = (method, params = {}) => f.post("/runtime/v1/request", { method, params }, f.lease);
  const identity = { sessionKey: "stalled-session", requestId: "stalled-turn" };
  assert.equal((await command("turn.start", { ...identity, text: "work" })).status, 200);
  const frame = { kind: "turn.event", ...identity, event: { type: "tool_call", toolCallId: "shell",
    status: "in_progress", kind: "execute", title: "tool.bash", executionTimeoutMs: 700_000 } };
  assert.equal((await command("models.list", { testEvent: frame })).status, 200);
  advance(710_000);
  const failure = f.runtime.state.events(0).filter(e => e.payload.kind === "turn.failure");
  assert.equal(failure.length, 1);
  assert.equal(failure[0].payload.code, "SHELL_TOOL_TIMEOUT");
  assert.equal(failure[0].payload.retryable, false);
  assert.equal(f.runtime.state.status().state, "failed");
  assert.equal(f.runtime.state.isActiveTurn(identity), false);
  // A delayed completion from the old adapter cannot overwrite timeout. The scripted cancel handler emits one.
  const health = await command("health");
  assert.equal(health.status, 200);
  assert.equal(f.runtime.state.events(0).filter(e => e.payload.kind === "turn.result").length, 0);
  const next = await command("turn.start", { ...identity, requestId: "duplicate-writer", text: "retry" });
  assert.equal(next.status, 409);
  assert.equal((await next.json()).error.code, "SHELL_TOOL_TIMEOUT");
  const inference = await f.send();
  assert.equal(inference.ok, false);
  const effect = await fetch(f.route.bridgeUrl + "/agent/v1/updates", { method: "POST", headers: {
    Authorization: "Bearer " + f.route.bridgeToken, "Content-Type": "application/json" }, body: '{"kind":"submission"}' });
  assert.equal(effect.status, 409);
  assert.equal((await effect.json()).error.code, "SHELL_TOOL_TIMEOUT");
  assert.equal(f.requests.length, 0, "neither inference nor MCP effects reached upstream");
  let observeExit;
  const exited = new Promise(resolve => { observeExit = resolve; });
  const fail = f.runtime.state.fail.bind(f.runtime.state);
  f.runtime.state.fail = code => { fail(code); if (code === "ACP_RUNTIME_HOST_EXITED") observeExit(); };
  advance(3_000);
  assert.equal(scheduled.size, 0, "cancellation cleanup has an independent finite deadline");
  let exitTimer;
  try {
    await Promise.race([exited, new Promise((_, reject) => {
      exitTimer = setTimeout(() => reject(new Error("owned adapter did not exit after cancellation deadline")), 5_000);
    })]);
  } finally { clearTimeout(exitTimer); }
  assert.equal(f.runtime.state.status().reasonCode, "SHELL_TOOL_TIMEOUT", "process exit cannot replace the original failure");
  assert.equal(f.runtime.state.events(0).filter(e => e.payload.kind === "turn.failure").length, 1);
});

/** Expose only retry waits to the fixture; model inactivity keeps its independent deadline. */
async function customRetryFixture(t, limits = {}) {
  const clock = fakeDeadlineClock(), delays = [];
  let notify;
  const deadlineClock = { now: clock.now, unschedule: clock.unschedule,
    schedule(fn, milliseconds) {
      const id = clock.schedule(fn, milliseconds);
      if (milliseconds <= 5000 || milliseconds > 10000 && milliseconds <= 60000) { delays.push(milliseconds); notify?.(); notify = undefined; }
      return id;
    } };
  const f = await fixture(t, "custom", "custom", { deadlineClock, providerClock: deadlineClock, limits });
  return { ...f, clock, async nextRetry() {
    if (delays.length === 0) await new Promise(resolve => { notify = resolve; });
    return delays.shift();
  } };
}
const unknownCustomError = JSON.stringify({ error: { code: "CUSTOM_MODEL_HTTP_400", message: "CUSTOM_MODEL_HTTP_400" } });

test("ADR-412/FR-RUNTIME-008/009: unidentified custom400 retries exact inference before output, then returns the final refusal", async t => {
  for (const succeeds of [true, false]) {
    const f = await customRetryFixture(t);
    f.setHandler((_request, response, count) => {
      const success = succeeds && count === 3;
      response.writeHead(success ? 200 : 400, { "Content-Type": "application/json", "X-Orchestra-Provider-Retryable": "true" });
      response.end(success ? '{"reply":"continued"}' : unknownCustomError);
    });
    const sending = f.send();
    assert.equal(await f.nextRetry(), 500); f.clock.advance(500);
    assert.equal(await f.nextRetry(), 1500); f.clock.advance(1500);
    const response = await sending;
    assert.equal(response.status, succeeds ? 200 : 400);
    assert.equal(await response.text(), succeeds ? '{"reply":"continued"}' : unknownCustomError);
    assert.equal(f.requests.length, 3);
    assert.ok(f.requests.every(request => request.body === BODY && request.path === "/v1/chat/completions"), "only the exact inference request repeats");
  }
  // An explicit native retry hint has one owner, even on the otherwise host-retryable 400.
  for (const hint of ["true", "false"]) {
    const f = await customRetryFixture(t);
    f.setHandler((_request, response) => {
      response.writeHead(400, { "X-Orchestra-Provider-Retryable": "true", "X-Should-Retry": hint });
      response.end(unknownCustomError);
    });
    const response = await f.send();
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("x-should-retry"), hint);
    assert.equal(f.requests.length, 1, "native retries never multiply the custom proxy allowance");
  }
  // A detailed rejection and a disabled retry allowance each return immediately.
  for (const [customRequestRetries, marker] of [[0, "true"], [2, "false"], [2, undefined]]) {
    const f = await customRetryFixture(t, { customRequestRetries });
    f.setHandler((_request, response) => {
      response.writeHead(400, { ...(marker === undefined ? {} : { "X-Orchestra-Provider-Retryable": marker }) });
      response.end(unknownCustomError);
    });
    assert.equal((await f.send()).status, 400); assert.equal(f.requests.length, 1);
  }
});

test("ADR-412/FR-COST-003: automatic retries consume the captured request budget before every upstream attempt", async t => {
  const f = await customRetryFixture(t);
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.start", params: {
    sessionKey: "custom-budget", requestId: "one-request", providerRequestLimit: 1,
  } }, f.lease)).status, 200);
  f.setHandler((_request, response) => {
    response.writeHead(400, { "X-Orchestra-Provider-Retryable": "true" }); response.end(unknownCustomError);
  });
  const sending = f.send();
  assert.equal(await f.nextRetry(), 500); f.clock.advance(500);
  const response = await sending;
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: { code: "TURN_LIMIT_EXCEEDED", retryable: false } });
  assert.equal(f.requests.length, 1, "budget exhaustion is not converted into a provider error or another upstream call");
  assert.equal(f.runtime.state.events(0).filter(frame => frame.payload.event?.tag === "provider_budget_exhausted").length, 1);
});

test("ADR-412/FR-RUNTIME-008: Stop cancels custom retry backoff and a provider change cannot inherit the400 allowance", async t => {
  const f = await customRetryFixture(t);
  const identity = { sessionKey: "custom-stop", requestId: "stopped-backoff" };
  await f.post("/runtime/v1/request", { method: "turn.start", params: identity }, f.lease);
  f.setHandler((_request, response) => { response.writeHead(400, { "X-Orchestra-Provider-Retryable": "true" }); response.end(unknownCustomError); });
  const sending = f.send();
  assert.equal(await f.nextRetry(), 500);
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.cancel", params: { sessionKey: identity.sessionKey } }, f.lease)).status, 200);
  assert.equal((await sending).status, 499, "the supported Stop command aborts backoff while its HTTP client remains connected");
  f.clock.advance(5000); assert.equal(f.requests.length, 1);
  const other = await fixture(t, "openrouter", "openrouter");
  other.setHandler((_request, response) => { response.writeHead(400, { "X-Orchestra-Provider-Retryable": "true" }); response.end(unknownCustomError); });
  assert.equal((await other.send()).status, 400); assert.equal(other.requests.length, 1);
});

test("ADR-412/FR-COST-003: a retry waits for the captured request pace without spending model inactivity time", async t => {
  const f = await customRetryFixture(t, { modelIdleMs: 10000 });
  assert.equal((await f.post("/runtime/v1/request", { method: "turn.start", params: {
    sessionKey: "custom-pace", requestId: "paced-retry", providerRequestLimit: 3, providerRequestsPerMinute: 1,
  } }, f.lease)).status, 200);
  f.setHandler((_request, response, count) => {
    response.writeHead(count === 1 ? 400 : 200, { "X-Orchestra-Provider-Retryable": "true" });
    response.end(count === 1 ? unknownCustomError : '{"reply":"paced"}');
  });
  const sending = f.send();
  assert.equal(await f.nextRetry(), 500); f.clock.advance(500);
  assert.equal(await f.nextRetry(), 59500); assert.equal(f.requests.length, 1);
  f.clock.advance(59500);
  const response = await sending;
  assert.equal(response.status, 200); assert.equal(f.requests.length, 2);
  assert.equal(f.runtime.state.events(0).some(frame => frame.payload.code === "MODEL_IDLE_TIMEOUT"), false);
});

test("ADR-412/FR-RUNTIME-008: a terminal turn during backoff releases only a newly admitted successor", async t => {
  for (const kind of ["turn.result", "turn.failure"]) {
    const f = await customRetryFixture(t);
    const identity = { sessionKey: "custom-terminal", requestId: "finished-backoff" };
    await f.post("/runtime/v1/request", { method: "turn.start", params: identity }, f.lease);
    f.setHandler((_request, response) => { response.writeHead(400, { "X-Orchestra-Provider-Retryable": "true" }); response.end(unknownCustomError); });
    const sending = f.send(); assert.equal(await f.nextRetry(), 500);
    const event = { kind, ...identity, ...(kind === "turn.result" ? { result: { status: "completed" } } : { code: "MODEL_FAILED", retryable: false }) };
    await f.post("/runtime/v1/request", { method: "models.list", params: { testEvent: event } }, f.lease);
    assert.equal((await sending).status, 499);
    f.clock.advance(5000); assert.equal(f.requests.length, 1);
    await f.post("/runtime/v1/request", { method: "turn.start", params: { ...identity, requestId: "new-turn" } }, f.lease);
    f.setHandler((_request, response) => { response.writeHead(200); response.end('{"ok":true}'); });
    assert.equal((await f.send()).status, 200, "an explicitly admitted successor is not fenced by the ended turn");
  }
});
