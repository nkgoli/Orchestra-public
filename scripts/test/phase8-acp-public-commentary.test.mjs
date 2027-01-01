// Verifies public ACP commentary is streamed as bounded activity while private provider content remains excluded.
import assert from "node:assert/strict";
import test from "node:test";
import { dirname } from "node:path";

import {
  createAcpPermissionHandler,
  createManagedPublicCommentaryController,
  createPublicCommentaryController,
  normalizeOrchestraToolEvent,
} from "../../integrations/acp/runtime-host/public-commentary.js";
import { createWorkspaceBoundary } from "../../integrations/acp/runtime-host/workspace-boundary.js";
import { createPermissionDiagnostics } from "../../integrations/acp/runtime-host/permission-diagnostics.js";
import { McpCallTraceJournal } from "../../integrations/acp/runtime-host/mcp-call-trace.js";
import { patchClaudePermissionWording } from "../../service/scripts/patch-claude-permission-wording.mjs";
import { readFile } from "node:fs/promises";
import { registerManagerCommandTools } from "../../integrations/acp/managed-runtime/manager-commands.mjs";

/** Muse v0.12.1 forwards the MSP approval subject as rawInput and exposes
 * permanent and one-time choices together. See upstream src/main.rs:9650-9755. */
function museRequest(name = "diagram_write") {
  const toolName = "mcp__orchestra__" + name;
  return { sessionId: "active", inferredKind: "other", raw: { sessionId: "active",
    toolCall: { toolCallId: "call_123", status: "pending", kind: "other", title: toolName, rawInput: { kind: "tool", toolName } },
    options: [
      { optionId: "allow_session", kind: "allow_always", name: "Session" },
      { optionId: "allow_once", kind: "allow_once", name: "Once" },
      { optionId: "allow_local_mcp_tool", kind: "allow_always", name: "Always" },
      { optionId: "abort", kind: "reject_once", name: "Abort" },
    ] } };
}

/** Use the live controller and handler, with only the active turn and catalog supplied by the fixture. */
function museHandler({ environment = {}, servers = [{ name: "orchestra" }], taskHelper = false,
  workspaceAccess = "readOnly", activeTurn = session => session === "active" ? "turn" : undefined,
  hasTool = async name => ["diagram_write", "design_write", "plan_edit", "get_current_task_context"].includes(name) } = {}) {
  const publicCommentary = createManagedPublicCommentaryController({ ORCHESTRA_ACP_AGENT: "muse",
    ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture",
    ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", ...environment }, servers, { activeTurn, hasTool });
  return createAcpPermissionHandler({ publicCommentary, taskHelper, workspaceAccess, checkWorkspace() {} });
}

test("Muse headless Manager can dispatch the three registered Orchestra calls once without a prior tool start", async () => {
  const decide = museHandler();
  for (const name of ["diagram_write", "design_write", "plan_edit"]) {
    const request = museRequest(name);
    if (name === "design_write") delete request.raw.toolCall.title;
    assert.deepEqual(await decide(request), { outcome: "allow_once" });
  }
  const task = museHandler({ environment: { ORCHESTRA_AGENT_BRIDGE_ROLE: undefined }, workspaceAccess: "readWrite" });
  assert.deepEqual(await task(museRequest("get_current_task_context")), { outcome: "allow_once" });
  assert.deepEqual(await decide(museRequest("get_current_task_context")), { outcome: "cancel" });
});

test("Muse tool subjects cannot borrow an identity, broader permissions or a persistent choice", async () => {
  const decide = museHandler({ workspaceAccess: "readWrite" });
  const base = museRequest();
  const call = base.raw.toolCall;
  const input = call.rawInput;
  const once = base.raw.options[1];
  for (const variant of [
    { title: "mcp__orchestra__design_write" }, { kind: "execute" }, { status: "completed" }, { toolCallId: "?" },
    { rawInput: undefined }, { rawInput: {} }, { rawInput: { kind: "tool" } },
    ...[{ kind: "shell" }, { command: "echo test" }, { server: "foreign" }, { permissions: {} },
      { additionalPermissions: {} }, { toolName: "mcp__foreign__diagram_write" }].map(fields => ({ rawInput: { ...input, ...fields } })),
    { name: "Bash" }, { locations: [] }, { _meta: { claudeCode: { toolName: "PowerShell" } } },
  ]) {
    assert.deepEqual(await decide({ ...base, raw: { ...base.raw, toolCall: { ...call, ...variant } } }), { outcome: "cancel" });
  }
  for (const options of [[], [base.raw.options[0]], [once, once], [{ ...once, optionId: "allow_session" }],
    [once, { ...once, kind: "allow_always" }], [once, null]]) {
    assert.deepEqual(await decide({ ...base, raw: { ...base.raw, options } }), { outcome: "cancel" });
  }
  assert.deepEqual(await museHandler({ hasTool: async () => true })(museRequest("unregistered")), { outcome: "cancel" });
});

test("Muse grants stay scoped to the active ACP session, exact role, live bridge and advertising host", async () => {
  const request = museRequest();
  for (const config of [{ environment: { ORCHESTRA_AGENT_BRIDGE_TOKEN: "" } }, { servers: [] },
    { environment: { ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" } }, { environment: { ORCHESTRA_MANAGER_SESSION_KIND: "human" } },
    { taskHelper: true }, { activeTurn: () => undefined }, { hasTool: async () => false }]) {
    assert.deepEqual(await museHandler(config)(request), { outcome: "cancel" });
  }
  const decide = museHandler();
  assert.deepEqual(await decide({ ...request, raw: { ...request.raw, sessionId: "foreign" } }), { outcome: "cancel" });
  assert.deepEqual(await decide(request, { signal: AbortSignal.abort() }), { outcome: "cancel" });
  let turn = "original";
  const expired = museHandler({ activeTurn: () => turn, hasTool: async () => { turn = "replaced"; return true; } });
  assert.deepEqual(await expired(request), { outcome: "cancel" });
  const foreign = museHandler({ environment: { ORCHESTRA_ACP_AGENT: "codex" } });
  delete request.raw.toolCall.title;
  assert.deepEqual(await foreign(request), { outcome: "reject_once" });
});

test("FR-TOOL-001/NFR-SUP-001: record exact ACP permission causes and unknown adapter-only refusals", async () => {
  const cwd = process.cwd();
  const journal = new McpCallTraceJournal();
  const permissionDiagnostics = createPermissionDiagnostics(note => journal.append(note));
  const publicCommentary = createPublicCommentaryController({ role: "consultant" });
  const decide = createAcpPermissionHandler({ publicCommentary, permissionDiagnostics, workspaceAccess: "readOnly",
    checkWorkspace: createWorkspaceBoundary(cwd, [], [], "readOnly") });
  const call = (toolCallId, kind, rawInput, title) => ({
    sessionId: "private-session-id", inferredKind: kind, raw: { toolCall: { toolCallId, rawInput, title },
      options: [{ kind: "allow_once" }, { kind: "reject_once" }] },
  });
  assert.deepEqual(await decide(call("git-1", "execute", {}, "mcp.orchestra.git_inspect")), { outcome: "allow_once" });
  assert.deepEqual(await decide(call("native-1", "execute", { command: "private command" })), { outcome: "reject_once" });
  assert.deepEqual(await decide(call("native-2", "read", { path: dirname(cwd) })), { outcome: "reject_once" });
  assert.deepEqual(await decide(call("native-3", "read", { path: cwd }), { signal: AbortSignal.abort() }), { outcome: "cancel" });
  const opaque = toolCallId => ({ type: "tool_call", toolCallId, status: "failed",
    rawOutput: { message: "User refused permission to run tool" } });
  assert.deepEqual(permissionDiagnostics.observe(opaque("native-1"), "private-session-id"),
    { reasonCode: "ACP_RUNTIME_WORKSPACE_READ_ONLY" });
  assert.deepEqual(permissionDiagnostics.observe(opaque("native-2"), "other-session"),
    { reasonCode: "ACP_PERMISSION_SOURCE_UNKNOWN" });
  const notes = journal.snapshot().entries.map(entry => entry.note);
  assert.deepEqual(notes.map(note => note.reasonCode), ["ACP_RUNTIME_WORKSPACE_READ_ONLY", "ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE",
    "ACP_PERMISSION_REQUEST_CANCELLED", "ACP_PERMISSION_SOURCE_UNKNOWN"]);
  assert.equal(new Set(notes.map(note => note.callId)).size, 4);
  assert.ok(notes.every(note => note.boundary === "nativePermission" && note.stage === "stopped"));
  assert.doesNotMatch(JSON.stringify(notes), /private-session-id|private command|native-1|User refused/u);
});

test("NFR-SUP-001: the admitted Claude adapter no longer claims the user denied a client permission", async () => {
  const file = new URL("../../integrations/acp/managed-runtime/node_modules/@agentclientprotocol/claude-agent-acp/dist/permissions/effects.js", import.meta.url);
  let source;
  try { source = await readFile(file, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    // Managed runtime dependencies are installed separately from ACP source smoke tests.
    assert.throws(() => patchClaudePermissionWording("unexpected source", "0.81.2"), /SOURCE_MISMATCH/u);
    return;
  }
  const adjusted = patchClaudePermissionWording(source, "0.81.2");
  assert.doesNotMatch(adjusted, /User refused permission to run tool/u);
  assert.match(adjusted, /Tool permission was refused by the runtime client/u);
  assert.equal(patchClaudePermissionWording(adjusted, "0.81.2"), adjusted);
});

test("P10MANAGERMCPPERMISSION-01/P10MANAGERREPAIRPERM-01/FR-TOOL-001/NFR-SEC-001: read-only Manager MCP approvals reach exact tools while native writes stay refused", async () => {
  const cwd = process.cwd();
  const publicCommentary = createPublicCommentaryController({ role: "manager",
    mcpServers: [{ name: "mcp_bundled_playwright" }] });
  const decide = createAcpPermissionHandler({ publicCommentary,
    checkWorkspace: createWorkspaceBoundary(cwd, [], [], "readOnly") });
  const managerTools = [];
  registerManagerCommandTools({ registerTool(name) { managerTools.push(name); } });
  assert.ok(managerTools.includes("repair_work"), "the actual registered repair tool is part of permission parity");
  assert.equal(new Set(managerTools).size, managerTools.length);
  for (const [server, name] of [...managerTools.map(name => ["orchestra", name]),
    ["mcp_bundled_playwright", "browser_snapshot"]]) {
    const call = { type: "tool_call", toolCallId: `status-${name}`,
      title: `mcp.${server}.${name}`, rawInput: { server, tool: name, arguments: {} } };
    publicCommentary.observe(call, "manager-session");
    // Exact pinned Codex shape: only identity+kind arrive with the approval.
    const request = { sessionId: "manager-session", inferredKind: "execute",
      raw: { toolCall: { toolCallId: call.toolCallId, kind: "execute" },
        _meta: { is_mcp_tool_approval: true } } };
    assert.deepEqual(await decide(request, {}), { outcome: "allow_once" }, `${name}: an exact registered MCP call must reach command validation`);
    assert.deepEqual(await decide(request, {}), { outcome: "reject_once" }, "correlated permission is consumed once");
    assert.deepEqual(await decide({ inferredKind: "execute", raw: { toolCall: call } }, {}),
      { outcome: "allow_once" }, "direct exact MCP identity also stays admitted");
    const partialCall = { ...call, toolCallId: `partial-${name}` };
    publicCommentary.observe(partialCall, "manager-session");
    const partial = { sessionId: "manager-session", inferredKind: "execute", raw: {
      toolCall: { toolCallId: partialCall.toolCallId, kind: "execute", title: call.title }, _meta: { is_mcp_tool_approval: true } } };
    for (const title of [server === "orchestra" && name === "get_work" ? "mcp.orchestra.list_work" : "mcp.orchestra.get_work",
      server === "orchestra" ? "mcp.mcp_bundled_playwright.browser_snapshot" : "mcp.orchestra.repair_work"]) {
      assert.deepEqual(await decide({ ...partial, raw: { ...partial.raw, toolCall: { ...partial.raw.toolCall, title } } }, {}),
        { outcome: "reject_once" }, "a partial frame for another admitted tool or server cannot borrow this call ID");
    }
    assert.deepEqual(await decide(partial, {}), { outcome: "allow_once" }, "matching title without rawInput retains exact same-session correlation");
    assert.deepEqual(await decide(partial, {}), { outcome: "reject_once" }, "matching partial approval is consumed only once");
  }
  for (const name of managerTools) {
    for (const title of [`mcp.orchestra.${name}`, `mcp__orchestra__${name}`, `orchestra_${name}`]) {
      assert.deepEqual(await decide({ inferredKind: "execute", raw: { toolCall: { title, rawInput: {} } } }, {}),
        { outcome: "allow_once" }, `${name}: supported exact names reach the server's own validation`);
    }
    assert.deepEqual(await decide({ inferredKind: "execute", raw: { toolCall: { title: "Call MCP tool",
      rawInput: { server: "orchestra", tool: name, arguments: {} } } } }, {}), { outcome: "allow_once" });
    assert.deepEqual(await decide({ inferredKind: "execute", raw: { toolCall: { title: `mcp.foreign.${name}`,
      rawInput: { server: "foreign", tool: name, arguments: {} } } } }, {}), { outcome: "reject_once" },
    `${name}: a foreign server cannot borrow an Orchestra command's name`);
    for (const [index, identity] of [
      { title: `mcp.orchestra.${name}`, rawInput: { server: "foreign", tool: name } },
      { title: `mcp__orchestra__${name}`, rawInput: { server: "orchestra", tool: "unlisted" } },
      { title: `mcp.foreign.${name}`, rawInput: { server: "orchestra", tool: name } },
      { title: `orchestra_${name}`, rawInput: { server: "", tool: name } },
      { title: `mcp.orchestra.${name}`, rawInput: { server: "orchestra", tool: null } },
    ].entries()) {
      const event = { type: "tool_call", toolCallId: `conflict-${name}-${index}`, ...identity };
      assert.equal(normalizeOrchestraToolEvent(event), undefined, `${name}: inconsistent observations cannot populate correlation`);
      assert.deepEqual(await decide({ inferredKind: "execute", raw: { toolCall: event } }, {}), { outcome: "reject_once" });
      publicCommentary.observe({ type: "tool_call", toolCallId: event.toolCallId, title: `mcp.orchestra.${name}`, rawInput: {} }, "manager-session");
      assert.deepEqual(await decide({ sessionId: "manager-session", inferredKind: "execute",
        raw: { toolCall: event, _meta: { is_mcp_tool_approval: true } } }, {}), { outcome: "reject_once" },
      "an explicit contradiction cannot borrow a previously admitted same-session call");
      assert.deepEqual(await decide({ sessionId: "manager-session", inferredKind: "execute", raw: {
        toolCall: { toolCallId: event.toolCallId, kind: "execute" }, _meta: { is_mcp_tool_approval: true } } }, {}),
      { outcome: "allow_once" }, "a refused contradiction did not consume the genuine stripped approval");
    }
    publicCommentary.observe({ type: "tool_call", toolCallId: `foreign-session-${name}`, title: `mcp.orchestra.${name}`, rawInput: {} }, "session-a");
    assert.deepEqual(await decide({ sessionId: "session-b", inferredKind: "execute", raw: {
      toolCall: { toolCallId: `foreign-session-${name}`, kind: "execute" }, _meta: { is_mcp_tool_approval: true } } }, {}),
    { outcome: "reject_once" }, `${name}: no correlation across sessions`);
  }
  for (const [kind, title, rawInput] of [["execute", "shell", { command: "echo blocked" }],
    ["edit", "write", { path: cwd }], ["delete", "delete", { path: cwd }],
    ["move", "move", { path: cwd }], ["execute", "mcp.other.list_work", {}],
    ["execute", "mcp.orchestra_other.list_work", {}], ["execute", "mcp.orchestra.unlisted", {}]]) {
    assert.deepEqual(await decide({ inferredKind: kind, raw: { toolCall: { title, rawInput } } }, {}),
      { outcome: "reject_once" });
  }
  const outside = dirname(cwd);
  assert.deepEqual(await decide({ inferredKind: "read", raw: { toolCall: { rawInput: { path: outside } } } }, {}),
    { outcome: "reject_once" }, "native reads outside the bound root remain refused");
  assert.equal(await decide({ inferredKind: "read", raw: { toolCall: { rawInput: { path: cwd } } } }, {}), undefined,
    "admitted native reads retain the configured mode decision");
  publicCommentary.observe({ type: "tool_call", toolCallId: "wrong-session", title: "mcp.orchestra.list_work", rawInput: {} }, "session-a");
  assert.deepEqual(await decide({ sessionId: "session-b", inferredKind: "execute",
    raw: { toolCall: { toolCallId: "wrong-session", kind: "execute" }, _meta: { is_mcp_tool_approval: true } } }, {}),
    { outcome: "reject_once" }, "approval cannot borrow another session's observed identity");
  const controller = createPublicCommentaryController({ role: "reader", mcpServers: [{ name: "mcp_bundled_playwright" }] });
  const reader = createAcpPermissionHandler({ publicCommentary: controller,
    checkWorkspace: createWorkspaceBoundary(cwd, [], [], "readOnly") });
  assert.deepEqual(await reader({ inferredKind: "execute", raw: { toolCall: {
    title: "mcp.mcp_bundled_playwright.browser_snapshot", rawInput: {} } } }, {}), { outcome: "reject_once" });
});

test("FR-TOOL-001: only assigned subagents can read their Task through the private MCP bridge", async () => {
  const sessionId = "artist";
  for (const role of ["consultant", "manager", "reader", undefined]) {
    const publicCommentary = createPublicCommentaryController({ role });
    const decide = createAcpPermissionHandler({ publicCommentary, workspaceAccess: "readWrite", checkWorkspace() {},
      toolPermissions: { request: async () => ({ decision: "deny", reasonCode: "ACP_PERMISSION_PREVIEW_UNAVAILABLE" }) } });
    for (const tool of ["get_current_task_context", "get_related_work"]) {
      const name = "mcp__orchestra__" + tool;
      const call = { type: "tool_call", toolCallId: tool, title: name, name, rawInput: {} };
      const request = rawInput => ({ sessionId, inferredKind: "execute",
        raw: { toolCall: { ...call, rawInput }, options: [{ kind: "allow_once" }, { kind: "reject_once" }] } });
      const expected = { outcome: role === "consultant" ? "allow_once" : "reject_once" };
      assert.deepEqual(await decide(request({})), expected);
      assert.deepEqual(await decide(request({ server: "orchestra", tool, arguments: {} })), expected);
      for (const input of [{ server: "other" }, { tool: "unlisted" }, { additionalPermissions: {} }]) {
        assert.deepEqual(await decide(request(input)), { outcome: "reject_once" });
      }
      assert.equal(publicCommentary.observe(call, sessionId), undefined);
      const stripped = { sessionId, raw: { _meta: { is_mcp_tool_approval: true }, toolCall: { toolCallId: tool } } };
      assert.deepEqual(await publicCommentary.decidePermission(stripped), role === "consultant" ? expected : undefined);
    }
  }
});

const PRIVATE_OPERATION_TOOL_NAMES = [
  "memory_search", "memory_fetch", "memory_write", "report_read", "refresh_git_upstream",
  "request_changes", // ADR-291: review corrections are exact server-authorized commands.
  "plan_read", "get_playbook", "plan_edit", "plan_propose", "submit_stage", // ADR-311: the Agent's shared-plan tools.
  "diagram_list", "diagram_read", "diagram_write", "diagram_remove", // ADR-315: the Agent's diagram tools.
  "artifact_list", "artifact_read", // ADR-316: every agent's artifact reads.
  "ask_human", // ADR-323: the Agent's questions to the human.
];

for (const [server, prefix] of [["mcp_bundled_3d_creation", "scene"], ["mcp_bundled_video_creation", "video"], ["mcp_bundled_art_creation", "art"], ["mcp_bundled_audio_creation", "audio"], ["mcp_bundled_studio_creation", "studio"]]) {
  test("FR-TOOL-001/UI-160: only the configured Task renderer can preview or export via " + server, async () => {
    const preview = prefix === "studio" ? "lesson_create" : prefix + "_preview";
    const exportTool = prefix === "studio" ? "cad_create" : prefix + "_export";
    const mcpServers = [{ name: server }];
    const publicCommentary = createPublicCommentaryController({ role: "consultant", mcpServers });
    const decide = createAcpPermissionHandler({ publicCommentary, workspaceAccess: "readWrite", checkWorkspace() {},
      toolPermissions: { request: async () => ({ decision: "deny", reasonCode: "ACP_PERMISSION_PREVIEW_UNAVAILABLE" }) } });
    const sessionId = prefix + "-owner";
    for (const tool of prefix === "studio" ? [preview, exportTool, "dashboard_create", "presentation_create", "document_create", "workflow_create"] : [preview, exportTool]) {
      const identity = { title: "Call MCP tool", rawInput: { server, tool, arguments: {} } };
      const call = { type: "tool_call", toolCallId: tool, ...identity };
      const request = { sessionId, inferredKind: "execute", raw: { toolCall: call } };
      assert.deepEqual(await decide(request), { outcome: "allow_once" }, tool);
      for (const title of ["mcp." + server + "." + tool, "mcp__" + server + "__" + tool, server + "_" + tool, server + "." + tool]) {
        assert.deepEqual(await decide({ ...request, raw: { toolCall: { title, rawInput: {} } } }), { outcome: "allow_once" });
      }
      assert.equal(publicCommentary.observe(call, sessionId), undefined);
      const stripped = { sessionId, raw: { _meta: { is_mcp_tool_approval: true }, toolCall: { toolCallId: tool } } };
      assert.equal(await publicCommentary.decidePermission({ ...stripped, sessionId: "other" }), undefined);
      assert.deepEqual(await decide(stripped), { outcome: "allow_once" });
      assert.equal(await publicCommentary.decidePermission(stripped), undefined);
      const extra = { ...call, rawInput: { ...call.rawInput, additionalPermissions: { network: {} } } };
      assert.deepEqual(await decide({ ...request, raw: { toolCall: extra } }), { outcome: "reject_once" });
    }
    const title = "mcp__" + server + "__" + preview;
    const request = { raw: { toolCall: { title, rawInput: {} } } };
    for (const opts of [{ role: "manager", sessionKind: "human", mcpServers }, { role: "manager", mcpServers },
      { role: "reader", mcpServers }, { role: "consultant" }, { role: "consultant", mcpServers: [{ name: server + "_other" }] }]) {
      assert.notEqual((await createPublicCommentaryController(opts).decidePermission(request))?.outcome, "allow_once");
    }
    for (const toolCall of [
      { title: "mcp__" + server + "__scene_request_asset", rawInput: {} },
      { title: "mcp__" + server + "__" + prefix + "_cancel", rawInput: {} },
      { title: "mcp__" + server + "__" + exportTool + "_other", rawInput: {} },
      { title, rawInput: { server: "another", tool: preview } },
      { title, rawInput: { server, tool: "scene_request_asset" } },
      { title: "mcp__other__" + preview, rawInput: { server, tool: preview } },
      { title: "mcp__" + server + "__exec_command", rawInput: {} },
      { title: "mcp__" + server + (prefix === "scene" ? "__video_export" : "__scene_export"), rawInput: {} },
    ]) assert.equal(await publicCommentary.decidePermission({ raw: { toolCall } }), undefined);
    publicCommentary.observe({ type: "tool_call", toolCallId: "withdrawn", ...request.raw.toolCall }, sessionId);
    mcpServers.length = 0;
    assert.equal(await publicCommentary.decidePermission({ sessionId, raw: { _meta: { is_mcp_tool_approval: true },
      toolCall: { toolCallId: "withdrawn" } } }), undefined);
  });
}

test("P10PLAYWRIGHTPERM-01/FR-TOOL-001: Manager can use only its configured bundled Playwright through headless approval", async () => {
  const mcpServers = [{ name: "mcp_bundled_playwright" }];
  const controller = createPublicCommentaryController({ role: "manager", mcpServers });
  for (const tool of ["browser_navigate", "browser_snapshot", "browser_click", "browser_evaluate", "browser_take_screenshot"]) {
    for (const identity of [
      { title: `mcp.mcp_bundled_playwright.${tool}`, rawInput: {} },
      { title: `mcp__mcp_bundled_playwright__${tool}`, rawInput: {} },
      { title: `mcp_bundled_playwright_${tool}`, rawInput: {} },
      { title: "Call MCP tool", rawInput: { server: "mcp_bundled_playwright", tool, arguments: {} } },
    ]) {
      const event = { type: "tool_call", toolCallId: `call-${tool}`, ...identity };
      assert.equal(controller.observe(event, "manager-session"), undefined, "browser content never becomes published progress");
      assert.equal(normalizeOrchestraToolEvent(event), undefined);
      assert.deepEqual(await controller.decidePermission({ raw: { toolCall: identity } }), { outcome: "allow_once" });
    }
  }
  const navigate = { title: "mcp__mcp_bundled_playwright__browser_navigate", rawInput: {} };
  for (const options of [{}, { role: "manager" }, { role: "reader", mcpServers },
    { role: "consultant" }, { mcpServers },
    { role: "manager", mcpServers: [{ name: "mcp_bundled_playwright_other" }] }]) {
    assert.equal(await createPublicCommentaryController(options).decidePermission({ raw: { toolCall: navigate } }), undefined);
  }
  for (const toolCall of [
    { title: "mcp__other__browser_navigate", rawInput: {} },
    { title: "mcp__mcp_bundled_playwright_other__browser_navigate", rawInput: {} },
    { title: "mcp__mcp_bundled_windows_mcp__Click", rawInput: {} },
    { title: "shell", rawInput: { command: "browser_navigate" } },
    { title: "mcp__mcp_bundled_playwright__shell", rawInput: {} },
    { ...navigate, rawInput: { server: "other", tool: "browser_navigate" } },
    { ...navigate, rawInput: { server: "mcp_bundled_playwright", tool: "shell" } },
    { title: "mcp__other__browser_navigate", rawInput: { server: "mcp_bundled_playwright", tool: "browser_navigate" } },
  ]) assert.equal(await controller.decidePermission({ raw: { toolCall } }), undefined);
  assert.equal(await controller.decidePermission({ raw: { toolCall: navigate } }, { signal: AbortSignal.abort() }), undefined);
});

test("P10PLAYWRIGHTPERM-02/FR-TOOL-001: a subagent's bundled Playwright reaches the browser without a native approval card", async () => {
  const mcpServers = [{ name: "mcp_bundled_playwright" }];
  const commentary = createPublicCommentaryController({ role: "consultant", mcpServers });
  const decide = createAcpPermissionHandler({ publicCommentary: commentary, workspaceAccess: "readWrite",
    checkWorkspace: async () => assert.fail("browser admission is not a native workspace operation"),
    toolPermissions: { async request() { assert.fail("an admitted browser call should not open a native permission card"); } } });
  for (const tool of ["browser_navigate", "browser_run_code_unsafe"]) {
    const call = { type: "tool_call", toolCallId: tool, title: `mcp_bundled_playwright_${tool}`,
      rawInput: { server: "mcp_bundled_playwright", tool, arguments: {} } };
    const request = { sessionId: "task-session", inferredKind: "execute", raw: { toolCall: call } };
    assert.deepEqual(await decide(request), { outcome: "allow_once" });
    const additional = { ...call, rawInput: { ...call.rawInput, additionalPermissions: { filesystem: {} } } };
    assert.deepEqual(await decide({ ...request, raw: { toolCall: additional } }), { outcome: "reject_once" });
    assert.equal(commentary.observe(call, request.sessionId), undefined);
    const stripped = { ...request, raw: { toolCall: { toolCallId: tool, kind: "execute" },
      _meta: { is_mcp_tool_approval: true } } };
    assert.equal(await commentary.decidePermission({ ...stripped, sessionId: "other-task" }), undefined);
    assert.deepEqual(await decide(stripped), { outcome: "allow_once" });
    assert.equal(await commentary.decidePermission(stripped), undefined);
  }
  mcpServers.length = 0;
  assert.equal(await commentary.decidePermission({ raw: { toolCall: {
    title: "mcp_bundled_playwright_browser_navigate", rawInput: {} } } }), undefined);
});

test("P10PLAYWRIGHTPERM-01/NFR-SEC-001: stripped Codex browser approval consumes one same-session announcement", async () => {
  const mcpServers = [];
  const controller = createPublicCommentaryController({ role: "manager", mcpServers });
  const event = { type: "tool_call", toolCallId: "browser-1", title: "mcp__mcp_bundled_playwright__browser_navigate",
    rawInput: { url: "http://127.0.0.1:3000" } };
  const raw = { toolCall: { toolCallId: "browser-1", kind: "execute" }, _meta: { is_mcp_tool_approval: true } };
  const request = { sessionId: "manager-session", raw };
  assert.equal(controller.observe(event, "manager-session"), undefined);
  assert.equal(await controller.decidePermission(request), undefined, "an absent configured server grants nothing");
  mcpServers.push({ name: "mcp_bundled_playwright" });
  // Reproduce Codex's approval arriving before its matching tool observation.
  const pending = controller.decidePermission(request);
  controller.observe(event, "manager-session");
  assert.deepEqual(await pending, { outcome: "allow_once" });
  assert.equal(await controller.decidePermission(request), undefined, "the announcement is consumed only once");
  controller.observe(event, "manager-session");
  for (const denied of [
    { raw }, { sessionId: "other-session", raw },
    { ...request, raw: { toolCall: raw.toolCall } },
    { ...request, raw: { ...raw, _meta: { is_mcp_tool_approval: false } } },
    { ...request, raw: { ...raw, toolCall: { toolCallId: "unknown" } } },
  ]) assert.equal(await controller.decidePermission(denied), undefined);
  assert.equal(await controller.decidePermission(request, { signal: AbortSignal.abort() }), undefined);
  assert.deepEqual(await controller.decidePermission(request), { outcome: "allow_once" });
  controller.observe(event, "manager-session");
  mcpServers.length = 0;
  assert.equal(await controller.decidePermission(request), undefined, "remembered approval does not survive catalog removal");
});

test("P10DEVTOOLSMCP-01/FR-TOOL-001/NFR-SEC-001: the bundled Chrome DevTools' exact tools pass headless approval for the Agent's project session and subagents", async () => {
  const mcpServers = [{ name: "mcp_bundled_chrome_devtools" }];
  for (const role of ["manager", "consultant"]) {
    const controller = createPublicCommentaryController({ role, mcpServers });
    for (const tool of ["lighthouse_audit", "performance_start_trace", "performance_analyze_insight", "new_page", "take_snapshot", "evaluate_script"]) {
      for (const identity of [
        { title: `mcp.mcp_bundled_chrome_devtools.${tool}`, rawInput: {} },
        { title: `mcp__mcp_bundled_chrome_devtools__${tool}`, rawInput: {} },
        { title: `mcp_bundled_chrome_devtools_${tool}`, rawInput: {} },
        { title: "Call MCP tool", rawInput: { server: "mcp_bundled_chrome_devtools", tool, arguments: {} } },
      ]) {
        const event = { type: "tool_call", toolCallId: `call-${tool}`, ...identity };
        assert.equal(controller.observe(event, "task-session"), undefined, "audit content never becomes published progress");
        assert.deepEqual(await controller.decidePermission({ raw: { toolCall: identity } }), { outcome: "allow_once" }, `${role} ${identity.title}`);
      }
    }
  }
  const audit = { title: "mcp__mcp_bundled_chrome_devtools__lighthouse_audit", rawInput: {} };
  // Readers, the human session, sessions without the server and lookalike servers get no decision.
  for (const options of [{ role: "reader", mcpServers }, { role: "manager", sessionKind: "human", mcpServers }, { role: "consultant" },
    { role: "manager", mcpServers: [{ name: "mcp_bundled_chrome_devtools_other" }] }, { role: "manager", mcpServers: [{ name: "mcp_bundled_playwright" }] }]) {
    const decision = await createPublicCommentaryController(options).decidePermission({ raw: { toolCall: audit } });
    assert.notDeepEqual(decision, { outcome: "allow_once" }, JSON.stringify(options));
  }
  const controller = createPublicCommentaryController({ role: "consultant", mcpServers });
  // Only the tools this version offers: a name it does not have, a lookalike server or a conflicting identity grants nothing.
  for (const toolCall of [
    { title: "mcp__mcp_bundled_chrome_devtools__install_extension", rawInput: {} },
    // Its input automation and heap snapshots are off: Playwright drives pages.
    { title: "mcp__mcp_bundled_chrome_devtools__click", rawInput: {} },
    { title: "Call MCP tool", rawInput: { server: "mcp_bundled_chrome_devtools", tool: "upload_file" } },
    { title: "mcp_bundled_chrome_devtools_take_heapsnapshot", rawInput: {} },
    { title: "mcp__mcp_bundled_chrome_devtools__shell", rawInput: {} },
    { title: "mcp_bundled_chrome_devtools_other_lighthouse_audit", rawInput: {} },
    { title: "mcp__mcp_bundled_chrome_devtools_other__lighthouse_audit", rawInput: {} },
    { ...audit, rawInput: { server: "mcp_bundled_chrome_devtools", tool: "take_snapshot" } },
    { ...audit, rawInput: { server: "mcp_bundled_playwright", tool: "lighthouse_audit" } },
    { title: "Call MCP tool", rawInput: { server: "mcp_bundled_chrome_devtools", tool: "browser_navigate" } },
    { title: "Call MCP tool", rawInput: { server: "mcp_bundled_playwright", tool: "lighthouse_audit" } },
  ]) assert.equal(await controller.decidePermission({ raw: { toolCall } }), undefined, JSON.stringify(toolCall));
  // A stripped approval borrows a same-session observation, and not once the server leaves the catalog.
  const event = { type: "tool_call", toolCallId: "audit-1", title: "mcp__mcp_bundled_chrome_devtools__lighthouse_audit", rawInput: { mode: "navigation" } };
  const request = { sessionId: "task-session", raw: { toolCall: { toolCallId: "audit-1", kind: "execute" }, _meta: { is_mcp_tool_approval: true } } };
  controller.observe(event, "task-session");
  assert.deepEqual(await controller.decidePermission(request), { outcome: "allow_once" });
  controller.observe(event, "task-session");
  mcpServers.length = 0;
  assert.equal(await controller.decidePermission(request), undefined);
});

test("P10REVIEWPERM-01/FR-TOOL-001/P10MGRRECOVER-03/P10GITMEM-01/FR-GIT-001/FR-MEM-001/ADR-092/096/115/124/165: headless ACP admits only exact Orchestra tools", async () => {
  const controller = createPublicCommentaryController();
  assert.deepEqual(
    await controller.decidePermission({
      raw: {
        toolCall: {
          title: "Call MCP tool",
          rawInput: {
            server: "orchestra",
            tool: "publish_progress",
            arguments: { body: "A bounded public update." },
          },
        },
      },
    }),
    { outcome: "allow_once" },
  );
  for (const tool of [
    "checkpoint_working_set",
    "corpus_search",
    "corpus_fetch",
    "corpus_verify_repository_reference",
    "deliberation_contribute",
    "deliberation_read",
    "notify_completion",
    "notify_blocked",
    "notify_question",
  ]) {
    assert.deepEqual(
      await controller.decidePermission({
        raw: {
          toolCall: {
            title: `mcp.orchestra.${tool}`,
            rawInput: {
              server: "orchestra",
              tool,
              arguments: { summary: "A bounded terminal notification." },
            },
          },
        },
      }),
      { outcome: "allow_once" },
    );
  }
  assert.deepEqual(
    await controller.decidePermission({
      raw: {
        toolCall: {
          title: "mcp__orchestra__publish_progress",
          rawInput: { body: "A bounded public update." },
        },
      },
    }),
    { outcome: "allow_once" },
  );
  for (const tool of PRIVATE_OPERATION_TOOL_NAMES) {
    for (const toolCall of [
      { title: `mcp.orchestra.${tool}`, rawInput: { arguments: {} } },
      { title: `mcp__orchestra__${tool}`, rawInput: {} },
      { title: `orchestra_${tool}`, rawInput: {} },
      { title: "Call MCP tool", rawInput: { server: "orchestra", tool } },
    ]) {
      assert.deepEqual(
        await controller.decidePermission({ raw: { toolCall } }),
        { outcome: "allow_once" },
        `${tool}: ${toolCall.title}`,
      );
    }
  }
  for (const toolCall of [
    {
      title: "mcp.other.publish_progress",
      rawInput: { server: "other", tool: "publish_progress" },
    },
    {
      title: "Run command",
      rawInput: { command: "publish_progress" },
    },
    {
      title: "mcp.orchestra.other_tool",
      rawInput: { server: "orchestra", tool: "other_tool" },
    },
    ...PRIVATE_OPERATION_TOOL_NAMES.flatMap((tool) => [
      { title: `mcp.other.${tool}`, rawInput: { server: "other", tool } },
      { title: `mcp__other__${tool}`, rawInput: {} },
      { title: `mcp.orchestra.${tool}_private`, rawInput: { server: "orchestra", tool: `${tool}_private` } },
      { title: `mcp__orchestra__${tool}_private`, rawInput: {} },
      { title: "Run command", rawInput: { command: tool } },
    ]),
    ...["memory_delete", "memory_*", "refresh_git_*", "collaboration_inbox", "collaboration_ask",
      "shell", "workspace_write", "network_fetch"].map((tool) => ({
      title: `mcp.orchestra.${tool}`, rawInput: { server: "orchestra", tool },
    })),
  ]) {
    assert.equal(
      await controller.decidePermission({ raw: { toolCall } }),
      undefined,
    );
  }
});

test("P10REVIEWPERM-01/FR-TOOL-001/P10MGRRECOVER-03/P10GITMEM-01/FR-GIT-001/FR-MEM-001/ADR-096/124/165: terminal and private-operation tools are approved but never projected as progress", async () => {
  const controller = createPublicCommentaryController();
  const decision = controller.decidePermission({
    sessionId: "session-terminal-1",
    raw: {
      toolCall: {
        toolCallId: "terminal-correlated-1",
        kind: "execute",
        status: "pending",
      },
      _meta: { is_mcp_tool_approval: true },
    },
  });
  assert.equal(
    controller.observe(
      {
        type: "tool_call",
        toolCallId: "terminal-correlated-1",
        title: "mcp.orchestra.notify_completion",
        rawInput: {
          server: "orchestra",
          tool: "notify_completion",
          arguments: { summary: "The Task is complete." },
        },
      },
      "session-terminal-1",
    ),
    undefined,
  );
  assert.deepEqual(await decision, { outcome: "allow_once" });
  assert.deepEqual(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "terminal-visible-1",
      title: "mcp__orchestra__notify_question",
      rawInput: { summary: "Which target should I use?" },
    }),
    {
      toolCallId: "terminal-visible-1",
      toolName: "notify_question",
    },
  );
  assert.equal(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "terminal-visible-1",
      title: "mcp__orchestra__notify_question",
      rawInput: { summary: "Which target should I use?" },
    })?.commentary,
    undefined,
  );
  for (const tool of PRIVATE_OPERATION_TOOL_NAMES) {
    for (const identity of [
      { title: `mcp.orchestra.${tool}`, rawInput: {} },
      { title: `mcp__orchestra__${tool}`, rawInput: {} },
      { title: `orchestra_${tool}`, rawInput: {} },
      { title: "Call MCP tool", rawInput: { server: "orchestra", tool } },
    ]) {
      const toolCallId = `${tool}-${identity.title}-correlated`;
      const event = {
        type: "tool_call", toolCallId, title: identity.title,
        rawInput: { ...identity.rawInput, arguments: tool === "request_changes" ? {
          workItemId: "reviewed-task", expectedVersion: 3,
          findings: ["Fix the falling timer and verify mobile controls."],
        } : {
          body: "Private operation content is not public progress.",
          sourceRef: "refs/heads/private-test-source",
          expectedSourceCommit: "a".repeat(40),
          refreshKey: "private-test-refresh-key",
        } },
      };
      const request = {
        sessionId: "session-private-operation",
        raw: {
          toolCall: { toolCallId, kind: "execute", status: "pending" },
          _meta: { is_mcp_tool_approval: true },
        },
      };
      const privateDecision = controller.decidePermission(request);
      assert.equal(controller.observe(event, "session-private-operation"), undefined);
      assert.deepEqual(await privateDecision, { outcome: "allow_once" });
      assert.deepEqual(normalizeOrchestraToolEvent(event), { toolCallId, toolName: tool });
      assert.equal(normalizeOrchestraToolEvent(event)?.commentary, undefined);
    }
  }
});

test("P10REVIEWPERM-01/FR-TOOL-001/P10MGRRECOVER-03/P10GITMEM-01/NFR-SEC-001/ADR-092/124/165: Codex MCP approval requires an exact same-session announced call", async () => {
  const controller = createPublicCommentaryController();
  const decision = controller.decidePermission({
    sessionId: "session-progress-1",
    raw: {
      toolCall: {
        toolCallId: "progress-correlated-1",
        kind: "execute",
        status: "pending",
      },
      _meta: { is_mcp_tool_approval: true },
    },
  });
  controller.observe(
    {
      type: "tool_call",
      toolCallId: "progress-correlated-1",
      title: "mcp.orchestra.publish_progress",
      rawInput: {
        server: "orchestra",
        tool: "publish_progress",
        arguments: { body: "A correlated public update." },
      },
    },
    "session-progress-1",
  );
  assert.deepEqual(await decision, { outcome: "allow_once" });

  controller.observe(
    {
      type: "tool_call",
      toolCallId: "unrelated-mcp-1",
      title: "mcp.other.dangerous_tool",
      rawInput: { server: "other", tool: "dangerous_tool" },
    },
    "session-progress-1",
  );
  assert.equal(
    await controller.decidePermission({
      sessionId: "session-progress-1",
      raw: {
        toolCall: { toolCallId: "unrelated-mcp-1" },
        _meta: { is_mcp_tool_approval: true },
      },
    }),
    undefined,
  );

  controller.observe(
    {
      type: "tool_call",
      toolCallId: "progress-cross-session",
      title: "mcp.orchestra.publish_progress",
      rawInput: {
        server: "orchestra",
        tool: "publish_progress",
        arguments: { body: "A scoped update." },
      },
    },
    "session-a",
  );
  assert.equal(
    await controller.decidePermission({
      sessionId: "session-b",
      raw: {
        toolCall: { toolCallId: "progress-cross-session" },
        _meta: { is_mcp_tool_approval: true },
      },
    }),
    undefined,
  );
  await Promise.all(PRIVATE_OPERATION_TOOL_NAMES.map(async (tool) => {
    const privateController = createPublicCommentaryController();
    const toolCallId = `${tool}-session-bound`;
    privateController.observe({
      type: "tool_call", toolCallId, title: "Call MCP tool",
      rawInput: { server: "orchestra", tool, arguments: {} },
    }, "private-session-a");
    const raw = { toolCall: { toolCallId, kind: "execute" },
      _meta: { is_mcp_tool_approval: true } };
    assert.equal(await privateController.decidePermission({ raw }), undefined);
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-b", raw }), undefined);
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-a",
      raw: { toolCall: raw.toolCall } }), undefined);
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-a",
      raw: { ...raw, _meta: { is_mcp_tool_approval: false } } }), undefined);
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-a",
      raw: { ...raw, toolCall: { toolCallId: `${toolCallId}-unknown` } } }), undefined);
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-a", raw },
      { signal: AbortSignal.abort() }), undefined);
    assert.deepEqual(await privateController.decidePermission({ sessionId: "private-session-a", raw }),
      { outcome: "allow_once" });
    assert.equal(await privateController.decidePermission({ sessionId: "private-session-a", raw }), undefined);

    await Promise.all([
      { title: `mcp.other.${tool}`, rawInput: { server: "other", tool } },
      { title: `mcp__other__${tool}`, rawInput: {} },
      { title: `mcp.orchestra.${tool}_private`, rawInput: { server: "orchestra", tool: `${tool}_private` } },
      { title: `mcp__orchestra__${tool}_private`, rawInput: {} },
      { title: "Run command", rawInput: { command: tool } },
    ].map(async (identity, index) => {
      const rejectedId = `${tool}-unrelated-${index}`;
      const event = { type: "tool_call", toolCallId: rejectedId, ...identity };
      assert.equal(normalizeOrchestraToolEvent(event), undefined);
      assert.equal(privateController.observe(event, "private-session-a"), undefined);
      assert.equal(await privateController.decidePermission({ sessionId: "private-session-a",
        raw: { ...raw, toolCall: { toolCallId: rejectedId, kind: "execute" } } }), undefined);
    }));
  }));
});

test("ADR-092: Codex, Claude and OpenCode explicit progress tools normalize identically", () => {
  assert.equal(normalizeOrchestraToolEvent({
    type: "tool_call", toolCallId: "opencode-progress-1", title: "orchestra_publish_progress",
    rawInput: { body: "I am building the counter app." },
  })?.commentary.event.text, "I am building the counter app.");
  assert.equal(normalizeOrchestraToolEvent({
    type: "tool_call", toolCallId: "other-tool", title: "other_publish_progress",
    rawInput: { body: "This is not an Orchestra progress tool." },
  })?.commentary, undefined);
  assert.deepEqual(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "codex-progress-1",
      title: "mcp.orchestra.publish_progress",
      rawInput: {
        server: "orchestra",
        tool: "publish_progress",
        arguments: { body: "I isolated the failed acceptance fence." },
      },
    })?.commentary,
    {
      toolCallId: "codex-progress-1",
      event: {
        type: "public_commentary",
        messageId: "codex-progress-1",
        text: "I isolated the failed acceptance fence.",
      },
    },
  );
  assert.equal(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "claude-progress-1",
      title: "mcp__orchestra__publish_progress",
      rawInput: { body: "I am verifying the corrected retry." },
    })?.commentary.event.text,
    "I am verifying the corrected retry.",
  );
});

test("P10REVIEWPERM-01/FR-TOOL-001/P10MGRRECOVER-03/P10GITMEM-01/P10RT-07/FR-RUNTIME-003/ADR-124/165: malformed progress and private operations are admitted for schema feedback, never published", async () => {
  for (const args of [{ message: "wrong field" }, {}, { body: "" },
    { body: 42 }, { body: "x".repeat(4_001) }]) {
    const controller = createPublicCommentaryController();
    const event = {
      type: "tool_call", toolCallId: "malformed-progress",
      title: "mcp.orchestra.publish_progress",
      rawInput: { server: "orchestra", tool: "publish_progress", arguments: args },
    };
    assert.equal(controller.observe(event, "session-one"), undefined);
    assert.deepEqual(await controller.decidePermission({
      sessionId: "session-one",
      raw: {
        toolCall: { toolCallId: "malformed-progress", kind: "execute" },
        _meta: { is_mcp_tool_approval: true },
      },
    }), { outcome: "allow_once" });
    assert.equal(normalizeOrchestraToolEvent(event)?.commentary, undefined);
  }
  for (const tool of PRIVATE_OPERATION_TOOL_NAMES) {
    for (const args of [null, 42, [], {}, { unknown: "invalid argument" }]) {
      const controller = createPublicCommentaryController();
      const toolCallId = `${tool}-malformed`;
      const event = { type: "tool_call", toolCallId, title: `mcp.orchestra.${tool}`,
        rawInput: { server: "orchestra", tool, arguments: args } };
      assert.deepEqual(await controller.decidePermission({ raw: { toolCall: event } }),
        { outcome: "allow_once" });
      assert.equal(controller.observe(event, "private-malformed-session"), undefined);
      assert.deepEqual(await controller.decidePermission({
        sessionId: "private-malformed-session",
        raw: { toolCall: { toolCallId, kind: "execute" }, _meta: { is_mcp_tool_approval: true } },
      }), { outcome: "allow_once" });
      assert.deepEqual(normalizeOrchestraToolEvent(event), { toolCallId, toolName: tool });
      assert.equal(normalizeOrchestraToolEvent(event)?.commentary, undefined);
    }
  }
});

test("ADR-092: arbitrary tools and oversized payloads never become commentary", () => {
  assert.equal(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "shell-1",
      title: "shell",
      rawInput: { body: "raw terminal output" },
    })?.commentary,
    undefined,
  );
  assert.equal(
    normalizeOrchestraToolEvent({
      type: "tool_call",
      toolCallId: "progress-oversized",
      title: "mcp.orchestra.publish_progress",
      rawInput: { arguments: { body: "x".repeat(4_001) } },
    })?.commentary,
    undefined,
  );
  assert.equal(
    normalizeOrchestraToolEvent({
      type: "thought_delta",
      text: "hidden reasoning",
    })?.commentary,
    undefined,
  );
});
