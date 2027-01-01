// ADR-262: MCP clients sharing one host may number requests alike; the host route does not refuse a reused ID.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { setImmediate as yieldIO } from "node:timers/promises";

import { startRuntimeMcp } from "../../integrations/acp/runtime-host/runtime-http-mcp.js";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";
import { managerRequestIdentity, mcpToolRequestIdentity } from "../../integrations/acp/runtime-host/terminal-receipt.js";
import { managerCommandRequest } from "../../integrations/acp/managed-runtime/manager-commands.mjs";
import { CommandSessions } from "../../integrations/acp/runtime-host/command-sessions.js";
import { FakeCommandProcesses, fakeDeadlineClock } from "../../testkit/src/fake-command-process.mjs";
import { McpCallTraceJournal, parseMcpCallTrace } from "../../integrations/acp/runtime-host/mcp-call-trace.js";

const sdk = new URL("../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js", import.meta.url).href;

const managerBinding = { tenantId: "local", projectId: "project", taskId: "manager-task", attemptId: "manager-attempt", workReceiptId: "manager-receipt" };
const managerPath = "/agent/v1/manager/delegate_work";
/** Hash the exact identity bytes expected by the private command journal. */
const digest = value => createHash("sha256").update(value).digest("hex");

test("P10MANAGERMCPPROOF-01/FR-RUNTIME-008: Manager effect identity binds raw request bytes and the exact admitted command", async t => {
  const commands = ["delegate_work", "respond_to_agent", "retry_work", "repair_work", "accept_work", "request_changes", "stop_work",
    "restart_work", "plan_edit", "plan_propose", "submit_stage", "diagram_write", "diagram_remove", "design_write", "design_screen_write", "design_screen_edit", "design_remove", "design_theme_write", "design_from_template", "ask_human"];
  const bytes = Buffer.from('{ "requestId": " exact-key ", "private": "private arguments" }');
  for (const command of commands) {
    const path = `/agent/v1/manager/${command}`;
    const identity = managerRequestIdentity(path, "POST", bytes, managerBinding);
    assert.deepEqual(identity, { kind: "managerCommand", attemptId: managerBinding.attemptId,
      requestIdentityHash: digest(JSON.stringify([managerBinding, "POST", path, " exact-key "])), requestDigest: digest(bytes) });
    assert.equal(JSON.stringify(identity).includes("exact-key"), false);
    assert.equal(JSON.stringify(identity).includes("private arguments"), false);
  }
  const original = managerRequestIdentity(managerPath, "POST", bytes, managerBinding);
  for (const field of Object.keys(managerBinding)) assert.notEqual(managerRequestIdentity(managerPath, "POST", bytes,
    { ...managerBinding, [field]: "different" }).requestIdentityHash, original.requestIdentityHash, field);
  const reencoded = Buffer.from(JSON.stringify(JSON.parse(bytes)));
  assert.equal(managerRequestIdentity(managerPath, "POST", reencoded, managerBinding).requestIdentityHash, original.requestIdentityHash);
  assert.notEqual(managerRequestIdentity(managerPath, "POST", reencoded, managerBinding).requestDigest, original.requestDigest);
  assert.notEqual(managerRequestIdentity(managerPath, "POST", Buffer.from('{"requestId":"exact-key"}'), managerBinding).requestIdentityHash,
    original.requestIdentityHash, "journal identity does not trim the request ID");
  for (const path of ["/agent/v1/updates", `${managerPath}/`, `${managerPath}?query=true`, "/agent/v1/manager/unknown",
    ...["get_project_context", "list_work", "read_project_context", "get_work", "plan_read", "get_playbook", "diagram_list",
      "diagram_read", "design_list", "design_read", "design_themes", "design_templates", "review_assets"].map(command => `/agent/v1/manager/${command}`)]) {
    assert.equal(managerRequestIdentity(path, "POST", bytes, managerBinding), undefined, path);
  }
  for (const method of ["GET", "post", "DELETE"]) assert.equal(managerRequestIdentity(managerPath, method, bytes, managerBinding), undefined);
  for (const request of [null, [], {}, { requestId: " " }, { requestId: 1 }, { requestId: "x".repeat(129) }, { requestId: "bad\0key" }]) {
    assert.equal(managerRequestIdentity(managerPath, "POST", Buffer.from(JSON.stringify(request)), managerBinding), undefined);
  }
  assert.equal(managerRequestIdentity(managerPath, "POST", Buffer.from("{"), managerBinding), undefined);
  for (const binding of [null, [], { attemptId: "only-one-field" }, { ...managerBinding, extra: "invalid" }, { ...managerBinding, taskId: "" }]) {
    assert.equal(managerRequestIdentity(managerPath, "POST", bytes, binding), undefined);
  }
  const deadlines = [], signals = [], cleared = [];
  const callerSignal = new AbortController().signal;
  const options = { base: "http://127.0.0.1:12345", token: "fixture-only", requestId: "same-operation",
    schedule: (_callback, milliseconds) => { deadlines.push(milliseconds); return { milliseconds }; },
    unschedule: timer => cleared.push(timer.milliseconds),
    fetchImpl: async (_url, init) => { signals.push(init.signal); return Response.json({ status: "completed" }); } };
  await managerCommandRequest("delegate_work", {}, { ...options, environment: {} });
  await managerCommandRequest("delegate_work", {}, { ...options, environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 300_000 }) } });
  await managerCommandRequest("delegate_work", {}, { ...options, environment: { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: 300_000 }) }, signal: callerSignal });
  assert.deepEqual(deadlines, [120_000, 300_000, 300_000], "Manager commands use the configured MCP deadline, including alongside caller cancellation, with no hidden cutoff");
  assert.deepEqual(cleared, deadlines, "each configured deadline is released after its observed receipt");
  assert.ok(signals.every(signal => signal instanceof AbortSignal && !signal.aborted));
  assert.notEqual(signals[2], callerSignal, "caller cancellation and the configured deadline share one composed first-cause signal");
});

test("P10MANAGERMCPPROOF-01/FR-RUNTIME-008/NFR-SEC-001: lost Manager acknowledgement retains exact pre-dispatch proof without replay or inference cancellation", async t => {
  const f = await managerProxyFixture(t);
  const bytes = '{ "requestId": "manager-command-key", "private": "private command arguments" }';
  const expected = managerRequestIdentity(managerPath, "POST", Buffer.from(bytes), managerBinding);
  const response = await f.send(managerPath, bytes);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
  assert.equal(f.requests.length, 1, "proxy never resends an uncertain effect");
  const [name] = await f.receipts(); assert.ok(name);
  const retained = await readFile(join(f.root, name), "utf8");
  assert.deepEqual(JSON.parse(retained), { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching", ...expected });
  assert.equal(retained.includes("manager-command-key"), false); assert.equal(retained.includes("private command arguments"), false);
  assert.equal(f.requests[0].headers.authorization, "Bearer authenticated-bridge");
  assert.deepEqual(JSON.parse(Buffer.from(f.requests[0].headers["x-orchestra-manager-binding"], "base64url")), managerBinding);
  assert.deepEqual(f.requests[0].beforeDispatch, JSON.parse(retained), "identity is durable before the command reaches the bridge");
  assert.equal(f.requests[0].headers["x-orchestra-terminal-binding"], undefined, "a child cannot forge the terminal binding header");
  f.succeed();
  const replay = await f.send(managerPath, bytes);
  assert.equal(replay.status, 200); await replay.text();
  assert.equal(f.requests.length, 2, "only an explicit second call reaches the command journal");
  assert.equal(await readFile(join(f.root, name), "utf8"), retained, "a later response never rewrites an old uncertain receipt");
  assert.deepEqual(await f.receipts(), [name]);
  assert.equal(f.runtime.state.activeTurnKey(), "manager-session\u0000manager-turn", "an ordinary Manager command does not end inference");
  const read = await f.send("/agent/v1/manager/get_project_context", "{}"); assert.equal(read.status, 200); await read.text();
  assert.equal(f.requests.at(-1).headers["x-orchestra-manager-binding"], undefined, "untrusted child headers cannot mint proof on reads");
  const malformed = await f.send(managerPath, '{"requestId":""}'); assert.equal(malformed.status, 200); await malformed.text();
  assert.equal(f.requests.at(-1).headers["x-orchestra-manager-binding"], undefined, "invalid command identity is left to bridge validation");
  assert.equal(await readFile(join(f.root, name), "utf8"), retained);
});

/** Run the real proxy with a scripted child and a loopback bridge whose first response is deliberately lost. */
async function managerProxyFixture(t, { handleRequest, deadlineClock = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-manager-proof-")), requests = [];
  const receipts = async () => (await readdir(root)).filter(name => name.startsWith("operation-")).sort();
  let fail = true;
  const upstream = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const names = await receipts();
    const pending = await Promise.all(names.map(async name => JSON.parse(await readFile(join(root, name), "utf8"))));
    requests.push({ headers: request.headers, bytes: Buffer.concat(chunks), beforeDispatch: pending.at(-1) });
    if (handleRequest) { await handleRequest(request, response); return; }
    if (fail) request.socket.destroy(); else { response.writeHead(200); response.end('{"completed":true}'); }
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}`, runtimeEntry = join(root, "host.mjs");
  await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line);
 process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:request.id,ok:true,
 result:{bridgeUrl:process.env.ORCHESTRA_AGENT_BRIDGE_URL,bridgeToken:process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN}})+'\\n');
});`);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^ORCHESTRA_(OLLAMA|NVIDIA|OPENROUTER)_BASE_URL$/u.test(key)));
  delete environment.ORCHESTRA_ACP_AGENT;
  const runtime = await startRuntimeService({ binding: managerBinding, instanceId: "manager-proof", configurationDigest: "same-manager",
    token: "runtime-test-token", descriptorPath: join(root, "connection.json"), executable: process.execPath, runtimeEntry, cwd: root,
    environment: { ...environment, ORCHESTRA_AGENT_BRIDGE_URL: baseUrl } }, { deadlineClock });
  t.after(async () => {
    await runtime.stop(); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve));
    const actual = await realpath(root), suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-manager-proof-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  });
  const post = (path, body, lease) => fetch(`${runtime.baseUrl}${path}`, { method: "POST", headers: {
    Authorization: "Bearer runtime-test-token", "Content-Type": "application/json", ...(lease ? { "x-orchestra-runtime-lease": lease } : {}),
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const attach = await post("/runtime/v1/attach", { binding: managerBinding, configurationDigest: "same-manager", controllerId: "manager-controller",
    bridge: { baseUrl, token: "authenticated-bridge" } }); assert.equal(attach.status, 200);
  const { lease } = await attach.json();
  const discovery = await post("/runtime/v1/request", { method: "models.list", params: {} }, lease);
  const { result: route } = await discovery.json();
  assert.equal((await post("/runtime/v1/request", { method: "turn.start", params: { sessionKey: "manager-session", requestId: "manager-turn" } }, lease)).status, 200);
  return { root, requests, receipts, runtime,
    async diagnostics(after = 0) { const response = await fetch(`${runtime.baseUrl}/runtime/v1/status`, { headers: {
      Authorization: "Bearer runtime-test-token", "X-Orchestra-MCP-Trace-After": String(after), "X-Orchestra-Runtime-Lease": lease,
    } }); assert.equal(response.status, 200); return (await response.json()).diagnostics; },
    succeed() { fail = false; },
    send(path, body, options = {}) { return fetch(`${route.bridgeUrl}${path}`, { method: "POST", headers: {
      Authorization: `Bearer ${route.bridgeToken}`, "Content-Type": "application/json", "x-orchestra-manager-binding": "forged",
      "x-orchestra-terminal-binding": "forged", ...(options.omitTrace ? {} : { "X-Orchestra-Tool-Call-Id": randomUUID() }),
    }, body, signal: AbortSignal.timeout(10000), ...options }); } };
}

test("P10MCPRECEIPTCONTINUITY-01: a lost caller reply drains the exact tool response once and releases its receipt", async t => {
  const dispatched = Promise.withResolvers(), clock = fakeDeadlineClock();
  const f = await managerProxyFixture(t, { deadlineClock: clock, handleRequest: async (_request, response) => dispatched.resolve(response) });
  const path = "/agent/v1/mcp/private-server", bytes = JSON.stringify({ jsonrpc: "2.0", id: "private-id", method: "tools/call",
    params: { name: "private-tool", arguments: { text: "private argument" } } });
  const controller = new AbortController();
  const call = f.send(path, bytes, { signal: controller.signal, omitTrace: true });
  const rejected = assert.rejects(call, { name: "AbortError" });
  const response = await dispatched.promise;
  const [name] = await f.receipts();
  const receipt = JSON.parse(await readFile(join(f.root, name), "utf8"));
  assert.deepEqual(receipt, { schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching",
    ...mcpToolRequestIdentity(path, "POST", Buffer.from(bytes), managerBinding) });
  assert.equal(JSON.stringify(receipt).includes("private"), false);
  controller.abort(); await rejected;
  await waitForProxy(async () => (await f.diagnostics()).entries.some(({ note }) => note.reasonCode === "MCP_CLIENT_DISCONNECTED"));
  clock.advance(120_000);
  assert.equal(response.destroyed, false, "a lost caller does not cancel the dispatched effect before its receipt arrives");
  response.writeHead(200); response.end('{"jsonrpc":"2.0","id":"private-id","result":{"content":[]}}');
  await waitForProxy(() => f.receipts().then(names => names.length === 0));
  assert.equal(clock.pendingCount, 0, "observed responses release the bounded drain deadline");
  assert.equal(f.requests.length, 1, "the tool was never replayed");
  assert.equal(f.runtime.state.activeTurnKey(), "manager-session\u0000manager-turn");
  const completed = await f.diagnostics();
  assert.ok(completed.entries.some(({ note }) => note.reasonCode === "MCP_CLIENT_DISCONNECTED" && note.outcome === "failed" && note.delivery === "unknown"));
  assert.ok(completed.entries.some(({ note }) => note.stage === "completed" && note.delivery === "observed"));
  const forwardedCallId = f.requests[0].headers["x-orchestra-tool-call-id"];
  assert.match(forwardedCallId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.ok(completed.entries.every(({ note }) => note.callId === forwardedCallId), "a generated call ID is forwarded so native and proxy boundaries correlate");
  assert.equal(JSON.stringify(completed).includes("private"), false, "names, IDs, arguments and paths never enter the diagnostic journal");
  assert.deepEqual((await f.diagnostics(completed.cursor)).entries, [], "diagnostic replay has an independent cursor");
  // A later response still drains after the native turn has ended; it cannot reopen that turn.
  const lateDispatched = Promise.withResolvers();
  const oldResolve = dispatched.resolve;
  dispatched.resolve = response => lateDispatched.resolve(response);
  const later = f.send(path, bytes);
  const lateResponse = await lateDispatched.promise;
  f.runtime.state.observe({ kind: "turn.result", sessionKey: "manager-session", requestId: "manager-turn", result: { status: "completed" } });
  const terminal = f.runtime.state.status();
  lateResponse.writeHead(200); lateResponse.end('{"jsonrpc":"2.0","id":"private-id","result":{"content":[]}}');
  assert.equal((await later).status, 200);
  await waitForProxy(() => f.receipts().then(names => names.length === 0));
  const late = await f.diagnostics(completed.cursor);
  assert.ok(late.entries.some(({ note }) => note.stage === "completed" && note.delivery === "observed"));
  assert.deepEqual(f.runtime.state.status(), terminal, "late diagnostic notes change neither terminal state, replay sequence nor last model activity");
  assert.equal(f.requests.length, 2, "each separately authored call dispatches exactly once");
  f.runtime.state.admitTurn({ sessionKey: "manager-session", requestId: "terminal-turn" });
  f.runtime.state.acceptTurn({ sessionKey: "manager-session", requestId: "terminal-turn" });
  const beforeTerminal = (await f.diagnostics()).cursor;
  const siblingDispatched = Promise.withResolvers();
  dispatched.resolve = response => siblingDispatched.resolve(response);
  const siblingCall = f.send(path, bytes);
  const siblingResponse = await siblingDispatched.promise;
  const finalDispatched = Promise.withResolvers();
  dispatched.resolve = response => finalDispatched.resolve(response);
  const finalCall = f.send("/agent/v1/updates", JSON.stringify({ kind: "submission", idempotencyKey: "terminal-proof" }));
  const finalResponse = await finalDispatched.promise;
  finalResponse.writeHead(202); finalResponse.end(JSON.stringify({ kind: "submission", eventRef: "event", attemptId: managerBinding.attemptId }));
  assert.equal((await finalCall).status, 202);
  const finalTrace = await f.diagnostics(beforeTerminal);
  const finalCallId = f.requests.at(-1).headers["x-orchestra-tool-call-id"];
  assert.ok(finalTrace.entries.some(({ note }) => note.callId === finalCallId && note.stage === "completed" && note.delivery === "observed"));
  assert.equal(finalTrace.entries.some(({ note }) => note.callId === finalCallId && note.stage === "stopped"), false, "terminal acceptance cannot relabel its already observed response as cancelled");
  assert.ok(finalTrace.entries.some(({ note }) => note.reasonCode === "MCP_TURN_ENDED" && note.outcome === "failed" && note.delivery === "unknown"), "natural terminal acceptance distinguishes an owner ending from an explicit Stop");
  siblingResponse.writeHead(200); siblingResponse.end('{"jsonrpc":"2.0","id":"private-id","result":{"content":[]}}');
  assert.equal((await siblingCall).status, 200, "a natural owner end still drains the dispatched sibling receipt");
  dispatched.resolve = oldResolve;
});

test("P10MCPRECEIPTCONTINUITY-01: a tool with no observed response stays uncertain at the bounded drain deadline", async t => {
  const dispatched = Promise.withResolvers(), closed = Promise.withResolvers(), clock = fakeDeadlineClock();
  const f = await managerProxyFixture(t, { deadlineClock: clock, handleRequest: async (_request, response) => {
    response.once("close", closed.resolve); dispatched.resolve();
  } });
  const bytes = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "effectful" } });
  const call = f.send("/agent/v1/mcp/external", bytes);
  await dispatched.promise;
  clock.advance(125_000);
  const result = await call;
  assert.equal(result.status, 503);
  assert.equal((await result.json()).error.code, "ACP_RUNTIME_MCP_OUTCOME_UNCERTAIN");
  await closed.promise;
  const [name] = await f.receipts();
  assert.equal(JSON.parse(await readFile(join(f.root, name), "utf8")).state, "dispatching");
  assert.equal(f.requests.length, 1);
  assert.equal(clock.pendingCount, 0);
  assert.ok((await f.diagnostics()).entries.some(({ note }) => note.reasonCode === "MCP_RECEIPT_DRAIN_TIMEOUT" &&
    note.outcome === "timedOut" && note.delivery === "unknown"));
});

test("P10MCPRECEIPTCONTINUITY-01: explicit MCP cancellation reaches a draining tool and records its error response", async t => {
  const dispatched = Promise.withResolvers(), clock = fakeDeadlineClock();
  let toolResponse;
  const f = await managerProxyFixture(t, { deadlineClock: clock, handleRequest: async (request, response) => {
    const message = JSON.parse(f.requests.at(-1).bytes);
    if (message.method === "tools/call") { toolResponse = response; dispatched.resolve(); return; }
    assert.equal(message.method, "notifications/cancelled");
    assert.equal(message.params.requestId, 9);
    response.writeHead(202); response.end();
    toolResponse.writeHead(200);
    toolResponse.end('{"jsonrpc":"2.0","id":9,"error":{"code":-32800,"message":"Cancelled"}}');
  } });
  const controller = new AbortController(), path = "/agent/v1/mcp/external";
  const call = f.send(path, JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "effectful" } }), { signal: controller.signal });
  const failed = assert.rejects(call, { name: "AbortError" });
  await dispatched.promise; controller.abort(); await failed;
  const cancellation = await f.send(path, JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } }));
  assert.equal(cancellation.status, 202);
  await waitForProxy(() => f.receipts().then(names => names.length === 0));
  assert.equal(f.requests.length, 2, "only the tool and its cancellation reach the bridge");
  assert.equal(clock.pendingCount, 0);
});

test("P10MCPRECEIPTCONTINUITY-01: host shutdown aborts a draining call and keeps its unobserved receipt", async t => {
  const dispatched = Promise.withResolvers(), closed = Promise.withResolvers(), clock = fakeDeadlineClock();
  const f = await managerProxyFixture(t, { deadlineClock: clock, handleRequest: async (_request, response) => {
    response.once("close", closed.resolve); dispatched.resolve();
  } });
  const call = f.send("/agent/v1/mcp/external", JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "effectful" } }))
    .then(response => response.arrayBuffer(), () => undefined);
  await dispatched.promise;
  await f.runtime.stop();
  await call; await closed.promise;
  await waitForProxy(() => Promise.resolve(clock.pendingCount === 0));
  const [name] = await f.receipts();
  assert.equal(JSON.parse(await readFile(join(f.root, name), "utf8")).state, "dispatching");
  assert.equal(f.requests.length, 1);
});

/** Yield only for real loopback/filesystem completion; the execution deadlines use the fake clock. */
async function waitForProxy(condition) {
  const deadline = AbortSignal.timeout(10_000);
  while (!(await condition())) { deadline.throwIfAborted(); await yieldIO(); }
}

test("ADR-330/FR-TOOL-001: stateless MCP clients share retained commands, and reader catalogs expose no command tools", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-command-mcp-"));
  await writeFile(join(root, "public-commentary-server.mjs"), `import { McpServer } from ${JSON.stringify(sdk)};
export const createOrchestraMcpServer = () => new McpServer({ name: "fixture", version: "1" });`);
  const processes = new FakeCommandProcesses(), clock = fakeDeadlineClock();
  const runtime = await startRuntimeMcp({ runtimeRoot: root, environment: {
    ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite", ORCHESTRA_ACP_STATE_DIR: root, ORCHESTRA_ACP_DEFAULT_CWD: root,
  }, createCommands: options => new CommandSessions({ ...options, launch: processes.launch, ...clock }) });
  const reader = await startRuntimeMcp({ runtimeRoot: root, environment: {
    ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly", ORCHESTRA_ACP_STATE_DIR: root, ORCHESTRA_ACP_DEFAULT_CWD: root,
  } });
  try {
    assert.equal(reader.servers.some(server => server.name === "commands"), false);
    const endpoint = runtime.servers.find(server => server.name === "commands");
    const headers = Object.fromEntries(endpoint.headers.map(({ name, value }) => [name, value]));
    const send = async (method, params) => {
      const response = await fetch(endpoint.url, { method: "POST", headers: { ...headers,
        "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      assert.equal(response.status, 200);
      const { result } = await response.json(); return result;
    };
    const tools = (await send("tools/list", {})).tools;
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["command_log", "exec_command", "kill_command", "poll_command"]);
    const run = async (name, arguments_) => {
      const result = await send("tools/call", { name, arguments: arguments_ });
      assert.notEqual(result.isError, true, result.content[0]?.text);
      return JSON.parse(result.content[0].text);
    };
    const input = { requestKey: "build-once", command: "fixture build", yieldMs: 0 };
    const [first, duplicate] = await Promise.all([run("exec_command", input), run("exec_command", input)]);
    assert.equal(first.commandId, duplicate.commandId); assert.equal(processes.launches.length, 1);
    assert.equal((await run("poll_command", { commandId: first.commandId, waitMs: 0 })).state, "running");
    processes.launches[0].output("build output");
    const observed = await run("poll_command", { commandId: first.commandId, offset: 0 });
    assert.equal(observed.state, "running");
    assert.equal(observed.log.text, "build output");
    processes.launches[0].complete();
    const finished = await run("poll_command", { commandId: first.commandId, offset: observed.log.nextOffset });
    assert.equal(finished.state, "completed");
    assert.equal(finished.log.text, "");
    assert.equal((await run("command_log", { commandId: first.commandId })).text, "build output");
    const pending = await run("exec_command", { ...input, requestKey: "cancel-owned" });
    await runtime.cancelCommands();
    assert.equal((await run("poll_command", { commandId: pending.commandId })).state, "cancelled");
    assert.equal(processes.launches[1].stops, 1); assert.equal(clock.pendingCount, 0);
  } finally { await Promise.allSettled([reader.close(), runtime.close()]); await rm(root, { recursive: true, force: true }); }
});

/** One JSON-RPC tools/call over the stateless Streamable HTTP transport. */
function call(url, headers, id, name = "slow") {
  return fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }) });
}

test("ADR-262: the host's Orchestra route serves two in-flight requests that share a JSON-RPC ID", async () => {
  const safeNote = { callId: randomUUID(), boundary: "mcpServer", stage: "started", outcome: "started", reasonCode: "MCP_CALL_STARTED",
    delivery: "notDispatched", durationMs: 0, deadlineMs: 120_000 };
  assert.deepEqual(parseMcpCallTrace(safeNote), safeNote);
  for (const invalid of [{ ...safeNote, token: "private-token" }, { ...safeNote, callId: "authored-request-key" },
    { ...safeNote, reasonCode: "PRIVATE_UNREVIEWED_REASON" }, { ...safeNote, durationMs: Infinity },
    { ...safeNote, deadlineMs: -1 }, { ...safeNote, stage: "https://private.example" }]) assert.equal(parseMcpCallTrace(invalid), undefined);
  const journal = new McpCallTraceJournal();
  journal.append({ ...safeNote, arguments: "private input" });
  assert.deepEqual(journal.snapshot(), { cursor: 0, entries: [] });
  for (let index = 0; index < 1000; index++) { const note = { ...safeNote, callId: randomUUID() }; journal.append(note); journal.append(note); }
  const window = journal.snapshot();
  assert.equal(window.cursor, 1000, "duplicate lifecycle frames never grow replay");
  assert.ok(window.entries.length <= 256); assert.ok(Buffer.byteLength(JSON.stringify(window)) <= 64 * 1024);
  assert.deepEqual(journal.snapshot(window.cursor).entries, []);
  const root = await mkdtemp(join(tmpdir(), "orchestra-mcp-identity-"));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis.__orchestraMcpGate = gate;
  await writeFile(join(root, "public-commentary-server.mjs"), `import { McpServer } from ${JSON.stringify(sdk)};
export function createOrchestraMcpServer() {
  const server = new McpServer({ name: "orchestra-test", version: "1" });
  server.registerTool("slow", { description: "waits" }, async () => { await globalThis.__orchestraMcpGate; return { content: [{ type: "text", text: "done" }] }; });
  return server;
}
`);
  const notes = [];
  const runtime = await startRuntimeMcp({ runtimeRoot: root, environment: {}, onTrace: note => { notes.push(note); } });
  try {
    const endpoint = runtime.servers.find((server) => server.name === "orchestra");
    const headers = Object.fromEntries(endpoint.headers.map(({ name, value }) => [name, value]));
    assert.equal(await runtime.hasOrchestraTool("slow"), true);
    assert.equal(await runtime.hasOrchestraTool("design_write"), false);
    const first = call(endpoint.url, headers, 1);
    const second = call(endpoint.url, headers, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    runtime.traceStop("MCP_TURN_STOPPED");
    release();
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200], "a reused ID from another client is not refused");
    for (const response of responses) assert.equal((await response.json()).result.content[0].text, "done");
    assert.equal(new Set(notes.map(note => note.callId)).size, 2, "fresh trace UUIDs distinguish reused native JSON-RPC IDs");
    assert.equal(notes.filter(note => note.reasonCode === "MCP_TURN_STOPPED").length, 2);
    assert.equal(notes.filter(note => note.reasonCode === "MCP_RESPONSE_DELIVERED").length, 2,
      "HTTP response delivery remains observable after a stop note, without asserting tool success");
  } finally {
    release();
    await runtime.close();
    assert.equal(await runtime.hasOrchestraTool("slow"), false);
    await rm(root, { recursive: true, force: true });
    delete globalThis.__orchestraMcpGate;
  }
});

test("ADR-410: Orchestra's server learns the host's MCP lifecycle, so a desktop it takes is given up when the host closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-mcp-desktop-"));
  await writeFile(join(root, "public-commentary-server.mjs"), `import { McpServer } from ${JSON.stringify(sdk)};
export function createOrchestraMcpServer(options = {}) {
  const server = new McpServer({ name: "orchestra-test", version: "1" });
  server.registerTool("session", { description: "names the host lifecycle" }, async () => ({ content: [{ type: "text", text: String(options.runtimeSession) }] }));
  return server;
}
`);
  const bridgeSessions = [];
  const fetchImpl = async (url, init = {}) => {
    bridgeSessions.push([new URL(url).pathname, init.method ?? "GET", new Headers(init.headers).get("X-Orchestra-MCP-Runtime-Session")]);
    return new Response(JSON.stringify({ version: 1, connections: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const runtime = await startRuntimeMcp({ runtimeRoot: root, fetchImpl, environment: {
    ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:9", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture-token", ORCHESTRA_AGENT_BRIDGE_ROLE: "consultant",
  } });
  try {
    const endpoint = runtime.servers.find((server) => server.name === "orchestra");
    const headers = Object.fromEntries(endpoint.headers.map(({ name, value }) => [name, value]));
    const session = (await (await call(endpoint.url, headers, 1, "session")).json()).result.content[0].text;
    assert.match(session, /^[0-9a-f]{32}$/u);
    assert.deepEqual(bridgeSessions[0], ["/agent/v1/mcp/configuration", "GET", session], "the lifecycle the host's own bridge requests carry");
    assert.equal(JSON.stringify(endpoint.headers).includes(session), false, "the adapter never sees the lifecycle");
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
  const closing = bridgeSessions.find(([path, method]) => path === "/agent/v1/mcp/configuration" && method === "DELETE");
  assert.equal(closing?.[2], bridgeSessions[0][2], "closing the host ends the same lifecycle, which gives up a desktop it took");
});
