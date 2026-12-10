/** FR-RUNTIME-003/008, NFR-SEC-001: installed Muse native workspace qualification
 * with a scripted loopback model, dummy authentication and disposable files.
 * No real model call, user configuration write or sandbox bypass is permitted. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createWorkspaceBoundary } from "../../../integrations/acp/runtime-host/workspace-boundary.js";

import { startRuntimeMcp } from "../../../integrations/acp/runtime-host/runtime-http-mcp.js";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { ManagedAcpRuntimeHostSupervisor } from "../../../service/dist/infrastructure/runtime/index.js";
const managedCommands = process.argv.includes("--managed-commands");
const nativeSupervisor = process.env.ORCHESTRA_MUSE_TEST_SUPERVISOR;
if (managedCommands) assert.ok(nativeSupervisor && isAbsolute(nativeSupervisor), "Supply the admitted ORCHESTRA_MUSE_TEST_SUPERVISOR for native command ownership");
const runtimeRoot = process.env.ORCHESTRA_MUSE_TEST_RUNTIME_ROOT ?? resolve(import.meta.dirname, "../resources/agent-runtime");
const executable = process.env.ORCHESTRA_MUSE_CODE_BIN;
assert.ok(executable && isAbsolute(executable) && /muse-bin-[^/\\]+\.exe$/u.test(executable), "Supply the direct installed ORCHESTRA_MUSE_CODE_BIN; no wrapper or PATH search");
const adapterRoot = process.env.ORCHESTRA_MUSE_TEST_ADAPTER_ROOT
  ?? resolve(import.meta.dirname, "../resources/agent-runtime/node_modules/@brokkai/muse-acp");
assert.equal(JSON.parse(await readFile(join(adapterRoot, "package.json"), "utf8")).version, "0.12.1");
const adapter = join(adapterRoot, "native", "x86_64-pc-windows-msvc", "muse-acp.exe");
const root = await mkdtemp(join(tmpdir(), "orchestra-muse-workspace-"));
const config = join(root, "config"), workspace = join(root, "workspace"), writable = join(root, "writable"), readable = join(root, "readable");
for (const directory of [join(config, "muse"), join(root, "home"), workspace, writable, readable,
  join(workspace, ".agents", "skills", "workspace-probe")]) await mkdir(directory, { recursive: true });
await writeFile(join(workspace, "AGENTS.md"), "Synthetic workspace rule ORCHESTRA_WORKSPACE_RULE.");
await writeFile(join(workspace, ".agents", "skills", "workspace-probe", "SKILL.md"),
  "---\nname: workspace-probe\ndescription: Synthetic skill ORCHESTRA_WORKSPACE_SKILL\n---\nOnly a qualification fixture.");
await writeFile(join(readable, "input.txt"), "ORCHESTRA_READABLE_MARKER");
await writeFile(join(config, "muse", "auth.json"), JSON.stringify({ schema_version: 1, providers: { meta: { api_key: "offline-dummy-key" } } }));

const calls = []; let sequence = 0, nextReply;
const toolsOf = (body) => (body.tools ?? []).flatMap(tool => tool.type === "namespace" ? tool.tools ?? [] : [tool]);
const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: "offline-model", object: "model",
        metadata: { "muse-code": { limit: { context: 1_000_000, output: 1024 } } } }] })); return;
    }
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw), tools = toolsOf(body), input = JSON.stringify(body.input ?? []), last = body.input?.at(-1);
    const observer = tools.some(tool => tool.name === "submit_reminder_decision");
    const tool = observer ? { name: "submit_reminder_decision", arguments: { advisory_text: null, confidence: null, decision: "none",
      priority: null, reason: "offline fixture", skill_id: null, visible_for_steps: null } } : nextReply;
    if (!observer) nextReply = undefined;
    calls.push({ tools: tools.map(tool => tool.name), rules: input.includes("ORCHESTRA_WORKSPACE_RULE"),
      skills: input.includes("ORCHESTRA_WORKSPACE_SKILL"),
      readable: last?.type === "function_call_output" && JSON.stringify(last.output).includes("ORCHESTRA_READABLE_MARKER") });
    response.setHeader("content-type", "text/event-stream"); response.setHeader("connection", "close");
    const id = `offline_${++sequence}`; let eventSequence = 0;
    const send = event => response.write(`data: ${JSON.stringify({ ...event, sequence_number: ++eventSequence })}\n\n`);
    const result = status => ({ id, object: "response", model: "offline-model", status, output: [] });
    send({ type: "response.created", response: result("in_progress") });
    if (tool) send({ type: "response.function_call_arguments.done", output_index: 0, item_id: `fc_${sequence}`,
      name: tool.name, call_id: `call_${sequence}`, arguments: JSON.stringify(tool.arguments) });
    else {
      const item = { type: "message", id: `msg_${sequence}`, role: "assistant", status: "in_progress", content: [] },
        part = { type: "output_text", text: "", annotations: [] }, text = "Offline fixture complete";
      send({ type: "response.output_item.added", output_index: 0, item });
      send({ type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part });
      send({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: text });
      send({ type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text });
      send({ type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text } });
      send({ type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed", content: [{ ...part, text }] } });
    }
    send({ type: "response.completed", response: { ...result("completed"), usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
    response.end();
  } catch { response.writeHead(500); response.end("Offline fixture protocol failure"); }
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
await writeFile(join(config, "muse", "settings.json"), JSON.stringify({ schema_version: 1, model: "offline-model", reasoning_effort: "none",
  endpoint_transport: { base_url: `http://127.0.0.1:${server.address().port}`, auth: "bearer" } }));

/** Native approval stays within exactly the same read/write boundary as the host. */
async function qualify(workspaceAccess) {
  const readOnly = workspaceAccess === "readOnly", begin = calls.length;
  const boundary = createWorkspaceBoundary(workspace, readOnly ? [] : [writable], [readable], workspaceAccess);
  const environment = Object.fromEntries(["PATH", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LOCALAPPDATA", "APPDATA"]
    .flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  Object.assign(environment, { USERPROFILE: join(root, "home"), XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(root, workspaceAccess, "data"), XDG_STATE_HOME: join(root, workspaceAccess, "state"),
    XDG_CACHE_HOME: join(root, workspaceAccess, "cache"), MUSE_CLI: executable, MUSE_SELF_UPDATE: "0",
    MUSE_SERVE_ARGS: readOnly ? "--trust-workspace --disable-write --disable-shell" : managedCommands ? "--trust-workspace --disable-shell" : "--trust-workspace" });
  Object.assign(environment,{ORCHESTRA_ACP_WORKSPACE_ACCESS:workspaceAccess,ORCHESTRA_ACP_DEFAULT_CWD:workspace,
    ORCHESTRA_ACP_STATE_DIR:join(root,workspaceAccess,'commands-state'),
    ORCHESTRA_ACP_PROCESS_SUPERVISOR:nativeSupervisor});
  const mcp=managedCommands ? await startRuntimeMcp({runtimeRoot,environment}) : undefined;
  const child = spawn(adapter, [], { cwd: workspace, env: environment, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  child.stderr.resume();
  const pending = new Map(), reader = createInterface({ input: child.stdout }); let nextId = 0;
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  reader.on("line", line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.method === "session/request_permission") {
      void (async () => {
        let permitted = true;
        const call = message.params.toolCall, tool = call.kind === "execute" ? "bash" : ["read", "search"].includes(call.kind) ? "read" : "edit";
        try { await boundary(tool, call.rawInput ?? {}); } catch { permitted = false; }
        const option = message.params.options.find(option => option.kind === (permitted ? "allow_once" : "reject_once"));
        send({ id: message.id, result: option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } } });
      })(); return;
    }
    const waiter = pending.get(message.id); if (!waiter) return;
    pending.delete(message.id); clearTimeout(waiter.timer);
    message.error ? waiter.reject(new Error("MUSE_WORKSPACE_PROTOCOL_FAILED")) : waiter.resolve(message.result);
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId, timer = setTimeout(() => { pending.delete(id); reject(new Error("MUSE_WORKSPACE_PROBE_TIMEOUT")); }, 35_000);
    pending.set(id, { resolve, reject, timer }); send({ id, method, params });
  });
  try {
    await rpc("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    const session = await rpc("session/new", { cwd: workspace, additionalDirectories: readOnly ? [readable] : [writable], mcpServers: mcp?.servers.filter(s=>s.name==='commands') ?? [] });
    const turn = async (tool) => { nextReply = tool; await rpc("session/prompt", { sessionId: session.sessionId,
      prompt: [{ type: "text", text: "Run only the synthetic workspace qualification step." }] }); };
    await turn();
    const catalog = calls.slice(begin).find(call => call.tools.includes("read_file"));
    assert.ok(catalog?.rules && catalog.skills, "Native rules and skills must reach the model");
    if (managedCommands && !readOnly) {
      assert.ok(catalog.tools.includes('exec_command'));
      assert.ok(!catalog.tools.includes('powershell') && !catalog.tools.includes('powershell_input'));
      const marker=join(workspace,'managed-shell.txt');
      await turn({name:'mcp__commands__exec_command',arguments:{requestKey:'muse-qualification-once',command:"Set-Content -LiteralPath '"+marker.replaceAll("'","''")+"' -Value 'ORCHESTRA_MANAGED_MUSE_OK'",timeoutMs:10000,yieldMs:1000}});
      assert.equal((await readFile(marker,'utf8')).trim(),'ORCHESTRA_MANAGED_MUSE_OK','Model actually executed its MCP command');
    }
    if (readOnly) for (const tool of ["write_file", "edit_file", "powershell", "powershell_input"]) assert.ok(!catalog.tools.includes(tool), `${tool} is unavailable in a read-only host`);
    else for (const tool of ["subagent_spawn", "subagent_status", "subagent_send_message", "subagent_wait", "subagent_read_result", "subagent_cancel"]) assert.ok(catalog.tools.includes(tool), `${tool} is exposed by a trusted workspace`);
    await turn({ name: "read_file", arguments: { path: join(readable, "input.txt") } });
    assert.ok(calls.slice(begin).some(call => call.readable), "A readable-only root is readable even in a writable host");
    const permitted = join(readOnly ? readable : writable, `result-${workspaceAccess}.txt`);
    await turn({ name: "write_file", arguments: { path: permitted, content: "offline result" } });
    if (readOnly) await assert.rejects(access(permitted));
    else assert.equal(await readFile(permitted, "utf8"), "offline result");
    const forbidden = join(readable, `forbidden-${workspaceAccess}.txt`);
    await turn({ name: "write_file", arguments: { path: forbidden, content: "must not write" } });
    await assert.rejects(access(forbidden), "Readable-only roots never gain native write access");
    if (managedCommands && !readOnly) {
      const started=join(workspace,"command-started.txt"),late=join(workspace,"command-must-not-finish.txt");
      const quoted=value=>"'"+value.replaceAll("'","''")+"'";
      await turn({name:"mcp__commands__exec_command",arguments:{requestKey:"cancel-owned-command",
        command:`Set-Content -LiteralPath ${quoted(started)} -Value 'started'; Start-Sleep -Seconds 60; Set-Content -LiteralPath ${quoted(late)} -Value 'must not run'`,
        timeoutMs:70000,yieldMs:0}});
      let running=false;
      for(let count=0;count<100;count++) {
        try {await access(started);running=true;break;} catch {await new Promise(done=>setTimeout(done,50));}
      }
      assert.ok(running,"The owned command is actually running before cancellation");
      // This is the same native stop-proof operation used by turn.cancel.
      await mcp.cancelCommands();
      await assert.rejects(access(late),"Cancellation stops the owned process before its later effect");
    }
    return { workspaceAccess, rules: true, skills: true, readableRoots: true, nativeWriteFence: true,
      subagentTools: readOnly ? "inherited native policy" : 6, shellExposed: catalog.tools.includes("powershell"),
      shellExecuted: managedCommands && !readOnly, activeCommandCancellation: managedCommands && !readOnly, turns: managedCommands && !readOnly ? 6 : 4, localModelCalls: calls.length - begin };
  } finally {
    await mcp?.close();
    child.stdin.end();
    let timer; await Promise.race([new Promise(done => child.once("exit", done)), new Promise(done => { timer = setTimeout(done, 2000); })]);
    clearTimeout(timer); if (child.exitCode === null) child.kill(); reader.close();
    for (const waiter of pending.values()) clearTimeout(waiter.timer);
  }
}

/** Exercise the production fallback, retained conversation and owned shutdown. */
async function qualifyManagedHost() {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(executable)) digest.update(chunk);
  const diagnostics = [];
  const options = {dataRoot:join(root,"host-attempt"),conversationDataRoot:join(root,"host-conversation"),runtimeRoot,
    nodeExecutable:process.execPath,agent:"muse",cwd:workspace,workspaceAccess:"readWrite",
    nativeSupervisorExecutable:nativeSupervisor,processOwnershipRoot:join(root,"host-custody"),
    parentEnvironment:{...process.env,ORCHESTRA_MUSE_CODE_SHA256:`sha256:${digest.digest("hex")}`,ORCHESTRA_MUSE_CONFIG_HOME:config},
    externalAcpCli:{executable,version:"installed-native",arguments:[]},
    diagnostics:{async record(value){diagnostics.push(value);}}};
  const sessionKey="muse-managed-commands",marker=join(workspace,"retained-host.txt");
  const quoted=value=>"'"+value.replaceAll("'","''")+"'";
  let lease;
  try {
    for (const pass of [1,2]) {
      lease=await new ManagedAcpRuntimeHostSupervisor(options).start();
      const events=lease.client.events()[Symbol.asyncIterator]();
      await lease.client.request("session.start",{sessionKey,cwd:workspace,...(pass===2?{requireExisting:true}:{})});
      nextReply={name:"mcp__commands__exec_command",arguments:{requestKey:`retained-${pass}`,
        command:`Add-Content -LiteralPath ${quoted(marker)} -Value ${quoted(`PASS_${pass}`)}`,timeoutMs:10000,yieldMs:1000}};
      const requestId=`retained-${pass}`;
      await lease.client.request("turn.start",{sessionKey,requestId,text:`Perform only the owned qualification step ${pass}.`,mode:"prompt",timeoutMs:30000});
      for (;;) {
        const next=await events.next();assert.equal(next.done,false);
        const event=next.value.payload;if(event.requestId!==requestId)continue;
        assert.notEqual(event.kind,"turn.failure",event.failure?.reasonCode);
        if(event.kind==="turn.result"){assert.equal(event.result.status,"completed");break;}
      }
      assert.equal((await readFile(marker,"utf8")).trim(),pass===1?"PASS_1":"PASS_1\r\nPASS_2");
      await lease.close();lease=undefined;
    }
    assert.ok(diagnostics.filter(value=>value.code==="ACP_RUNTIME_MUSE_MANAGED_COMMANDS").length===2,
      "Both production hosts selected the unavailable-native-shell fallback");
    return {productionFallback:true,persistentResume:true,commandTurns:2};
  } finally {await lease?.close();}
}

try {
  const results = [await qualify("readWrite"), await qualify("readOnly")];
  const host = managedCommands ? await qualifyManagedHost() : undefined;
  console.log(JSON.stringify({ host, status: "passed", transport: "native ACP/MSP with scripted loopback provider", results, paidCalls: 0,
    shellQualification: managedCommands ? "native shell disabled; authenticated owned command MCP executed" : "not exercised; sandbox remains enabled" }));
} finally {
  server.closeAllConnections(); await new Promise(done => server.close(done));
  const target = resolve(root);
  if (dirname(target) !== resolve(tmpdir()) || !target.split(/[\\/]/u).at(-1).startsWith("orchestra-muse-workspace-")) throw new Error("Unexpected qualification cleanup target");
  await rm(target, { recursive: true, force: true });
}
