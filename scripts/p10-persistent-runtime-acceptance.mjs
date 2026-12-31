// FR-RUNTIME-008/NFR-REL-001: isolated native/process/HTTP qualification, no provider calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ReconnectableAcpRuntimeHostClient } from "../service/dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js";
import { NativeAgentProcessOwnership } from "../service/dist/infrastructure/runtime/native-agent-process-ownership.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const native = resolve(process.argv[2] ?? join(repo, "target/debug/orchestra-app.exe"));
const root = await mkdtemp(join(tmpdir(), "orchestra-persistent-runtime-"));
const runtime = join(root, "runtime");
await mkdir(runtime);
await mkdir(join(root, "workspace"));
// Every module runtime-service.js imports, directly or through another module.
for (const file of ["service.js", "runtime-service.js", "runtime-service-state.js", "provider-request-retry.js",
  "provider-consumption-guard.js", "provider-usage.js", "open-code-providers.js", "terminal-receipt.js",
  "shell-command-deadline.js", "runtime-limits.js", "adapter-usage.js", "provider-media-context.js",
  "turn-timing.js", "tool-activity.js", "agent-session-tools.js", "session-preparation-diagnostics.js", "activity-deadline.js",
  "acp-model-idle.js", "native-awake-clock.js", "mcp-call-trace.js", "mcp-deadline.js"]) {
  await cp(join(repo, "integrations/acp/runtime-host", file), join(runtime, file));
}
await writeFile(join(root, "package.json"), '{"type":"module"}');
await writeFile(join(runtime, "index.js"), `
import { createInterface } from 'node:readline';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
let active;
const send = body => process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',...body})+'\\n');
createInterface({input:process.stdin}).on('line', async line => {
 const request=JSON.parse(line); const p=request.params;
 let result={ready:true};
 if(request.method==='session.start') result={sessionKey:p.sessionKey,backend:'acpx'};
 if(request.method==='turn.start') {
  active=p; await appendFile(join(process.cwd(),'starts'), 'one\\n');
  result={requestId:p.requestId,status:'accepted'};
  send({kind:'turn.event',sessionKey:p.sessionKey,requestId:p.requestId,event:{type:'tool_call',toolCallId:'fixture',status:'running',title:'Synthetic activity'}});
  send({kind:'turn.event',sessionKey:p.sessionKey,requestId:p.requestId,event:{type:'agent_message_chunk',text:'r'.repeat(96*1024)}});
 }
 // A discovery ping signals the synthetic adapter to complete its active turn.
 // A cancellation would fence both routes before the fixture could use them.
 if(request.method==='models.list' && active) {
  send({kind:'turn.event',sessionKey:active.sessionKey,requestId:active.requestId,event:{type:'agent_message_chunk',text:'l'.repeat(96*1024)}});
  const callback=await fetch(new URL('/agent/v1/fixture',process.env.ORCHESTRA_AGENT_BRIDGE_URL),{method:'POST',headers:{Authorization:'Bearer '+process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN,'Content-Type':'application/json'},body:'{}'});
  const observed=await callback.json();
  const model=await fetch(process.env.ORCHESTRA_OLLAMA_BASE_URL+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+process.env.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'x'.repeat(16*1024*1024)}]})});
  const generated=await model.json();
  send({kind:'turn.result',sessionKey:active.sessionKey,requestId:active.requestId,result:{status:'completed',bridge:observed.controller,provider:generated.controller}});
 }
 send({kind:'response',id:request.id,ok:true,result});
});
`);
const token = "synthetic-bridge-authority-00000000";
const bridges = [];

/** Starts a fixture HTTP endpoint that verifies route credentials and identifies the currently bound controller. */
async function bridge(controller, expectedToken = token) {
  const server = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, expectedToken === null ? undefined : `Bearer ${expectedToken}`);
    let bytes = 0;
    for await (const chunk of request) bytes += chunk.length;
    if (expectedToken === null) assert.ok(bytes > 16 * 1024 * 1024, "the media turn retained its request allowance on reconnect");
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ controller }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  bridges.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
const binding = { tenantId: "local", projectId: "fixture-project", taskId: "fixture-task", attemptId: "fixture-attempt", workReceiptId: "fixture-receipt" };
const ownershipRoot = join(root, "ownership");
const receipts = join(ownershipRoot, createHash("sha256").update(binding.attemptId).digest("hex"));
await mkdir(receipts, { recursive: true });
const environment = Object.fromEntries(["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
const options = {
  executable: process.execPath, runtimeEntry: join(runtime, "index.js"), agent: "ollama",
  stateDir: join(root, "state"), cwd: join(root, "workspace"), workspaceAccess: "readWrite", binding,
  environment: { ...environment, ORCHESTRA_AGENT_BRIDGE_URL: await bridge("old"), ORCHESTRA_AGENT_BRIDGE_TOKEN: token,
    ORCHESTRA_OLLAMA_BASE_URL: `${await bridge("old-provider", null)}/v1` },
  supervision: { executable: native, receiptPath: join(receipts, "00000000-0000-4000-8000-000000000001.json"), ownerProcessId: 1 },
  serviceDirectory: join(root, "runtime-service"),
};
const optionsPath = join(root, "options.json");
await writeFile(optionsPath, JSON.stringify(options));
const clientImport = pathToFileURL(join(repo, "service/dist/infrastructure/runtime/reconnectable-acp-runtime-host-client.js")).href;
const ownerPath = join(root, "owner.mjs");
await writeFile(ownerPath, `
import { readFile } from 'node:fs/promises';
import { ReconnectableAcpRuntimeHostClient } from ${JSON.stringify(clientImport)};
const options=JSON.parse(await readFile(process.argv[2],'utf8'));
const client=await ReconnectableAcpRuntimeHostClient.connect(options);
await client.request('health',{});
await client.request('execution.bind',{request:{requestId:'turn-1',binding:options.binding,receipt:{correlationId:'fixture-attempt'}}});
await client.request('session.start',{sessionKey:'fixture-session',cwd:options.cwd});
await client.request('turn.start',{sessionKey:'fixture-session',requestId:'turn-1',text:'SYNTHETIC_ONLY',mode:'prompt',mediaProject:true});
console.log('accepted');
setInterval(()=>{},1000);
`);
const owner = spawn(process.execPath, [ownerPath, optionsPath], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
let ownerError = "";
owner.stderr.on("data", chunk => { ownerError += chunk; });
let client;
let descriptor;
try {
  await Promise.race([

    once(owner.stdout, "data").then(([bytes]) => assert.equal(bytes.toString().trim(), "accepted")),

    once(owner, "close").then(() => { throw new Error(`fixture controller exited: ${ownerError}`); }),
    deadline(15_000),
  ]);
  descriptor = JSON.parse(await readFile(join(root, "runtime-service/connection.json"), "utf8"));
  owner.kill("SIGKILL");
  await waitExit(owner);
  assert.doesNotThrow(() => process.kill(descriptor.pid, 0), "runtime owner survives main-service death");
  bridges[0].closeAllConnections();
  await new Promise(resolve => bridges[0].close(resolve));
  const denied = await fetch(new URL("/runtime/v1/status", descriptor.baseUrl));
  assert.equal(denied.status, 401);
  options.environment.ORCHESTRA_AGENT_BRIDGE_URL = await bridge("reconnected");
  options.environment.ORCHESTRA_OLLAMA_BASE_URL = `${await bridge("reconnected-provider", null)}/v1`;
  options.quiesceBeforeRestart = attemptId => new NativeAgentProcessOwnership({ executable: native, ownershipRoot }).quiesce(attemptId);
  client = await ReconnectableAcpRuntimeHostClient.connect(options);
  const original = await client.request("execution.restore", { binding });
  assert.equal(original.request.requestId, "turn-1");
  await client.request("turn.attach", { sessionKey: "fixture-session", requestId: "turn-1" });
  const events = client.events()[Symbol.asyncIterator]();
  const replay = await Promise.race([events.next(), deadline(5_000)]);
  assert.equal(replay.value.kind, "event", "large replay frames must preserve the event connection");
  assert.equal(replay.value.payload.event.title, "Synthetic activity");
  assert.equal(replay.value.payload.runtimeSequence, 1);
  assert.equal(replay.value.payload.replayed, true);
  const largeReplay = await Promise.race([events.next(), deadline(5_000)]);
  assert.equal(largeReplay.value.kind, "event", "a valid large replay must not close the socket");
  assert.equal(largeReplay.value.payload.event.text, "r".repeat(96 * 1024));
  assert.equal(largeReplay.value.payload.runtimeSequence, 2);
  assert.equal(largeReplay.value.payload.replayed, true);
  await client.request("models.list", {});
  const largeLive = await Promise.race([events.next(), deadline(5_000)]);
  assert.equal(largeLive.value.kind, "event", "a valid large live event must not close the socket");
  assert.equal(largeLive.value.payload.event.text, "l".repeat(96 * 1024));
  assert.equal(largeLive.value.payload.runtimeSequence, 3);
  assert.equal(largeLive.value.payload.replayed, undefined);
  const completion = await Promise.race([events.next(), deadline(5_000)]);
  assert.equal(completion.value.payload.runtimeSequence, 4);
  assert.equal(completion.value.payload.result.bridge, "reconnected");
  assert.equal(completion.value.payload.result.provider, "reconnected-provider");
  assert.equal(await readFile(join(root, "workspace/starts"), "utf8"), "one\n", "reattachment must never repeat the accepted prompt");
  const replacement = await ReconnectableAcpRuntimeHostClient.connect(options);
  await assert.rejects(client.request("capabilities", {}), error => error.reasonCode === "ACP_RUNTIME_CONTROLLER_FENCED");
  await client.close();
  client = replacement;
  assert.doesNotThrow(() => process.kill(descriptor.pid, 0), "stale controller cannot terminate the runtime");
  await assert.rejects(ReconnectableAcpRuntimeHostClient.connect({ ...options, binding: { ...binding, taskId: "other-task" } }),
    error => error.reasonCode === "ACP_RUNTIME_EXECUTION_BINDING_CHANGED");
  await client.close(); client = undefined;
  assert.equal(JSON.parse(await readFile(join(root, "runtime-service/connection.json"), "utf8")).stopped, true);
  options.supervision.receiptPath = join(receipts, "00000000-0000-4000-8000-000000000002.json");
  client = await ReconnectableAcpRuntimeHostClient.connect(options);
  await client.request("capabilities", {});
  const reopened = JSON.parse(await readFile(join(root, "runtime-service/connection.json"), "utf8"));
  assert.notEqual(reopened.instanceId, descriptor.instanceId, "a confirmed clean stop admits a fresh runtime generation");
  descriptor = reopened;
  await client.close(); client = undefined;
  const lost = "operation-00000000-0000-4000-8000-000000000003.json";
  await writeFile(join(root, "runtime-service", lost),
    JSON.stringify({ schemaVersion: "orchestra.acp-proxy-operation.v1", state: "dispatching" }));
  // ADR-388: an operation with an unknown outcome is reported; the replacement goes ahead and keeps the receipt.
  options.supervision.receiptPath = join(receipts, "00000000-0000-4000-8000-000000000004.json");
  client = await ReconnectableAcpRuntimeHostClient.connect(options);
  await client.request("capabilities", {});
  const archives = (await readdir(root)).filter(name => name.startsWith("runtime-service-archive-"));
  assert.ok((await Promise.all(archives.map(name => readdir(join(root, name))))).some(files => files.includes(lost)),
    "the replaced host's receipt is kept for the record");
  await client.close(); client = undefined;
  console.log("FR-RUNTIME-008: main-service hard exit preserved one turn; event replay, MCP and local-provider routes rebound; stale/binding authority denied; clean restart verified; unknown outcomes are reported while the replacement goes ahead");
} finally {
  if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
  await waitExit(owner);
  await client?.close();
  if (descriptor) { try { process.kill(descriptor.pid, "SIGKILL"); } catch {} }
  for (const server of bridges) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

/** Rejects a bounded fixture wait without keeping the process alive solely for the timer. */
function deadline(ms) {
  return new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("fixture deadline")), ms); timer.unref(); });
}

/** Waits for an owned child to close unless its exit is already known, with a fixed cleanup deadline. */
async function waitExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([once(child, "close"), deadline(15_000)]);
}
