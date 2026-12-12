// ADR-254/256/257: adapter profiles give every ACP adapter the Orchestra MCP scope and one token-usage shape.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ACP_ADAPTER_PROFILES, adapterCommandLine, adapterProcess, adoptSystemInstructions, blockedMcpServers, claudePlanUsageReport, codexServerBlocks,
  withClaudeSessionOptions, withCodexBlockedMcpServers, withCodexDeveloperInstructions, withCodexWorkspaceAccess }
  from "../../integrations/acp/runtime-host/acp-adapter-profiles.js";
import { mcpServerOf, projectRuntimeActivityEvent } from "../../integrations/acp/runtime-host/activity-event.js";
import { codexUsageIncrement, copilotPromptUsage, hasTokens, providerResponseUsage, recordTokenUsage } from "../../integrations/acp/runtime-host/adapter-usage.js";

import { nativeCodexModelControls, nativeCodexModelCatalog, parseNativeCodexModelCatalog, currentAcpModelControls } from "../../integrations/acp/runtime-host/model-controls.js";
import { codexSessionModels } from "../../integrations/acp/runtime-host/codex-session-models.js";

const shim = fileURLToPath(new URL("../../integrations/acp/runtime-host/acp-adapter-shim.js", import.meta.url));
const rpc = (value) => JSON.stringify({ jsonrpc: "2.0", ...value });

test("ADR-459/FR-RUNTIME-008: Codex typed terminal errors survive ACPX without interpreting assistant prose", () => {
  const stream = ACP_ADAPTER_PROFILES.codex.stream();
  const init = JSON.parse(stream.toAdapter(rpc({ id: 1, method: "initialize", params: { clientCapabilities: {
    _meta: { retained: true, jetbrains: { air: { version: 1, capabilities: ["other"] } } } } } })));
  assert.equal(init.params.clientCapabilities._meta.retained, true);
  assert.deepEqual(init.params.clientCapabilities._meta.jetbrains.air.capabilities, ["other", "sessionFailure"]);
  const failure = { id: "native-turn:error", severity: "error", category: "provider_error",
    title: '{"error":{"code":"model_not_found","message":"unsupported selection"}}' };
  for (const [id, severity] of [[2, "error"], [3, "warning"]]) {
    stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "native-session", prompt: [] } }));
    const result = rpc({ id, result: { stopReason: "end_turn", _meta: { jetbrains: { air: {
      version: 1, sessionFailure: { ...failure, severity } } } } } });
    const forwarded = stream.fromAdapter(result).map(JSON.parse);
    assert.equal(forwarded.at(-1).id, id);
    if (severity === "error") {
      assert.equal(forwarded.at(-1).result, undefined);
      assert.equal(forwarded.at(-1).error.message, failure.title);
    } else assert.equal(forwarded.at(-1).result.stopReason, "end_turn", "retry warnings cannot fail a completed turn");
  }
  const assistant = rpc({ method: "session/update", params: { sessionId: "native-session", update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: failure.title } } } });
  assert.deepEqual(stream.fromAdapter(assistant), [assistant], "ordinary model output never requests runtime recovery");
  const unrelated = rpc({ id: 999, result: { stopReason: "end_turn", _meta: { jetbrains: { air: { version: 1, sessionFailure: failure } } } } });
  assert.deepEqual(stream.fromAdapter(unrelated), [unrelated], "only correlated prompt results are rewritten");
});

test("P10MCPRECEIPTCONTINUITY-01: every Claude session lets the saved MCP deadline return its receipt without changing routing or permissions", () => {
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const line = rpc({ id: 1, method, params: { cwd: "/w", _meta: { claudeCode: { options: {
      model: "selected-model", env: { EXISTING: "kept", MCP_TOOL_TIMEOUT: "60000" }, permissionMode: "default",
    } } } } });
    for (const timeout of [30_000, 300_000, 3_600_000]) {
      const sent = JSON.parse(withClaudeSessionOptions(line, { ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ toolCallMs: timeout }) }));
      assert.deepEqual(sent.params._meta.claudeCode.options.env, { EXISTING: "kept", MCP_TOOL_TIMEOUT: String(timeout + 10_000) });
      assert.equal(sent.params._meta.claudeCode.options.model, "selected-model");
      assert.equal(sent.params._meta.claudeCode.options.permissionMode, "default");
      assert.equal(sent.params.cwd, "/w");
    }
  }
  const line = rpc({ id: 2, method: "session/new", params: {} });
  assert.equal(JSON.parse(withClaudeSessionOptions(line, {})).params._meta.claudeCode.options.env.MCP_TOOL_TIMEOUT, "130000");
});

test("P10READINESSPROBE-01/FR-RUNTIME-006: disposable checks bypass a broken retained session in the pinned SDK", async () => {
  const { createAcpRuntime, createRuntimeStore, createAgentRegistry } = await import("../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "orchestra-disposable-readiness-"));
  const adapter = join(root, "fixture.mjs");
  await writeFile(adapter, `import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") send({ id: request.id, result: { protocolVersion: 1,
    agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } }, agentInfo: { name: "fixture", version: "1" } } });
  else if (request.method === "session/new") send({ id: request.id, result: { sessionId: "unused-session" } });
  else if (["session/load", "session/resume", "session/prompt"].includes(request.method)) send({ id: request.id,
    error: { code: -32603, message: "Internal error" } });
  else if (request.id !== undefined) send({ id: request.id, result: {} });
});`);
  const store = createRuntimeStore({ stateDir: join(root, "state") });
  const create = () => createAcpRuntime({ cwd: root, sessionStore: store,
    agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath, adapter] } }),
    permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 5000, probeAgent: "codex" });
  try {
    const old = create();
    const retained = await old.ensureSession({ sessionKey: "readiness", agent: "codex", mode: "persistent", cwd: root });
    await old.close({ handle: retained, reason: "old-build" });
    const before = await store.load("readiness");
    await assert.rejects(create().ensureSession({ sessionKey: "broken-resume", agent: "codex", mode: "persistent",
      cwd: root, resumeSessionId: before.acpSessionId }), /Internal error/,
      "the retained provider session fails exactly as the incident did");
    for (let restart = 0; restart < 2; restart += 1) {
      const runtime = create();
      const handle = await runtime.ensureSession({ sessionKey: "readiness", agent: "codex", mode: "oneshot", cwd: root });
      assert.notEqual(handle.acpxRecordId, before.acpxRecordId);
      await runtime.getStatus({ handle });
      await runtime.close({ handle, reason: "readiness-closed", discardPersistentState: true });
      const closed = await store.load(handle.acpxRecordId);
      assert.equal(closed.closed, true);
      assert.equal(closed.acpx.reset_on_next_ensure, true, "the SDK discards resumable state while retaining closed metadata");
      assert.deepEqual(closed.messages, []);
      assert.deepEqual(await store.load("readiness"), before, "old retained state is untouched");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ADR-496: Claude's plan report reaches the host through the pinned ACPX parser as a finished private carrier", async () => {
  const { createAcpRuntime, createRuntimeStore, createAgentRegistry } = await import("../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "orchestra-plan-usage-"));
  const adapter = join(root, "fixture.mjs");
  await writeFile(adapter, `import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: "fixture", version: "1" } } });
  else if (request.method === "session/new") send({ id: request.id, result: { sessionId: "retained" } });
  else if (request.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "retained", update: { sessionUpdate: "usage_update", used: 9000, size: 200000,
      _meta: { "_claude/rateLimit": { status: "allowed", rateLimitType: "seven_day", utilization: 0.31, resetsAt: 1765900000, organizationId: "org-secret" } } } } });
    send({ id: request.id, result: { stopReason: "end_turn" } });
  } else if (request.id !== undefined) send({ id: request.id, result: {} });
});`);
  try {
    const runtime = createAcpRuntime({ cwd: root, sessionStore: createRuntimeStore({ stateDir: join(root, "claude") }),
      agentRegistry: createAgentRegistry({ overrides: { claude: [process.execPath, shim, "claude", adapter, "claude"] } }),
      permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 5000, probeAgent: "claude" });
    const handle = await runtime.ensureSession({ sessionKey: "claude", agent: "claude", mode: "persistent", cwd: root });
    try {
      const turn = runtime.startTurn({ handle, text: "fixture", mode: "prompt", requestId: "one", timeoutMs: 5000 });
      const events = []; for await (const event of turn.events) events.push(event);
      assert.equal((await turn.result).status, "completed");
      const carriers = events.filter(event => event.type === "tool_call" && event.rawInput?.orchestraRuntimePhase === "planUsage");
      assert.equal(carriers.length, 1);
      assert.equal(carriers[0].status, "completed", "a finished carrier never holds the turn open");
      assert.deepEqual(carriers[0].rawInput.planUsage, { windows: [{ kind: "weekly", usedPercent: 31, resetsAt: "2025-12-16T15:46:40.000Z", state: "allowed" }] });
      assert.equal(JSON.stringify(events).includes("org-secret"), false, "nothing but the window crosses");
    } finally { await runtime.close({ handle, reason: "fixture", discardPersistentState: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ADR-330/396/FR-RUNTIME-008: native Claude, Codex, Muse and OpenCode V2 compaction reaches the pinned ACPX parser", async () => {
  const { createAcpRuntime, createRuntimeStore, createAgentRegistry } = await import("../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "orchestra-native-compaction-"));
  const adapter = join(root, "fixture.mjs");
  await writeFile(adapter, `import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    if (process.argv[2] !== "muse" && !request.params.clientCapabilities?.session?.compaction) throw new Error("native compaction capability missing");
    send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: "fixture", version: "1" } } });
  } else if (request.method === "session/new") send({ id: request.id, result: { sessionId: "retained" } });
  else if (request.method === "session/prompt") {
    for (const status of ["in_progress", "completed"]) send({ method: "session/update", params: { sessionId: "retained",
      update: process.argv[2] === "muse" ? {
        sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: "native-1",
        kind: "think", title: "Native compaction", status, _meta: { contextCompaction: { version: 1 } },
        ...(status === "completed" ? { content: [{ type: "content", content: { type: "text", text: "retained native summary" } }] } : {})
      } : { sessionUpdate: "compaction_update", compactionId: "native-1", status,
        ...(status === "completed" ? { summary: [{ type: "text", text: "retained native summary" }] } : {}) } } });
    send({ id: request.id, result: { stopReason: "end_turn" } });
  } else if (request.id !== undefined) send({ id: request.id, result: {} });
});`);
  try {
    for (const agent of ["claude", "codex", "muse", "opencode"]) {
      const runtime = createAcpRuntime({ cwd: root, sessionStore: createRuntimeStore({ stateDir: join(root, agent) }),
        agentRegistry: createAgentRegistry({ overrides: { [agent]: [process.execPath, shim, agent, adapter, agent] } }),
        permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 5000, probeAgent: agent });
      const handle = await runtime.ensureSession({ sessionKey: agent, agent, mode: "persistent", cwd: root });
      try {
        const turn = runtime.startTurn({ handle, text: "fixture", mode: "prompt", requestId: "one", timeoutMs: 5000 });
        const events = []; for await (const event of turn.events) events.push(event);
        assert.equal((await turn.result).status, "completed", agent);
        const compaction = events.filter(event => event.type === "tool_call" && event.rawInput?.orchestraRuntimePhase === "compaction");
        assert.deepEqual(compaction.map(event => event.status), ["in_progress", "completed"], agent);
        assert.ok(compaction.every(event => event.toolCallId === (agent === "muse" ? "native-1" : "orchestra-compaction:native-1")));
        assert.equal(compaction[1].content[0].content.text, "retained native summary");
      } finally { await runtime.close({ handle, reason: "fixture", discardPersistentState: true }); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ADR-330/ADR-342: Claude read-only sessions block native writes and shell; its subagents may run", () => {
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const line = rpc({ id: 1, method, params: { cwd: "/w", _meta: { claudeCode: { options: {
      disallowedTools: ["WebFetch"], allowDangerouslySkipPermissions: true,
    } } } } });
    const options = JSON.parse(withClaudeSessionOptions(line, { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" })).params._meta.claudeCode.options;
    assert.equal(options.allowDangerouslySkipPermissions, false, method);
    for (const tool of ["WebFetch", "Edit", "MultiEdit", "Write", "NotebookEdit", "Bash", "PowerShell"]) {
      assert.ok(options.disallowedTools.includes(tool), `${method}: ${tool}`);
    }
    // Subagents draw their tools from the session's, so they are read-only as well (checked against the pinned Claude Code).
    for (const tool of ["Agent", "Task"]) assert.equal(options.disallowedTools.includes(tool), false, `${method}: ${tool}`);
    assert.deepEqual(JSON.parse(withClaudeSessionOptions(line, { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" }))
      .params._meta.claudeCode.options.disallowedTools, ["WebFetch"]);
  }
});

test("ADR-346: each MCP call is marked as Orchestra's or the agent's own from the session's catalog", () => {
  const catalog = () => new Set(["orchestra", "playwright"]);
  const call = (fields) => projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "call-1", status: "pending", kind: "other", ...fields },
    new Map(), false, new Map(), catalog);
  assert.equal(call({ title: "mcp__github__create_issue" }).toolSource, "agent", "Claude's form");
  assert.equal(call({ title: "mcp__claude_ai_Gmail__search_threads" }).toolSource, "agent", "a claude.ai connector");
  assert.equal(call({ title: "mcp__orchestra__notify_completion" }).toolSource, "orchestra");
  assert.equal(call({ title: "x", rawInput: { server: "linear", tool: "list_issues" } }).toolSource, "agent", "protocol identity");
  assert.equal(call({ title: "x", toolName: "mcp.playwright.browser_click" }).toolSource, "orchestra", "Codex's form");
  assert.equal(call({ title: "x", toolName: "mcp.notion.search" }).toolSource, "agent");
  for (const title of ["Bash", "Read file", "mcp__codex__startup", "mcp.codex.startup"]) assert.equal(call({ title }).toolSource, undefined, title);
  assert.equal(projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "c", status: "pending", title: "mcp__github__x" }).toolSource,
    undefined, "without a catalog nothing is marked");
  assert.equal(mcpServerOf("mcp__my-server__do.thing"), "my-server");
  assert.equal(mcpServerOf("mcp.my_server.do"), "my_server");
  assert.equal(mcpServerOf("mcp__bad server__x"), undefined);
});

test("ADR-410: OpenCode calls to the servers its own configuration added are reported as the agent's own", () => {
  const catalog = () => new Set(["orchestra", "mcp_bundled_playwright"]);
  const own = ["notes", "my server", "mcp", "notes_archive"];
  const call = (fields, openCode = true, servers = own) => projectRuntimeActivityEvent({ type: "tool_call", toolCallId: "call-1",
    status: "pending", kind: "other", ...fields }, new Map(), openCode, new Map(), catalog, servers);
  assert.deepEqual(call({ title: "notes_search" }), { type: "tool_call", toolCallId: "call-1", status: "pending", kind: "other",
    title: "mcp__notes__search", toolSource: "agent" });
  assert.equal(call({ title: "x", toolName: "my_server_find.v2" }).title, "mcp__my_server__find.v2", "OpenCode's spelling of the server");
  assert.equal(call({ title: "notes_archive_list" }).title, "mcp__notes_archive__list", "the longest server wins");
  const catalogCall = call({ title: "x", toolName: "mcp_bundled_playwright_browser_click" });
  assert.equal(catalogCall.title, "mcp_bundled_playwright_browser_click", "a longer catalog server wins over an own server named mcp");
  assert.notEqual(catalogCall.toolSource, "agent");
  const orchestraCall = call({ title: "orchestra_notify_completion" });
  assert.equal(orchestraCall.title, "orchestra_notify_completion", "Orchestra's own server keeps OpenCode's name for the service to read");
  assert.notEqual(orchestraCall.toolSource, "agent");
  assert.equal(call({ title: "x", rawInput: { server: "linear", tool: "list_issues" } }).title, "mcp__linear__list_issues",
    "protocol identity still comes first");
  for (const title of ["notes_", "notes_bad tool", "notesearch"]) assert.equal(call({ title }).title, title, title);
  assert.equal(call({ title: "notes_search" }, false).title, "notes_search", "only OpenCode names tools this way");
  assert.equal(call({ title: "notes_search" }, true, []).title, "notes_search", "without own servers nothing is renamed");
});

test("ADR-346: Claude sessions lose every tool of a blocked server, from the session and its subagents", () => {
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const line = rpc({ id: 1, method, params: { cwd: "/w", _meta: { claudeCode: { options: { disallowedTools: ["WebFetch"] } } } } });
    const environment = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite", ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["github", "claude_ai_Gmail"]) };
    const options = JSON.parse(withClaudeSessionOptions(line, environment)).params._meta.claudeCode.options;
    assert.deepEqual(options.disallowedTools, ["WebFetch", "mcp__github", "mcp__claude_ai_Gmail"], method);
    assert.equal(options.allowDangerouslySkipPermissions, undefined, "only read-only sessions change permissions");
    const readOnly = JSON.parse(withClaudeSessionOptions(line, { ...environment, ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" }))
      .params._meta.claudeCode.options.disallowedTools;
    for (const tool of ["WebFetch", "Edit", "Bash", "mcp__github", "mcp__claude_ai_Gmail"]) assert.ok(readOnly.includes(tool), `${method}: ${tool}`);
  }
  assert.deepEqual(blockedMcpServers({ ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["ok", "bad name", 7, "ok", "x".repeat(129)]) }), ["ok"]);
  for (const value of [undefined, "", "{", "\"github\"", "{\"github\":true}"]) {
    assert.deepEqual(blockedMcpServers({ ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: value }), [], `malformed ${value} blocks nothing`);
  }
  assert.equal(blockedMcpServers({ ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(Array.from({ length: 70 }, (_, index) => `s${index}`)) }).length, 64);
});

test("ADR-346/ADR-417: Codex threads switch off blocked servers Codex's server configures and start without the block if Codex refuses", async () => {
  const questions = [];
  const blocks = codexServerBlocks({ blocked: ["demo", "missing", "orchestra"], send: (line) => questions.push(JSON.parse(line)) });
  const start = rpc({ id: 7, method: "thread/start", params: { cwd: "/task", config: { mcp_servers: { orchestra: { url: "http://127.0.0.1:1/o" } } } } });
  const pending = blocks.toAppServer(start);
  assert.deepEqual(questions, [{ jsonrpc: "2.0", id: "orchestra:config/read:1", method: "config/read", params: { cwd: "/task" } }],
    "Codex's server is asked about the thread's own folder");
  const configuration = rpc({ id: questions[0].id, result: { config: { mcp_servers: { demo: { command: "demo", enabled: true },
    missing: { enabled: true } } }, origins: {}, layers: null } });
  assert.deepEqual(blocks.fromAppServer(configuration), {}, "the answer stays with the stand-in");
  const sent = JSON.parse(await pending);
  assert.deepEqual(sent.params.config.mcp_servers, { orchestra: { url: "http://127.0.0.1:1/o" }, demo: { enabled: false } },
    "a server Codex does not configure with a command or URL is left out, and Orchestra's own server keeps its catalog entry");
  const forked = rpc({ id: 11, method: "thread/fork", params: { threadId: "t", cwd: "/task" } });
  assert.deepEqual(JSON.parse(await blocks.toAppServer(forked)).params.config.mcp_servers, { demo: { enabled: false } });
  assert.equal(questions.length, 1, "each folder is asked once");
  const notification = rpc({ method: "thread/started", params: { thread: { id: "t" } } });
  assert.deepEqual(blocks.fromAppServer(notification), { forward: notification });
  const refusal = rpc({ id: 7, error: { code: -32600, message: "failed to load configuration: invalid transport\nin `mcp_servers.demo`" } });
  assert.deepEqual(blocks.fromAppServer(refusal), { resend: start }, "the thread starts again as it was");
  const success = rpc({ id: 7, result: { thread: { id: "t" } } });
  assert.deepEqual(blocks.fromAppServer(success), { forward: success }, "the request is only retried once");
  const otherError = rpc({ id: 9, error: { code: -32600, message: "failed to load configuration: mcp_servers.demo" } });
  assert.deepEqual(blocks.fromAppServer(otherError), { forward: otherError }, "only a blocked request of ours is retried");
  for (const line of [rpc({ id: 10, method: "turn/start", params: { threadId: "t" } }), rpc({ method: "thread/start", params: { cwd: "/task" } }), "not json"]) {
    assert.equal(await blocks.toAppServer(line), line);
  }

  // The runtime host never passes Orchestra's own server names; a resumed thread need not repeat the catalog.
  const resumedQuestions = [];
  const resumedBlocks = codexServerBlocks({ blocked: ["demo", "missing"], send: (line) => resumedQuestions.push(JSON.parse(line)) });
  const resumed = rpc({ id: 8, method: "thread/resume", params: { threadId: "t" } });
  const resuming = resumedBlocks.toAppServer(resumed);
  assert.deepEqual(resumedQuestions.map(({ params }) => params), [{}], "a thread without a folder asks about Codex's own");
  resumedBlocks.fromAppServer(rpc({ id: resumedQuestions[0].id, result: { config: { mcp_servers: { demo: { url: "https://demo.example/mcp" } } } } }));
  assert.deepEqual(JSON.parse(await resuming).params.config, { mcp_servers: { demo: { enabled: false } } });
  const answer = rpc({ id: 8, result: { thread: { id: "t" } } });
  assert.deepEqual(resumedBlocks.fromAppServer(answer), { forward: answer });

  // An error, a malformed answer or silence names no server, so the thread starts as it was; a late answer is still kept back.
  const failing = [];
  const failed = codexServerBlocks({ blocked: ["demo"], send: (line) => failing.push(JSON.parse(line)), timeoutMs: 20 });
  const [refused, malformed, silent] = ["/refused", "/malformed", "/silent"].map((cwd, index) =>
    rpc({ id: 20 + index, method: "thread/start", params: { cwd } }));
  const answers = [failed.toAppServer(refused), failed.toAppServer(malformed), failed.toAppServer(silent)];
  assert.deepEqual(failing.map(({ params }) => params.cwd), ["/refused", "/malformed", "/silent"]);
  assert.deepEqual(failed.fromAppServer(rpc({ id: failing[0].id, error: { code: -32603, message: "config/read failed" } })), {});
  assert.deepEqual(failed.fromAppServer(rpc({ id: failing[1].id, result: { config: { mcp_servers: ["demo"] } } })), {});
  assert.deepEqual(await Promise.all(answers), [refused, malformed, silent]);
  assert.deepEqual(failed.fromAppServer(rpc({ id: failing[2].id, result: { config: { mcp_servers: { demo: { command: "demo" } } } } })), {},
    "an answer after the wait never reaches codex-acp");
  assert.equal(await failed.toAppServer(silent), silent, "the folder is not asked again");
  assert.equal(failing.length, 3);
  const unsent = codexServerBlocks({ blocked: ["demo"], send: () => { throw new Error("closed"); } });
  assert.equal(await unsent.toAppServer(refused), refused, "a question that cannot be sent blocks nothing");

  const none = codexServerBlocks({ blocked: [], send: () => assert.fail("nothing to ask") });
  assert.equal(await none.toAppServer(start), start);
  const configurationLine = rpc({ id: "orchestra:config/read:1", result: {} });
  assert.deepEqual(none.fromAppServer(configurationLine), { forward: configurationLine }, "only the stand-in's own questions are kept back");
  assert.equal(withCodexBlockedMcpServers(start, []), start);
  assert.equal(withCodexBlockedMcpServers(start, ["orchestra"]), start, "Orchestra's own servers are never switched off");
});

test("ADR-330: Codex read-only access is pinned in native thread and turn requests", () => {
  const environment = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" };
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const line = rpc({ id: 1, method, params: { model: "exact-model", sandbox: "workspace-write", config: { retained: true } } });
    const params = JSON.parse(withCodexWorkspaceAccess(line, environment)).params;
    assert.equal(params.sandbox, "read-only", method);
    assert.deepEqual(params.config, { retained: true, sandbox_mode: "read-only" });
    assert.equal(params.model, "exact-model");
    assert.equal(withCodexWorkspaceAccess(line, { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" }), line);
  }
  for (const method of ["turn/start", "thread/settings/update"]) {
    const params = JSON.parse(withCodexWorkspaceAccess(rpc({ id: 2, method,
      params: { threadId: "exact-thread", sandboxPolicy: { type: "workspaceWrite" } } }), environment)).params;
    assert.deepEqual(params.sandboxPolicy, { type: "readOnly" });
    assert.equal(params.threadId, "exact-thread");
  }
  const unrelated = rpc({ id: 3, method: "initialize", params: {} });
  assert.equal(withCodexWorkspaceAccess(unrelated, environment), unrelated);
});

test("ADR-466/FR-TOOL-001: Codex routes on-request approvals to the desktop without changing its sandbox", () => {
  const environment = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite", ORCHESTRA_ACP_COMMAND_PERMISSIONS: "1" };
  const params = { threadId: "thread", approvalPolicy: "on-request", approvalsReviewer: "auto_review",
    sandboxPolicy: { type: "workspaceWrite", networkAccess: false, writableRoots: ["work"] } };
  const line = rpc({ id: 1, method: "turn/start", params });
  assert.deepEqual(JSON.parse(withCodexWorkspaceAccess(line, environment)).params, { ...params, approvalsReviewer: "user" });
  assert.equal(withCodexWorkspaceAccess(line, { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" }), line);
  const never = rpc({ id: 2, method: "turn/start", params: { ...params, approvalPolicy: "never" } });
  assert.equal(withCodexWorkspaceAccess(never, environment), never);
});

test("ADR-330/FR-RUNTIME-008: Claude, Codex and OpenCode native compaction survives the pinned ACPX event parser", () => {
  for (const profile of [ACP_ADAPTER_PROFILES.claude, ACP_ADAPTER_PROFILES.codex, ACP_ADAPTER_PROFILES.opencode]) {
    const stream = profile.stream();
    const initialized = JSON.parse(stream.toAdapter(rpc({ id: 1, method: "initialize", params: {
      protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, session: { retained: {} } },
    } })));
    assert.deepEqual(initialized.params.clientCapabilities, { fs: { readTextFile: true }, session: { retained: {}, compaction: {} },
      ...(profile === ACP_ADAPTER_PROFILES.codex ? { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } } } } : {}) });
    for (const status of ["in_progress", "completed", "failed", "cancelled"]) {
      const [line] = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId: "s", update: {
        sessionUpdate: "compaction_update", compactionId: "native-1", status,
      } } }));
      const update = JSON.parse(line).params.update;
      assert.equal(update.sessionUpdate, status === "in_progress" ? "tool_call" : "tool_call_update");
      assert.equal(update.toolCallId, "orchestra-compaction:native-1");
      assert.equal(update.status, status === "cancelled" ? "failed" : status);
      assert.deepEqual(update.rawInput, { orchestraRuntimePhase: "compaction", compactionStatus: status });
    }
    for (const update of [
      { sessionUpdate: "compaction_update", compactionId: "native-1", status: "future-status", _meta: { retained: true } },
      { sessionUpdate: "future_update", status: "in_progress", _meta: { retained: true } },
    ]) {
      const unknown = rpc({ method: "session/update", params: { sessionId: "s", update } });
      assert.deepEqual(stream.fromAdapter(unknown), [unknown], "unknown lifecycle updates pass through unchanged");
    }
    const content = { type: "text", text: "native summary" };
    const [summary] = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate: "compaction_summary_chunk", content,
    } } }));
    assert.deepEqual(JSON.parse(summary).params.update, { sessionUpdate: "agent_thought_chunk", content });
  }
});

test("ADR-342: Claude sessions load the person's own settings beside the Orchestra catalog", () => {
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const sent = JSON.parse(withClaudeSessionOptions(rpc({ id: 1, method,
      params: { sessionId: "s", cwd: "/w", mcpServers: [{ type: "http", name: "orchestra", url: "http://127.0.0.1:1/orchestra", headers: [] }] } })));
    // Without strictMcpConfig, Claude adds its own MCP servers, plugins and connectors to the catalog.
    assert.deepEqual(sent.params._meta.claudeCode.options, { settingSources: ["user", "project", "local"], env: { MCP_TOOL_TIMEOUT: "130000" } }, method);
    assert.equal(sent.params.mcpServers[0].name, "orchestra", "the ACP catalog itself is unchanged");
  }
  // ACPX leaves the person's settings out of a new session; Claude loads them anyway.
  const created = JSON.parse(withClaudeSessionOptions(rpc({ id: 2, method: "session/new",
    params: { cwd: "/w", mcpServers: [], _meta: { systemPrompt: "x", claudeCode: { options: { model: "m", settingSources: ["project", "local"] } } } } })));
  assert.deepEqual(created.params._meta, { systemPrompt: "x", claudeCode: { options: { model: "m", settingSources: ["user", "project", "local"], env: { MCP_TOOL_TIMEOUT: "130000" } } } });
  assert.deepEqual(ACP_ADAPTER_PROFILES.claude.environment, {}, "claude.ai connectors are not switched off");
  for (const line of [rpc({ id: 3, method: "session/prompt", params: { sessionId: "s", prompt: [] } }), rpc({ id: 3, result: {} }), "not json"]) {
    assert.equal(withClaudeSessionOptions(line), line);
  }
});

test("ADR-400/FR-RUNTIME-008: the host adopts standing instructions once for a runtime with a system channel and reports their digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-system-instructions-"));
  try {
    const source = join(root, "system-instructions.md");
    const text = "STANDING | Work the assigned Task.\nReport to @agent.";
    await writeFile(source, text);
    for (const agent of ["claude", "codex", "ollama", "openrouter", "custom", "nvidia"]) {
      const stateDir = join(root, agent);
      await mkdir(stateDir);
      const environment = { ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE: source };
      assert.equal(await adoptSystemInstructions({ agent, stateDir, environment }), createHash("sha256").update(text).digest("hex"), agent);
      assert.equal(environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE, join(stateDir, "system-instructions.md"), "the shims read the host's own copy");
      assert.equal(await readFile(environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE, "utf8"), text);
    }
    const oversized = join(root, "oversized.md");
    await writeFile(oversized, "x".repeat(64 * 1024 + 1));
    const blank = join(root, "blank.md");
    await writeFile(blank, " \n");
    for (const [agent, file] of [["copilot", source], ["muse", source], ["claude", join(root, "missing.md")], ["claude", oversized],
      ["claude", blank], ["claude", "relative.md"]]) {
      const environment = { ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE: file };
      assert.equal(await adoptSystemInstructions({ agent, stateDir: root, environment }), undefined, `${agent} ${file}`);
      assert.equal(environment.ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE, undefined, "nothing adopted leaves nothing for the shims");
    }
    assert.equal(await adoptSystemInstructions({ agent: "claude", stateDir: root, environment: {} }), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ADR-400/FR-RUNTIME-008: Claude appends the adopted instructions to its system prompt; Codex threads take them as developer instructions", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-system-channel-"));
  try {
    const file = join(root, "system-instructions.md");
    const text = "STANDING | Work the assigned Task.";
    await writeFile(file, text);
    const environment = { ORCHESTRA_ACP_SYSTEM_INSTRUCTIONS_FILE: file };
    for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
      const meta = JSON.parse(withClaudeSessionOptions(rpc({ id: 1, method, params: { sessionId: "s", cwd: "/w", mcpServers: [] } }), environment)).params._meta;
      assert.deepEqual(meta.systemPrompt, { append: text, excludeDynamicSections: true }, method);
      assert.deepEqual(meta.claudeCode.options.settingSources, ["user", "project", "local"]);
    }
    assert.equal(JSON.parse(withClaudeSessionOptions(rpc({ id: 2, method: "session/new", params: { cwd: "/w", mcpServers: [] } }), {}))
      .params._meta.systemPrompt, undefined, "without adopted instructions Claude keeps its own system prompt");
    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      const line = rpc({ id: 3, method, params: { model: "exact-model", config: { retained: true } } });
      const params = JSON.parse(withCodexDeveloperInstructions(line, environment)).params;
      assert.equal(params.developerInstructions, text, method);
      assert.deepEqual(params.config, { retained: true });
      assert.equal(withCodexDeveloperInstructions(line, {}), line, "without adopted instructions the thread request is unchanged");
    }
    const own = JSON.parse(withCodexDeveloperInstructions(rpc({ id: 4, method: "thread/start", params: { developerInstructions: "Adapter's own." } }), environment));
    assert.equal(own.params.developerInstructions, `Adapter's own.\n\n${text}`, "an adapter's own developer instructions stay first");
    for (const line of [rpc({ id: 5, method: "turn/start", params: { threadId: "t" } }), "not json"]) {
      assert.equal(withCodexDeveloperInstructions(line, environment), line);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("P10TOKENS-01/ADR-256: input is always uncached input, whatever the provider's convention", () => {
  // OpenAI-style: prompt_tokens include cached tokens.
  assert.deepEqual(providerResponseUsage({ prompt_tokens: 1000, completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 20 } }),
  { inputTokens: 200, outputTokens: 50, cachedReadTokens: 800, thoughtTokens: 20 });
  // Anthropic-style: input_tokens already exclude cache reads and writes.
  assert.deepEqual(providerResponseUsage({ input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 70 }),
    { inputTokens: 30, outputTokens: 10, cachedReadTokens: 900, cachedWriteTokens: 70 });
  // Ollama native counts; nothing cached.
  assert.deepEqual(providerResponseUsage({ prompt_eval_count: 12, eval_count: 4 }), { inputTokens: 12, outputTokens: 4 });
  assert.equal(providerResponseUsage({}), undefined, "missing usage is absent, never zero");
});

test("P10TOKENS-01/ADR-256: Codex running totals become per-request increments without recounting history", () => {
  const usage = (input, cached, output, reasoning = 0) => ({ inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning });
  // First sight of a resumed thread counts only its last request.
  let step = codexUsageIncrement(undefined, { total: usage(10_000, 9_000, 400), last: usage(1_000, 900, 40) });
  assert.deepEqual(step.usage, { inputTokens: 100, outputTokens: 40, cachedReadTokens: 900, thoughtTokens: 0 });
  step = codexUsageIncrement(step.baseline, { total: usage(12_000, 10_500, 450, 5), last: usage(2_000, 1_500, 50, 5) });
  assert.deepEqual(step.usage, { inputTokens: 500, outputTokens: 50, cachedReadTokens: 1_500, thoughtTokens: 5 });
  const regressed = codexUsageIncrement(step.baseline, { total: usage(100, 0, 10), last: usage(100, 0, 10) });
  assert.equal(regressed.usage, undefined, "a replaced thread never produces negative usage");
  const threads = {};
  assert.equal(recordTokenUsage(threads, rpc({ method: "thread/tokenUsage/updated", params: { threadId: "t1",
    tokenUsage: { total: usage(5, 0, 1), last: usage(5, 0, 1), modelContextWindow: 200_000 } } })), "t1");
  assert.deepEqual(threads.t1.total, usage(5, 0, 1));
  assert.equal(recordTokenUsage(threads, rpc({ method: "turn/completed", params: {} })), undefined);
});

test("P10TOKENS-01/ADR-256: Claude reports each turn's usage just before its prompt result", () => {
  const stream = ACP_ADAPTER_PROFILES.claude.stream();
  stream.toAdapter(rpc({ id: 7, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
  const context = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 40_000, size: 200_000 } } });
  assert.deepEqual(stream.fromAdapter(context), [context], "context-only reports pass through unchanged");
  const result = rpc({ id: 7, result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 9_000, cachedWriteTokens: 500, totalTokens: 9_542 } } });
  const [injected, forwarded] = stream.fromAdapter(result);
  assert.equal(forwarded, result);
  const update = JSON.parse(injected).params.update;
  assert.deepEqual(update, { sessionUpdate: "usage_update", used: 40_000, size: 200_000,
    _meta: { usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 9_000, cachedWriteTokens: 500 } } });
  assert.deepEqual(stream.fromAdapter(result), [result], "an unknown or repeated result is not reported twice");
});

test("P10TOKENS-01/ADR-256: Codex usage_update carries the request's increment from the app-server totals", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-codex-usage-"));
  try {
    const usageFile = join(root, "adapter-usage.json");
    const stream = ACP_ADAPTER_PROFILES.codex.stream({ usageFile });
    const totals = (input, cached, output) => ({ inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 0 });
    const update = rpc({ method: "session/update", params: { sessionId: "thread-1", update: { sessionUpdate: "usage_update", used: 9_000, size: 200_000 } } });
    assert.deepEqual(stream.fromAdapter(update), [update], "no totals yet: nothing attached");
    await writeFile(usageFile, JSON.stringify({ version: 1, threads: { "thread-1": { total: totals(1_000, 0, 50), last: totals(1_000, 0, 50) } } }));
    assert.deepEqual(JSON.parse(stream.fromAdapter(update)[0]).params.update._meta.usage, { inputTokens: 1_000, outputTokens: 50, cachedReadTokens: 0, thoughtTokens: 0 });
    await writeFile(usageFile, JSON.stringify({ version: 1, threads: { "thread-1": { total: totals(2_500, 1_000, 80), last: totals(1_500, 1_000, 30) } } }));
    assert.deepEqual(JSON.parse(stream.fromAdapter(update)[0]).params.update._meta.usage, { inputTokens: 500, outputTokens: 30, cachedReadTokens: 1_000, thoughtTokens: 0 });
    assert.deepEqual(stream.fromAdapter(update), [update], "an unchanged total adds nothing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("P10ACPREVIEW-01/ADR-256: Codex subagent threads count toward the session, and a resumed thread's history does not", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-codex-subagents-"));
  try {
    const usageFile = join(root, "adapter-usage.json");
    const stream = ACP_ADAPTER_PROFILES.codex.stream({ usageFile });
    const totals = (input, output) => ({ inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 });
    const threads = {};
    /** The app-server shim records one thread's running totals, as it does for every thread it sees. */
    const report = async (threadId, total, last) => {
      recordTokenUsage(threads, rpc({ method: "thread/tokenUsage/updated", params: { threadId, tokenUsage: { total, last } } }));
      await writeFile(usageFile, JSON.stringify({ version: 1, threads }));
    };
    const update = rpc({ method: "session/update", params: { sessionId: "root", update: { sessionUpdate: "usage_update", used: 9_000, size: 200_000 } } });
    // The resumed session thread already holds 50,000 input tokens of history; its first request here adds 2,000.
    await report("root", totals(52_000, 1_000), totals(2_000, 100));
    assert.deepEqual(JSON.parse(stream.fromAdapter(update)[0]).params.update._meta.usage,
      { inputTokens: 2_000, outputTokens: 100, cachedReadTokens: 0, thoughtTokens: 0 });
    // Codex spawns a subagent; its thread makes three requests before the session reports again.
    await report("child", totals(10_000, 500), totals(10_000, 500));
    await report("child", totals(25_000, 900), totals(15_000, 400));
    await report("child", totals(45_000, 1_500), totals(20_000, 600));
    await report("root", totals(55_000, 1_200), totals(3_000, 200));
    assert.deepEqual(JSON.parse(stream.fromAdapter(update)[0]).params.update._meta.usage,
      { inputTokens: 48_000, outputTokens: 1_700, cachedReadTokens: 0, thoughtTokens: 0 });
    assert.deepEqual(stream.fromAdapter(update), [update], "nothing new: nothing attached");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("P10ACPREVIEW-01/ADR-256: Claude's turn usage includes its Task subagents", () => {
  const stream = ACP_ADAPTER_PROFILES.claude.stream();
  stream.toAdapter(rpc({ id: 8, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
  const row = (model, input, output, cacheRead, cacheWrite) => ({ model, token_count: { totalTokens: input + output + cacheRead + cacheWrite,
    inputTokens: input, cachedInputTokens: cacheRead, cachedWriteTokens: cacheWrite, outputTokens: output, reasoningOutputTokens: 0 } });
  // `usage` is the main agent alone, as the SDK reports it; the per-model rows add the subagent's model.
  const result = rpc({ id: 8, result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 12, cachedReadTokens: 9_000, cachedWriteTokens: 500 },
    _meta: { quota: { model_usage: [row("claude-opus-5-5", 30, 12, 9_000, 500), row("claude-sonnet-5-5", 4_000, 800, 20_000, 1_000)] } } } });
  const [injected, forwarded] = stream.fromAdapter(result);
  assert.equal(forwarded, result);
  assert.deepEqual(JSON.parse(injected).params.update._meta.usage,
    { inputTokens: 4_030, outputTokens: 812, cachedReadTokens: 29_000, cachedWriteTokens: 1_500 });
  // Without per-model rows the main agent's usage still counts.
  stream.toAdapter(rpc({ id: 9, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
  const [plain] = stream.fromAdapter(rpc({ id: 9, result: { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3 },
    _meta: { quota: { model_usage: [] } } } }));
  assert.deepEqual(JSON.parse(plain).params.update._meta.usage, { inputTokens: 7, outputTokens: 3 });
});

test("ADR-496: a Claude plan's window rides after its usage update as one finished private line; nothing else is kept", () => {
  const info = { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.82, resetsAt: 1_765_500_000,
    isUsingOverage: false, overageStatus: "allowed", surpassedThreshold: 0.8, organizationId: "org-secret" };
  assert.deepEqual(claudePlanUsageReport({ "_claude/rateLimit": info }), { windows: [
    { kind: "fiveHour", usedPercent: 82, resetsAt: "2025-12-12T00:40:00.000Z", state: "warning" }], extraUsageInUse: false });
  assert.deepEqual(claudePlanUsageReport({ "_claude/rateLimit": { status: "rejected", rateLimitType: "seven_day_opus", utilization: 100 } }),
    { windows: [{ kind: "weeklyOpus", usedPercent: 100, state: "limited" }] }, "a percent reads as a percent");
  assert.deepEqual(claudePlanUsageReport({ "_claude/rateLimit": { status: "allowed", overageInUse: true } }),
    { windows: [], extraUsageInUse: true }, "a report naming no window still says extra usage is in use");
  for (const meta of [{}, { usage: { inputTokens: 1 } }, { "_claude/rateLimit": "x" },
    { "_claude/rateLimit": { rateLimitType: "five_hour", utilization: 7 } }].map((value) => value)) {
    assert.equal(JSON.stringify(claudePlanUsageReport(meta) ?? null).includes("org-secret"), false);
  }
  assert.equal(claudePlanUsageReport({ "_claude/rateLimit": { status: "allowed" } }), undefined, "nothing to show, nothing sent");
  assert.equal(claudePlanUsageReport({ "_claude/rateLimit": { rateLimitType: "five_hour", utilization: 101 } }), undefined);

  const stream = ACP_ADAPTER_PROFILES.claude.stream();
  const update = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 9_000, size: 200_000,
    _meta: { "_claude/rateLimit": info } } } });
  const [forwarded, plan] = stream.fromAdapter(update);
  assert.equal(forwarded, update, "the usage update itself passes unchanged");
  const carrier = JSON.parse(plan).params;
  assert.equal(carrier.sessionId, "s");
  assert.deepEqual(carrier.update, { sessionUpdate: "tool_call", toolCallId: "orchestra-plan-usage:1", kind: "other", title: "Plan usage",
    status: "completed", rawInput: { orchestraRuntimePhase: "planUsage", planUsage: claudePlanUsageReport({ "_claude/rateLimit": info }) } });
  assert.equal(plan.includes("org-secret"), false, "only the window, its share, its reset and the flag cross");
  assert.equal(JSON.parse(stream.fromAdapter(update)[1]).params.update.toolCallId, "orchestra-plan-usage:2", "each report has its own carrier");
  const plain = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 9_000, size: 200_000 } } });
  assert.deepEqual(stream.fromAdapter(plain), [plain], "no plan, no extra line");
  const copilot = ACP_ADAPTER_PROFILES.copilot.stream();
  assert.equal(copilot.fromAdapter(update).length, 1, "only Claude's profile reads Claude's plan");
});

test("P10COPILOTUSAGE-01/ADR-384: Copilot's uncached input is its input less cache reads; no report is not usage", () => {
  assert.deepEqual(copilotPromptUsage({ stopReason: "end_turn", usage: { totalTokens: 13_400, inputTokens: 12_000,
    outputTokens: 900, cachedReadTokens: 10_500, cachedWriteTokens: 0, thoughtTokens: 500 } }),
  { inputTokens: 1_500, outputTokens: 900, cachedReadTokens: 10_500, cachedWriteTokens: 0, thoughtTokens: 500 });
  // ACP marks the cache and thought counts optional and nullable.
  assert.deepEqual(copilotPromptUsage({ usage: { totalTokens: 50, inputTokens: 40, outputTokens: 10, cachedReadTokens: null, thoughtTokens: null } }),
    { inputTokens: 40, outputTokens: 10 });
  assert.deepEqual(copilotPromptUsage({ usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 25 } }),
    { inputTokens: 0, outputTokens: 2, cachedReadTokens: 25 }, "input never goes below zero");
  assert.deepEqual(copilotPromptUsage({ usage: { inputTokens: "40", outputTokens: 10, cachedReadTokens: 5 } }),
    { outputTokens: 10, cachedReadTokens: 5 }, "a malformed count stays absent");
  for (const result of [undefined, null, {}, { stopReason: "end_turn" }, { usage: null }, { usage: [] }, { usage: {} }]) {
    assert.equal(copilotPromptUsage(result), undefined, `nothing measured: ${JSON.stringify(result)}`);
  }
  assert.equal(hasTokens(copilotPromptUsage({ usage: { inputTokens: 0, outputTokens: 0 } })), false, "an all-zero report is not usage");
});

test("P10COPILOTUSAGE-01/ADR-384: Copilot reports each turn's usage once, just before its prompt result", () => {
  const stream = ACP_ADAPTER_PROFILES.copilot.stream();
  // Copilot is not asked for the Claude/Codex compaction extension; the rest of its stream is untouched.
  const initialize = rpc({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true } } } });
  assert.equal(stream.toAdapter(initialize), initialize);
  const compaction = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "compaction_update", compactionId: "c", status: "completed" } } });
  assert.deepEqual(stream.fromAdapter(compaction), [compaction]);
  stream.toAdapter(rpc({ id: 7, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
  const context = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 40_000, size: 128_000,
    cost: { amount: 0.12, currency: "USD" } } } });
  assert.deepEqual(stream.fromAdapter(context), [context], "a context reading passes through unchanged");
  // Counts Copilot puts in its own usage_update are removed; the window, cost and other metadata stay.
  const [live] = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update",
    used: 41_000, size: 128_000, cost: { amount: 0.13, currency: "USD" }, _meta: { usage: { inputTokens: 999 }, other: true } } } }));
  assert.deepEqual(JSON.parse(live).params.update, { sessionUpdate: "usage_update", used: 41_000, size: 128_000,
    cost: { amount: 0.13, currency: "USD" }, _meta: { other: true } });
  const result = rpc({ id: 7, result: { stopReason: "end_turn", usage: { totalTokens: 13_400, inputTokens: 12_000, outputTokens: 900, cachedReadTokens: 10_500 } } });
  const [injected, forwarded] = stream.fromAdapter(result);
  assert.equal(forwarded, result, "the prompt result itself is forwarded unchanged");
  assert.deepEqual(JSON.parse(injected).params, { sessionId: "s", update: { sessionUpdate: "usage_update", used: 41_000, size: 128_000,
    _meta: { usage: { inputTokens: 1_500, outputTokens: 900, cachedReadTokens: 10_500 } } } });
  assert.deepEqual(stream.fromAdapter(result), [result], "a repeated result is not reported twice");
  stream.toAdapter(rpc({ id: 8, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
  const older = rpc({ id: 8, result: { stopReason: "end_turn" } });
  assert.deepEqual(stream.fromAdapter(older), [older], "a Copilot without usage in its results reports nothing");
});

test("P10COPILOTUSAGE-01/ADR-384: a shim runs under Node and starts a native adapter directly", () => {
  assert.deepEqual(adapterProcess("C:\\npm\\@github\\copilot-win32-x64\\copilot.exe", ["--acp", "--stdio"], "node.exe"),
    { command: "C:\\npm\\@github\\copilot-win32-x64\\copilot.exe", args: ["--acp", "--stdio"] });
  assert.deepEqual(adapterProcess("/opt/copilot/copilot", ["--acp"], "/usr/bin/node"), { command: "/opt/copilot/copilot", args: ["--acp"] });
  for (const entry of ["/r/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js", "C:\\fixture\\adapter.MJS", "/w/adapter.cjs"]) {
    assert.deepEqual(adapterProcess(entry, ["--flag"], "node"), { command: "node", args: [entry, "--flag"] }, entry);
  }
  const line = (adapter) => adapterCommandLine({ adapter, nodeExecutable: "node", shimEntry: "shim.js", adapterEntry: "entry", adapterArguments: ["--a"] });
  assert.deepEqual(line({ launchWithNode: false, shim: "copilot" }), ["node", "shim.js", "copilot", "entry", "--a"],
    "the shim runs under Node even when its adapter is native");
  assert.deepEqual(line({ launchWithNode: true, shim: "claude" }), ["node", "shim.js", "claude", "entry", "--a"]);
  assert.deepEqual(line({ launchWithNode: false }), ["entry", "--a"], "an unshimmed native adapter starts directly");
  assert.deepEqual(line({ launchWithNode: true }), ["node", "entry", "--a"]);
});

test("P10COPILOTUSAGE-01/ADR-384: through the shim and the pinned ACPX parser, a Copilot turn carries its usage breakdown", async () => {
  const { createAcpRuntime, createRuntimeStore, createAgentRegistry } = await import("../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "orchestra-copilot-usage-"));
  const adapter = join(root, "fixture.mjs");
  await writeFile(adapter, `import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    if (request.params.clientCapabilities?.session?.compaction) throw new Error("compaction extension sent to Copilot");
    send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } },
      agentInfo: { name: "fixture-copilot", version: "1" } } });
  } else if (request.method === "session/new") send({ id: request.id, result: { sessionId: "copilot-session" } });
  else if (request.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId: "copilot-session", update: { sessionUpdate: "usage_update", used: 41000, size: 128000,
      cost: { amount: 0.12, currency: "USD" }, _meta: { usage: { inputTokens: 999, outputTokens: 999 } } } } });
    send({ id: request.id, result: { stopReason: "end_turn",
      usage: { totalTokens: 13400, inputTokens: 12000, outputTokens: 900, cachedReadTokens: 10500, thoughtTokens: 500 } } });
  } else if (request.id !== undefined) send({ id: request.id, result: {} });
});`);
  try {
    // This Node stands in for Copilot's native executable: the shim starts it directly, with the host's arguments.
    const runtime = createAcpRuntime({ cwd: root, sessionStore: createRuntimeStore({ stateDir: join(root, "state") }),
      agentRegistry: createAgentRegistry({ overrides: { copilot: [process.execPath, shim, "copilot", process.execPath, adapter] } }),
      permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 5000, probeAgent: "copilot" });
    const handle = await runtime.ensureSession({ sessionKey: "copilot", agent: "copilot", mode: "persistent", cwd: root });
    try {
      const turn = runtime.startTurn({ handle, text: "fixture", mode: "prompt", requestId: "one", timeoutMs: 5000 });
      const events = []; for await (const event of turn.events) events.push(event);
      assert.equal((await turn.result).status, "completed");
      const usage = events.filter(event => event.type === "status" && event.tag === "usage_update");
      assert.equal(usage.length, 2, "Copilot's live reading, then the turn's measurement");
      assert.equal(usage[0].breakdown, undefined, "Copilot's own counts are not counted");
      assert.deepEqual([usage[0].used, usage[0].size, usage[0].cost], [41000, 128000, { amount: 0.12, currency: "USD" }]);
      assert.deepEqual(usage[1].breakdown, { inputTokens: 1500, outputTokens: 900, cachedReadTokens: 10500, thoughtTokens: 500 });
      assert.deepEqual([usage[1].used, usage[1].size], [41000, 128000], "the measurement repeats the last context reading");
    } finally { await runtime.close({ handle, reason: "fixture", discardPersistentState: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("ADR-459/FR-RUNTIME-008: a typed Codex model error remains failed through the pinned ACPX parser", async () => {
  const { createAcpRuntime, createRuntimeStore, createAgentRegistry } = await import("../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const { normalizeTurnResult } = await import("../../integrations/acp/runtime-host/turn-result.js");
  const root = await mkdtemp(join(tmpdir(), "orchestra-codex-typed-failure-")), adapter = join(root, "fixture.mjs");
  await writeFile(adapter, `import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    if (!request.params.clientCapabilities?._meta?.jetbrains?.air?.capabilities.includes("sessionFailure")) throw new Error("typed failure not negotiated");
    send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } }, agentInfo: { name: "fixture", version: "1" } } });
  } else if (request.method === "session/new") send({ id: request.id, result: { sessionId: "typed-session" } });
  else if (request.method === "session/prompt") send({ id: request.id, result: { stopReason: "end_turn", _meta: { jetbrains: { air: { version: 1,
    sessionFailure: { id: "native-turn:error", severity: "error", category: "provider_error", title: '{"error":{"code":"model_not_found"}}' } } } } } });
  else if (request.id !== undefined) send({ id: request.id, result: {} });
});`);
  try {
    const runtime = createAcpRuntime({ cwd: root, sessionStore: createRuntimeStore({ stateDir: join(root, "state") }),
      agentRegistry: createAgentRegistry({ overrides: { codex: [process.execPath, shim, "codex", adapter] } }),
      permissionMode: "approve-reads", nonInteractivePermissions: "fail", timeoutMs: 5000, probeAgent: "codex" });
    const handle = await runtime.ensureSession({ sessionKey: "codex", agent: "codex", mode: "persistent", cwd: root });
    try {
      const turn = runtime.startTurn({ handle, text: "fixture", mode: "prompt", requestId: "one", timeoutMs: 5000 });
      for await (const _event of turn.events) { /* Consume the real pinned parser without another model request. */ }
      const result = normalizeTurnResult(await turn.result);
      assert.equal(result.status, "failed");
      assert.equal(result.error.code, "MODEL_UNSUPPORTED");
      assert.equal(result.error.retryable, false);
    } finally { await runtime.close({ handle, reason: "fixture", discardPersistentState: true }); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("P10MCPISOLATION-01/ADR-257: the shim runs the adapter with its profile environment and forwards the stream", async () => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-acp-shim-"));
  try {
    const adapter = join(root, "fake-adapter.mjs");
    await writeFile(adapter, `import { createInterface } from "node:readline";
process.stdout.write(JSON.stringify({ env: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? null, usageFile: process.env.ORCHESTRA_ACP_USAGE_FILE ?? null,
  argv: process.argv.slice(2) }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "session/prompt") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } } }) + "\\n");
  else process.stdout.write(line + "\\n");
});
`);
    const usageBase = join(root, "adapter-usage.json");
    const { ENABLE_CLAUDEAI_MCP_SERVERS: _connectors, ...environment } = process.env;
    const child = spawn(process.execPath, [shim, "claude", adapter, "--flag"], { stdio: ["pipe", "pipe", "inherit"],
      env: { ...environment, ORCHESTRA_ACP_USAGE_FILE: usageBase } });
    const lines = [];
    createInterface({ input: child.stdout }).on("line", (line) => lines.push(line));
    const line = async (index) => {
      for (let turn = 0; turn < 400 && lines.length <= index; turn++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(lines.length > index, `adapter output line ${index}`);
      return lines[index];
    };
    // The adapter process gets its own usage file, so its counts are never mixed with another adapter's, and
    // claude.ai connectors stay on (ADR-342).
    assert.deepEqual(JSON.parse(await line(0)), { env: null, usageFile: `${usageBase}.${child.pid}`, argv: ["--flag"] });
    child.stdin.write(`${rpc({ id: 1, method: "session/resume", params: { sessionId: "s", cwd: "/w", mcpServers: [] } })}\n`);
    assert.deepEqual(JSON.parse(await line(1)).params._meta.claudeCode.options, { settingSources: ["user", "project", "local"], env: { MCP_TOOL_TIMEOUT: "130000" } });
    child.stdin.write(`${rpc({ id: 2, method: "session/prompt", params: { sessionId: "s", prompt: [] } })}\n`);
    assert.deepEqual(JSON.parse(await line(2)).params.update._meta.usage, { inputTokens: 5, outputTokens: 2 });
    assert.equal(JSON.parse(await line(3)).id, 2);
    child.stdin.end();
    assert.equal(await new Promise((resolve) => child.once("exit", resolve)), 0, "adapter exit status is propagated");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ADR-262: Codex thread requests give every MCP server a tool-call timeout", async () => {
  const { withCodexMcpToolTimeouts } = await import("../../integrations/acp/runtime-host/acp-adapter-profiles.js");
  const defaultToolTimeoutSec = 130; // Configured two-minute allowance plus the response window, outside receipt draining.
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const sent = JSON.parse(withCodexMcpToolTimeouts(rpc({ id: 1, method, params: { cwd: "/w", config: { model: "m", mcp_servers: {
      orchestra: { url: "http://127.0.0.1:1/orchestra", http_headers: { Authorization: "Bearer x" } },
      configured: { url: "http://127.0.0.1:1/other", tool_timeout_sec: 30 },
    } } } })));
    assert.equal(sent.params.config.mcp_servers.orchestra.tool_timeout_sec, defaultToolTimeoutSec, method);
    assert.equal(sent.params.config.mcp_servers.orchestra.url, "http://127.0.0.1:1/orchestra");
    assert.equal(sent.params.config.mcp_servers.configured.tool_timeout_sec, 30, "an explicit timeout is kept");
    assert.equal(sent.params.config.model, "m");
  }
  for (const line of [rpc({ id: 2, method: "turn/start", params: { config: { mcp_servers: { a: { url: "u" } } } } }),
    rpc({ id: 3, method: "thread/start", params: { cwd: "/w" } }), "not json"]) {
    assert.equal(withCodexMcpToolTimeouts(line), line);
  }
});

test("ADR-416: the Codex stand-in runs the installed Codex the service admitted, and starts nothing without it", async () => {
  const standIn = fileURLToPath(new URL("../../integrations/acp/runtime-host/codex-app-server-usage.js", import.meta.url));
  const root = await mkdtemp(join(tmpdir(), "orchestra-codex-stand-in-"));
  try {
    // Node plays the installed Codex: `codex app-server` becomes `node app-server`, run from the working folder.
    await writeFile(join(root, "app-server"), `const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { argv: process.argv.slice(2), received: message } }) + "\\n");
});
`);
    await writeFile(join(root, "version.cjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
    const { ORCHESTRA_CODEX_EXECUTABLE: _ambient, ORCHESTRA_ACP_USAGE_FILE: _usage, ORCHESTRA_ACP_WORKSPACE_ACCESS: _access,
      CODEX_CONFIG: _config, ...environment } = process.env;
    const run = (args, env, input = "") => new Promise((resolve) => {
      const child = spawn(process.execPath, [standIn, ...args], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdin.on("error", () => undefined);
      child.stdin.end(input);
      child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
    for (const configured of [undefined, "codex"]) {
      const refused = await run(["app-server"], { ...environment, ...(configured === undefined ? {} : { ORCHESTRA_CODEX_EXECUTABLE: configured }) });
      assert.equal(refused.code, 1, `${configured}: the stand-in starts nothing`);
      assert.equal(refused.stdout, "");
      assert.match(refused.stderr, /ORCHESTRA_CODEX_EXECUTABLE_REQUIRED/u);
    }
    const installed = { ...environment, ORCHESTRA_CODEX_EXECUTABLE: process.execPath };
    const direct = await run([join(root, "version.cjs"), "--version"], installed);
    assert.equal(direct.code, 0);
    assert.deepEqual(JSON.parse(direct.stdout), ["--version"], "other commands run the installed Codex with codex-acp's arguments");
    const thread = rpc({ id: 7, method: "thread/start", params: { cwd: root, config: { mcp_servers: { orchestra: { url: "http://127.0.0.1:1/o" } } } } });
    const server = await run(["app-server"], installed, `${thread}\n`);
    assert.equal(server.code, 0);
    const reply = JSON.parse(server.stdout.trim());
    assert.equal(reply.id, 7);
    assert.deepEqual(reply.result.argv, [], "the installed Codex itself serves `app-server`; no bundled entry sits between");
    assert.equal(reply.result.received.params.config.mcp_servers.orchestra.tool_timeout_sec, 130, "the stand-in's rewrites still apply (ADR-262)");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ADR-417: the Codex stand-in asks Codex's own server which blocked servers a folder configures, keeping client lines in order", async () => {
  const standIn = fileURLToPath(new URL("../../integrations/acp/runtime-host/codex-app-server-usage.js", import.meta.url));
  const root = await mkdtemp(join(tmpdir(), "orchestra-codex-config-read-"));
  try {
    // Node plays Codex's server: it answers `config/read` a little late, for one folder only, and echoes every other line
    // with the methods it had received by then. No second Codex process runs.
    await writeFile(join(root, "app-server"), `const { createInterface } = require("node:readline");
const seen = [];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  seen.push(message.method);
  if (message.method === "config/read") {
    const answer = message.params.cwd === "/configured"
      ? { result: { config: { mcp_servers: { demo: { command: "demo", enabled: true }, other: { url: "https://other.example/mcp" } } }, origins: {}, layers: null } }
      : { error: { code: -32603, message: "no configuration" } };
    setTimeout(() => send({ id: message.id, ...answer }), 150);
    return;
  }
  send({ id: message.id, result: { seen: [...seen], received: message } });
});
`);
    const { ORCHESTRA_ACP_USAGE_FILE: _usage, ORCHESTRA_ACP_WORKSPACE_ACCESS: _access, CODEX_CONFIG: _config, ...environment } = process.env;
    const input = [
      rpc({ id: 7, method: "thread/start", params: { cwd: "/configured" } }),
      rpc({ id: 8, method: "turn/start", params: { threadId: "t" } }),
      rpc({ id: 9, method: "thread/resume", params: { threadId: "t", cwd: "/configured" } }),
      rpc({ id: 10, method: "thread/start", params: { cwd: "/unconfigured" } }),
    ].join("\n");
    const child = spawn(process.execPath, [standIn, "app-server"], { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...environment,
      ORCHESTRA_CODEX_EXECUTABLE: process.execPath, ORCHESTRA_ACP_BLOCKED_MCP_SERVERS: JSON.stringify(["demo", "missing"]) } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(`${input}\n`);
    const code = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(code, 0, stderr);
    const replies = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(replies.map(({ id }) => id), [7, 8, 9, 10], "codex-acp sees only answers to its own requests, in order");
    const [started, turn, resumed, unconfigured] = replies.map(({ result }) => result);
    assert.deepEqual(started.seen, ["config/read", "thread/start"], "the thread waits for Codex's answer about its folder");
    assert.deepEqual(started.received.params.config.mcp_servers, { demo: { enabled: false } },
      "only a blocked server Codex configures is switched off");
    assert.deepEqual(turn.seen, ["config/read", "thread/start", "turn/start"], "a later line never overtakes the waiting thread");
    assert.deepEqual(resumed.seen.filter((method) => method === "config/read"), ["config/read"], "each folder is asked once");
    assert.deepEqual(resumed.received.params.config.mcp_servers, { demo: { enabled: false } });
    assert.deepEqual(unconfigured.seen.filter((method) => method === "config/read"), ["config/read", "config/read"]);
    assert.equal(unconfigured.received.params.config, undefined, "an error blocks nothing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("P10MODELPREFERENCES-01/FR-RUNTIME-006: missing catalog models retain only correlated native preferences", () => {
  for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
    const models = codexSessionModels("gpt-6.1-sol");
    let id = 0;
    const exchange = (method, params, result, error) => {
      const request = rpc({ id: ++id, method, params });
      assert.equal(models.toAppServer(request), request);
      const response = rpc({ id, ...(error ? { error } : { result }) });
      return { original: response, forwarded: models.fromAppServer(response) };
    };
    const catalog = () => exchange("model/list", { cursor: null }, { data: [], nextCursor: null });
    const initial = catalog();
    assert.equal(initial.forwarded, initial.original, "catalog alone proves no preference");
    const open = exchange(method, {}, { thread: { id: "native-thread" }, model: "gpt-6.1-sol", reasoningEffort: "xhigh", serviceTier: "fast" });
    assert.equal(open.forwarded, open.original);
    const result = JSON.parse(catalog().forwarded).result;
    assert.equal(result.data.length, 1);
    const selected = result.data[0];
    assert.equal(selected.id, "gpt-6.1-sol");
    assert.deepEqual(selected.supportedReasoningEfforts.map(value => value.reasoningEffort), ["xhigh"]);
    assert.deepEqual(selected.additionalSpeedTiers, ["fast"]);
    // Existing facts always win, including across pagination.
    const native = { id: "gpt-6.1-sol", supportedReasoningEfforts: [], inputModalities: ["text"] };
    const page = exchange("model/list", { cursor: null }, { data: [native], nextCursor: "next" });
    assert.equal(page.forwarded, page.original);
    const last = exchange("model/list", { cursor: "next" }, { data: [], nextCursor: null });
    assert.equal(last.forwarded, last.original);
    const complete = exchange("model/list", { cursor: null }, { data: [native], nextCursor: null });
    assert.equal(complete.forwarded, complete.original);
    // Unknown, failed and mismatched acknowledgements never grant controls.
    for (const response of [{ model: "other", reasoningEffort: "xhigh", thread: { id: "t" } },
      { model: "gpt-6.1-sol", reasoningEffort: "arbitrary", thread: { id: "t" } },
      { model: "gpt-6.1-sol", reasoningEffort: "xhigh" }, undefined]) {
      exchange(method, {}, response, response === undefined ? { code: -1 } : undefined);
      const current = catalog();
      assert.equal(current.forwarded, current.original);
    }
    for (const line of ["invalid json", rpc({ method: "turn/started", params: { private: "never retained" } }),
      rpc({ id: 999, result: { model: "gpt-6.1-sol", reasoningEffort: "xhigh", thread: { id: "t" } } })]) {
      assert.equal(models.toAppServer(line), line);
      assert.equal(models.fromAppServer(line), line);
    }
  }
});

// The native catalog and an acknowledged selection are different sources of truth.
test("P10MODELPREFERENCES-01/UI-157: only native per-model controls enter discovery", () => {
  const catalogs = [];
  const shim = codexSessionModels("unlisted", value => catalogs.push(value));
  const send = (value) => shim.toAppServer(rpc(value));
  const receive = (value) => JSON.parse(shim.fromAppServer(rpc(value)));
  send({ id: 1, method: "thread/start", params: {} });
  receive({ id: 1, result: { model: "unlisted", thread: { id: "t" }, reasoningEffort: "xhigh", serviceTier: "fast" } });
  const a = { id: "model-a", supportedReasoningEfforts: [{ reasoningEffort: "none" }, { reasoningEffort: "ultra" }], defaultReasoningEffort: "ultra", additionalSpeedTiers: [] };
  const b = { id: "model-b", supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high", additionalSpeedTiers: ["fast"] };
  send({ id: 2, method: "model/list", params: {} });
  receive({ id: 2, result: { data: [a], nextCursor: "next" } });
  assert.equal(catalogs.length, 0);
  send({ id: 3, method: "model/list", params: { cursor: "next" } });
  const response = receive({ id: 3, result: { data: [b], nextCursor: null } });
  assert.equal(response.result.data.at(-1).id, "unlisted");
  assert.deepEqual(catalogs, [[a, b]], "the session acknowledgement never invents a published capability catalog");
  assert.deepEqual(nativeCodexModelControls(catalogs[0]), [
    { id: "model-a", controls: { reasoningEfforts: ["none", "ultra"], defaultReasoningEffort: "ultra", speeds: ["standard"] } },
    { id: "model-b", controls: { reasoningEfforts: ["high"], defaultReasoningEffort: "high", speeds: ["standard", "fast"] } },
  ]);
  assert.deepEqual(nativeCodexModelControls([{ id: "missing" }, { ...a, supportedReasoningEfforts: [{ reasoningEffort: "bad value" }] }]),
    [{ id: "model-a", controls: { speeds: ["standard"] } }]);
  assert.deepEqual(nativeCodexModelControls([{ id: "partial", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }]),
    [{ id: "partial", controls: { reasoningEfforts: ["low"] } }]);
  const nativeCatalog = nativeCodexModelCatalog([...catalogs[0], { id: "unknown-controls" }]);
  assert.deepEqual(nativeCatalog.modelIds, ["model-a", "model-b", "unknown-controls"]);
  assert.equal(nativeCatalog.modelIds.includes("unlisted"), false,
    "a correlated thread acknowledgement stays session-local even when the ACP picker inserts it");
  assert.deepEqual(nativeCatalog.controls, nativeCodexModelControls(catalogs[0]));
  assert.deepEqual(parseNativeCodexModelCatalog(JSON.stringify(nativeCatalog)), nativeCatalog);
  const status = { models: { currentModelId: "a" }, details: { configOptions: [
    { id: "reasoning_effort", options: [{ value: "low" }, { value: "high" }] },
    { id: "fast", type: "select", options: [{ value: "off" }, { value: "on" }] },
  ] } };
  assert.deepEqual(currentAcpModelControls(status, "a"), { reasoningEfforts: ["low", "high"], speeds: ["standard", "fast"] });
  assert.equal(currentAcpModelControls(status, "b"), undefined);
  const aliasStatus = { models: { currentModelId: "a" }, details: { configOptions: [null,
    { id: "effort", options: [{ options: [{ value: "max" }] }] }, { id: "fast-mode", type: "boolean" },
  ] } };
  assert.deepEqual(currentAcpModelControls(aliasStatus, "a"), { reasoningEfforts: ["max"], speeds: ["standard", "fast"] });
  assert.equal(currentAcpModelControls({ models: { currentModelId: "a" }, details: { configOptions: [{ id: "effort", options: [null] }] } }, "a"), undefined);
});
