import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";
import { createNativeToolPermissions } from "../../integrations/acp/runtime-host/native-tool-permissions.js";
import { createAcpPermissionHandler, createPublicCommentaryController } from "../../integrations/acp/runtime-host/public-commentary.js";
import { createPermissionDiagnostics } from "../../integrations/acp/runtime-host/permission-diagnostics.js";

function nativeRequest(command, toolCallId, overrides = {}) {
  return { sessionId: "native-session", inferredKind: "execute", raw: { toolCall: {
    name: "PowerShell", title: command, toolCallId, rawInput: { command }, ...overrides,
  }, options: [{ kind: "allow_once", optionId: "allow" }, { kind: "reject_once", optionId: "reject" }] } };
}

test("FR-TOOL-001: Claude waits for a live decision and applies Allow once only to the original call", async () => {
  const control = createNativeToolPermissions({ timeoutMs: 60_000 });
  const signal = new AbortController();
  const stop = control.begin("native-session", signal.signal);
  const traces = [];
  let checks = 0;
  const decide = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async () => { checks += 1; }, workspaceAccess: "readWrite",
    toolPermissions: control, permissionDiagnostics: createPermissionDiagnostics(note => traces.push(note)) });
  const command = "git status --short\nWrite-Output '<waiting>'";
  // A shell's title is the command. A title resembling MCP cannot skip the prompt.
  const one = decide(nativeRequest(command, "tool-one", { title: "mcp.orchestra.git_inspect" }));
  const two = decide(nativeRequest("npm test", "tool-two"));
  try {
    await new Promise(setImmediate);
    const [first, second] = control.list();
    assert.equal(first.command, command);
    assert.equal(first.tool, "PowerShell");
    assert.equal(second.command, "npm test");
    assert.equal(checks, 2, "one scope check before each prompt");
    assert.deepEqual(control.decide({ permissionId: first.permissionId, decision: "allow" }), { status: "recorded" });
    assert.deepEqual(await one, { outcome: "allow_once" });
    assert.equal(checks, 3, "an allow revalidates the original scope");
    assert.deepEqual(control.decide({ permissionId: first.permissionId, decision: "allow" }), { status: "recorded" });
    assert.deepEqual(control.decide({ permissionId: first.permissionId, decision: "deny" }), { status: "conflict" });
    assert.deepEqual(control.list(), [second], "the other call still awaits a decision");
    assert.deepEqual(control.decide({ permissionId: second.permissionId, decision: "deny" }), { status: "recorded" });
    assert.deepEqual(await two, { outcome: "reject_once" });
    assert.deepEqual(traces.map(({ reasonCode, callId }) => [reasonCode, callId]), [
      ["ACP_PERMISSION_HUMAN_ALLOWED", first.permissionId], ["ACP_PERMISSION_HUMAN_DENIED", second.permissionId],
    ]);
    assert.doesNotMatch(JSON.stringify(traces), /git status|npm test|native-session|tool-one/u);
  } finally { stop(); }
});

test("FR-TOOL-001: automatic approvals match one native turn and retain its workspace checks", async () => {
  const control = createNativeToolPermissions({ timeoutMs: 60_000 });
  const signal = new AbortController();
  const stop = control.begin("native-session", signal.signal);
  const traces = [];
  let workspaceChecks = 0;
  const decide = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async () => { workspaceChecks += 1; }, workspaceAccess: "readWrite",
    toolPermissions: control, permissionDiagnostics: createPermissionDiagnostics(note => traces.push(note)) });
  const original = decide(nativeRequest("git status", "original"));
  await new Promise(setImmediate);
  const [{ permissionId, turnId }] = control.list({ includeTurn: true });
  assert.equal(control.decide({ permissionId, turnId, decision: "allowTurn" }).autoApprovalStarted, true);
  assert.deepEqual(await original, { outcome: "allow_once" });

  const next = decide(nativeRequest("npm test", "next"));
  await new Promise(setImmediate);
  const [nextId] = control.list({ turnId });
  assert.deepEqual(control.decide({ permissionId: nextId, decision: "allow", automatic: true }), { status: "expired" });
  assert.deepEqual(control.decide({ permissionId: nextId, turnId, decision: "allow", automatic: true }), { status: "recorded" });
  assert.deepEqual(await next, { outcome: "allow_once" });
  assert.equal(workspaceChecks, 4);
  assert.deepEqual(traces.map(({ reasonCode }) => reasonCode), ["ACP_PERMISSION_HUMAN_ALLOWED", "ACP_PERMISSION_AUTO_ALLOWED"]);
  assert.doesNotMatch(JSON.stringify(traces), /git status|npm test/u);
  stop();

  const endNextTurn = control.begin("native-session", signal.signal);
  const later = decide(nativeRequest("git log", "later"));
  await new Promise(setImmediate);
  assert.equal(control.list({ turnId }), null);
  const [newPrompt] = control.list();
  assert.deepEqual(control.decide({ permissionId: newPrompt.permissionId, turnId, decision: "allow", automatic: true }), { status: "expired" });
  assert.deepEqual(control.decide({ permissionId, turnId, decision: "allowTurn" }), { status: "recorded" });
  endNextTurn();
  assert.deepEqual(await later, { outcome: "cancel" });
});

test("FR-TOOL-001: native command, file and network requests share the live one-time approval queue", async () => {
  const transitions = [];
  const control = createNativeToolPermissions({ timeoutMs: 60_000 });
  const stop = control.begin("native-session", new AbortController().signal,
    (id, waiting) => transitions.push([id, waiting]));
  const scopeChecks = [];
  const decide = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async (tool, input) => scopeChecks.push([tool, input]), workspaceAccess: "readWrite",
    toolPermissions: control });
  const ask = (kind, input) => decide({ ...nativeRequest("", "fixture", { name: undefined, kind, ...input }), inferredKind: kind });
  try {
    const shell = ask("execute", { title: "mcp.orchestra.git_inspect", rawInput: { command: "git commit -m update", cwd: "work" } });
    const edit = ask("edit", { title: "Edit files", locations: [{ path: "src/example.js" }], rawInput: undefined });
    const network = ask("execute", { title: "Allow network access?", rawInput: { url: "https://example.test" } });
    await new Promise(setImmediate);
    const prompts = control.list();
    const sorted = [...prompts].sort((left, right) => left.tool.localeCompare(right.tool));
    assert.deepEqual(sorted.map(({ permissionId, expiresAt, ...preview }) => preview), [
      { tool: "Command", command: "git commit -m update", directory: "work" },
      { tool: "Edit files", details: "src/example.js" },
      { tool: "Network access", details: "https://example.test" },
    ]);
    for (const prompt of prompts) {
      assert.deepEqual(control.decide({ permissionId: prompt.permissionId, decision: prompt.tool === "Network access" ? "deny" : "allow" }),
        { status: "recorded" });
    }
    assert.deepEqual(await Promise.all([shell, edit, network]),
      [{ outcome: "allow_once" }, { outcome: "allow_once" }, { outcome: "reject_once" }]);
    assert.equal(scopeChecks.filter(([tool, input]) => tool === "edit" && input.path === "src/example.js").length, 2);
    assert.deepEqual(transitions, [true, false].flatMap(waiting => prompts.map(prompt => [prompt.permissionId, waiting])));
    assert.deepEqual(control.list(), []);
  } finally { stop(); }
});

test("FR-RUNTIME-008: a follow-up shell approval expires before its owning turn and records where it waited", async () => {
  let now = 0;
  const traces = [];
  const scheduled = new Map();
  const diagnostics = createPermissionDiagnostics(note => traces.push(note));
  const control = createNativeToolPermissions({ timeoutMs: 600_000, diagnostics, now: () => now,
    schedule: (run, delay) => { scheduled.set(run, now + delay); return run; },
    clear: run => scheduled.delete(run) });
  const owner = new AbortController();
  const end = control.begin("native-session", owner.signal, undefined, 600_000);
  const decide = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async () => {}, workspaceAccess: "readWrite", toolPermissions: control, permissionDiagnostics: diagnostics });
  const request = nativeRequest("Write-Output 'private command'", "private-call", { rawInput: {
    command: "Write-Output 'private command'", cwd: "private-directory",
  } });
  try {
    now = 5_000;
    const pending = decide(request);
    await new Promise(setImmediate);
    assert.deepEqual(traces.map(note => note.reasonCode), ["ACP_PERMISSION_WAITING_FOR_APPROVAL"]);
    now = 7_000;
    const [{ permissionId, expiresAt }] = control.list();
    assert.equal(Date.parse(expiresAt), 590_000);
    assert.equal(control.list().length, 1);
    assert.deepEqual([...scheduled.values()], [590_000]);
    now = 590_000;
    scheduled.keys().next().value();
    assert.deepEqual(await pending, { outcome: "reject_once" });
    assert.equal(owner.signal.aborted, false, "the native provider can still receive the refusal");
    assert.deepEqual(control.decide({ permissionId, decision: "allow" }), { status: "expired" });
    assert.deepEqual(control.list(), []);
    assert.deepEqual(traces.map(({ callId, reasonCode, outcome, durationMs, deadlineMs, delivery }) =>
      [callId, reasonCode, outcome, durationMs, deadlineMs, delivery]), [
      [permissionId, "ACP_PERMISSION_WAITING_FOR_APPROVAL", "started", 0, 585_000, "notDispatched"],
      [permissionId, "ACP_PERMISSION_PROMPT_LISTED", "started", 2_000, 585_000, "notDispatched"],
      [permissionId, "ACP_PERMISSION_TURN_DEADLINE", "timedOut", 585_000, 585_000, "notDispatched"],
    ]);
    assert.doesNotMatch(JSON.stringify(traces), /private command|private-directory|private-call|native-session/u);
    assert.deepEqual(diagnostics.observe({ type: "tool_call", toolCallId: "private-call", status: "failed" }, "native-session"),
      { reasonCode: "ACP_PERMISSION_TURN_DEADLINE" });
    assert.equal((await control.request(nativeRequest("git status", "late"))).reasonCode, "ACP_PERMISSION_TURN_DEADLINE");
    assert.equal(scheduled.size, 0);
  } finally { end(); }
});

test("NFR-SEC-001: stopping, expiry, unavailable previews and out-of-scope commands cannot be approved", async () => {
  let now = 0;
  const scheduled = new Set();
  const control = createNativeToolPermissions({ timeoutMs: 60_000, now: () => now,
    schedule: run => { scheduled.add(run); return run; }, clear: run => scheduled.delete(run) });
  const owner = new AbortController();
  const stop = control.begin("native-session", owner.signal);
  const unbounded = nativeRequest("npm test", "never-always");
  unbounded.raw.options = [{ kind: "allow_always" }];
  assert.equal((await control.request(unbounded)).reasonCode, "ACP_PERMISSION_PREVIEW_UNAVAILABLE");
  assert.equal((await control.request(nativeRequest("x".repeat(8193), "long"))).reasonCode, "ACP_PERMISSION_PREVIEW_UNAVAILABLE");
  assert.equal((await control.request(nativeRequest("界".repeat(3000), "wide"))).reasonCode, "ACP_PERMISSION_PREVIEW_UNAVAILABLE");
  assert.equal((await control.request(nativeRequest("make\u202e fake", "control"))).reasonCode, "ACP_PERMISSION_PREVIEW_UNAVAILABLE");
  assert.equal((await control.request(nativeRequest("x", "broad", { name: "request_permissions" }))).reasonCode,
    "ACP_PERMISSION_PREVIEW_UNAVAILABLE");
  assert.equal((await control.request(nativeRequest("x", "elevated", { rawInput: { command: "x", additionalPermissions: {} } }))).reasonCode,
    "ACP_PERMISSION_PREVIEW_UNAVAILABLE");

  const planner = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async () => { throw Object.assign(new Error("outside"), { code: "ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE" }); },
    toolPermissions: control });
  assert.deepEqual(await planner(nativeRequest("cd ..", "scope")), { outcome: "reject_once" });
  assert.deepEqual(control.list(), []);

  const expiring = control.request(nativeRequest("npm test", "time"));
  const [{ permissionId }] = control.list();
  now = 60_000;
  assert.deepEqual(control.list(), []);
  assert.deepEqual(control.decide({ permissionId, decision: "allow" }), { status: "expired" });
  for (const run of scheduled) run();
  assert.equal((await expiring).reasonCode, "ACP_PERMISSION_EXPIRED");

  const cancelled = control.request(nativeRequest("npm run build", "cancel"));
  const [last] = control.list();
  owner.abort();
  assert.equal((await cancelled).reasonCode, "ACP_PERMISSION_REQUEST_CANCELLED");
  assert.deepEqual(control.decide({ permissionId: last.permissionId, decision: "allow" }), { status: "expired" });
  assert.deepEqual(control.list(), []);
  assert.equal(scheduled.size, 0);
  stop();
});

test("FR-TOOL-001: the configured command bridge stays available beside native approvals", async () => {
  const control = createNativeToolPermissions({ timeoutMs: 60_000 });
  const stop = control.begin("native-session", new AbortController().signal);
  const permission = servers => createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController({ mcpServers: servers }),
    checkWorkspace: async () => {}, workspaceAccess: "readWrite", toolPermissions: control });
  const bridgeCall = nativeRequest("npm test", "bridge", { name: "mcp__commands__exec_command",
    rawInput: { server: "commands", tool: "exec_command", arguments: { command: "npm test" } } });
  try {
    assert.deepEqual(await permission([{ name: "commands" }])(bridgeCall), { outcome: "allow_once" });
    assert.deepEqual(await permission([])(bridgeCall), { outcome: "reject_once" });
    assert.deepEqual(control.list(), []);
  } finally { stop(); }
});

test("FR-TOOL-001: Codex's ID-only MCP approval reaches the exact live Task command bridge once", async () => {
  const servers = [{ name: "commands" }];
  const bridge = createPublicCommentaryController({ role: "consultant", mcpServers: servers });
  const permission = createAcpPermissionHandler({ publicCommentary: bridge, workspaceAccess: "readWrite",
    checkWorkspace: async () => {}, toolPermissions: { request: async () => ({ decision: "deny" }) } });
  const event = (tool, overrides = {}) => ({ type: "tool_call", tag: "tool_call", kind: "execute",
    title: "mcp.commands." + tool, status: "in_progress", toolCallId: tool,
    rawInput: { server: "commands", tool, arguments: { command: "npm test" } }, ...overrides });
  const request = (toolCallId, fields, sessionId = "task") => ({ sessionId, inferredKind: "execute", raw: {
    toolCall: { toolCallId, kind: "execute", status: "pending", ...fields },
    _meta: { is_mcp_tool_approval: true }, options: [{ kind: "allow_once" }, { kind: "reject_once" }],
  } });
  const allow = { outcome: "allow_once" }, reject = { outcome: "reject_once" };
  for (const tool of ["exec_command", "poll_command", "command_log", "kill_command"]) {
    const pending = permission(request(tool));
    bridge.observe(event(tool), "task");
    assert.deepEqual(await pending, allow, "an out-of-order exact call is recognized");
  }
  assert.deepEqual(await permission(request("exec_command")), reject, "cannot replay a prior grant");
  const observe = overrides => bridge.observe(event("exec_command", overrides), "task");
  observe();
  assert.deepEqual(await permission(request("exec_command", {}, "other")), reject, "session must match");
  assert.deepEqual(await permission(request("exec_command", { name: "PowerShell", rawInput: { command: "npm test" } })), reject);
  assert.deepEqual(await permission(request("exec_command", { rawInput: { additionalPermissions: {} } })), reject);
  const native = request("exec_command");
  delete native.raw._meta;
  assert.deepEqual(await permission(native), reject, "only MCP approvals can correlate");
  assert.deepEqual(await permission(request("exec_command")), allow);
  for (const invalid of [{ tag: "tool_call_update" }, { status: "completed" }, { title: "mcp.other.exec_command" },
    { rawInput: { server: "foreign", tool: "exec_command" } }, { rawInput: { server: "commands", tool: "other" } }]) {
    observe(invalid);
    assert.deepEqual(await permission(request("exec_command")), reject);
  }
  observe();
  bridge.observe({ type: "tool_call", tag: "tool_call_update", toolCallId: "exec_command", status: "completed" }, "task");
  assert.deepEqual(await permission(request("exec_command")), reject, "a completed command cannot grant late approval");
  observe();
  servers.length = 0;
  assert.deepEqual(await permission(request("exec_command")), reject, "descriptor must still be configured");
});

test("NFR-SEC-001: Deny cannot select a persistent provider rejection", async () => {
  const control = createNativeToolPermissions({ timeoutMs: 60_000 });
  const stop = control.begin("native-session", new AbortController().signal);
  const permission = createAcpPermissionHandler({ publicCommentary: createPublicCommentaryController(),
    checkWorkspace: async () => {}, workspaceAccess: "readWrite", toolPermissions: control });
  const request = nativeRequest("npm test", "fixture");
  request.raw.options[1].kind = "reject_always";
  try {
    const decision = permission(request);
    await new Promise(setImmediate);
    const [prompt] = control.list();
    assert.deepEqual(control.decide({ permissionId: prompt.permissionId, decision: "deny" }), { status: "recorded" });
    assert.deepEqual(await decision, { outcome: "cancel" });
  } finally { stop(); }
});

test("FR-RUNTIME-008: the retained runtime exposes permission decisions only to its current controller", async t => {
  const work = await mkdtemp(join(tmpdir(), "orchestra-permission-control-"));
  const entry = join(work, "host.mjs");
  const ownerModule = new URL("../../integrations/acp/runtime-host/native-tool-permissions.js", import.meta.url).href;
  let runtime;
  t.after(async () => {
    await runtime?.stop();
    const actual = await realpath(work);
    const suffix = relative(await realpath(tmpdir()), actual);
    assert.ok(!isAbsolute(suffix) && /^orchestra-permission-control-[^\\/]+$/u.test(suffix));
    await rm(actual, { recursive: true, force: true });
  });
  const host = [
    'import { createInterface } from "node:readline";',
    'import { createNativeToolPermissions } from ' + JSON.stringify(ownerModule) + ';',
    'const control = createNativeToolPermissions({ timeoutMs: 60_000 });',
    'let turn;',
    'const send = frame => process.stdout.write(JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1", ...frame }) + "\\n");',
    'createInterface({ input: process.stdin }).on("line", line => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  let result = {};',
    '  if (method === "turn.start") {',
    '    turn = new AbortController();',
    '    control.begin("native-session", turn.signal);',
    '    void control.request({ sessionId: "native-session", raw: { toolCall: { kind: "execute", rawInput: { command: "npm test" } }, options: [{ kind: "allow_once" }] } });',
    '    result = { requestId: params.requestId, status: "accepted", queued: false, delivery: "prompt" };',
    '  } else if (method === "turn.cancel") { turn.abort(); }',
    '  else if (method === "permissions.list") result = control.list();',
    '  else if (method === "permissions.decide") result = control.decide(params);',
    '  send({ kind: "response", id, ok: true, result });',
    '});',
  ];
  await writeFile(entry, host.join("\n"), "utf8");
  const binding = { tenantId: "test", projectId: "p", taskId: "task:p", attemptId: "attempt", workReceiptId: "receipt" };
  const token = "native-permission-fixture-token";
  const environment = Object.fromEntries(["SYSTEMROOT", "COMSPEC", "PATH", "TEMP", "TMP"].flatMap(key =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  runtime = await startRuntimeService({ binding, instanceId: "permission-fixture", configurationDigest: "permission-fixture-v1",
    token, descriptorPath: join(work, "runtime.json"), executable: process.execPath, runtimeEntry: entry, cwd: work, environment });
  const post = (path, body, lease) => fetch(runtime.baseUrl + path, { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...(lease === undefined ? {} : { "x-orchestra-runtime-lease": lease }) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
  const attach = await post("/runtime/v1/attach", { binding, configurationDigest: "permission-fixture-v1", controllerId: "controller:permission" });
  assert.equal(attach.status, 200);
  const { lease } = await attach.json();
  const request = (method, params = {}, owner = lease) => post("/runtime/v1/request", { method, params }, owner);
  assert.equal((await request("turn.start", { sessionKey: "session", requestId: "turn" })).status, 200);
  const listed = await request("permissions.list");
  assert.equal(listed.status, 200);
  const { result: [prompt] } = await listed.json();
  assert.equal(prompt.command, "npm test");
  assert.equal(prompt.tool, "Command");
  const decision = { permissionId: prompt.permissionId, decision: "allow" };
  assert.notEqual((await request("permissions.decide", decision, "stale-lease")).status, 200);
  assert.deepEqual((await (await request("permissions.decide", decision)).json()).result, { status: "recorded" });
  assert.deepEqual((await (await request("permissions.list")).json()).result, []);
});
