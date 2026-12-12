/** ACP host environment and route admission contracts with injected clients instead of live model processes. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ManagedAcpRuntimeHostSupervisor,
  acpTurnLimits,
  claudeApiConfigDirectory,
  claudeBillingEnvironment,
  managedAcpRuntimeEnvironment,
} from "../../../../dist/infrastructure/runtime/index.js";
import { managedOpenCodeAdapterEntry, openCodeOwnConfigDirectory, runtimeHostLimits } from "../../../../dist/infrastructure/runtime/managed-acp-runtime-host.js";
import { ADJUSTABLE_LIMITS, DEFAULT_ADJUSTABLE_LIMITS } from "../../../../dist/domain/index.js";
import { runtimeLimits, turnLimits, RUNTIME_LIMIT_DEFAULTS, TURN_LIMIT_DEFAULTS } from "../../../../../integrations/acp/runtime-host/runtime-limits.js";
import { createAcpPermissionHandler, createManagedPublicCommentaryController } from "../../../../../integrations/acp/runtime-host/public-commentary.js";
import { createNativeToolPermissions } from "../../../../../integrations/acp/runtime-host/native-tool-permissions.js";
import { ACP_ADAPTER_PROFILES, codexServerBlocks, withClaudeSessionOptions, withCodexWorkspaceAccess } from "../../../../../integrations/acp/runtime-host/acp-adapter-profiles.js";
import { copilotAdapterArguments } from "../../../../../integrations/acp/runtime-host/copilot-adapter.js";
import { configureIsolatedOpenCode, createOpenCodeConfig } from "../../../../../integrations/acp/runtime-host/open-code-config.js";
import openCodeBoundary from "../../../../../integrations/acp/runtime-host/opencode-workspace-boundary.js";
import { isMcpReadOrLifecycleRequest } from "../../../../../integrations/acp/runtime-host/runtime-service.js";
import { FakeAdjustableLimits } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact provider routes, restricted environment forwarding, shared OpenCode isolation and lease cleanup. */
export async function verifyContract() {
  await verifyTaskScratchForwardingContract();
  await assertContractCase("FR-RUNTIME-003: recruited profiles keep native file tools but receive no project or personal MCP grants", async () => {
    const helper = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite", ORCHESTRA_ACP_TASK_HELPER: "1" };
    const start = JSON.stringify({ method: "session/new", params: { mcpServers: [{ name: "private" }] } });
    const claude = JSON.parse(withClaudeSessionOptions(start, helper)).params;
    assert.deepEqual(claude.mcpServers, []);
    assert.deepEqual(claude._meta.claudeCode.options.tools, ["Read", "Glob", "Grep", "Edit", "Write"]);
    assert.equal(claude._meta.claudeCode.options.allowDangerouslySkipPermissions, false);
    assert.equal(claude._meta.claudeCode.options.strictMcpConfig, true);
    const reader = { ...helper, ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" };
    assert.deepEqual(JSON.parse(withClaudeSessionOptions(start, reader)).params._meta.claudeCode.options.tools, ["Read", "Glob", "Grep"]);
    const argv = copilotAdapterArguments(helper, "private.json");
    assert.ok(argv.includes("--disable-builtin-mcps") && argv.includes("--deny-tool=shell"));
    assert.ok(!argv.some(arg => arg.startsWith("--additional-mcp-config") || arg.startsWith("--allow-tool")));
    const config = createOpenCodeConfig({ provider: "ollama", model: "fixture", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null });
    const environment = { ...helper, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
    assert.deepEqual(configureIsolatedOpenCode(environment, resolve("empty")), []);
    const isolated = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
    assert.equal(isolated.providers.ollama.models.fixture.capabilities.tools, true);
    assert.equal(isolated.mcp.servers, undefined);
    const thread = JSON.parse(withCodexWorkspaceAccess(JSON.stringify({ method: "thread/start", params: {
      config: { mcp_servers: { unwanted: {} } }, approvalPolicy: "never" } }), helper)).params;
    assert.equal(thread.sandbox, "workspace-write");
    assert.equal(thread.approvalPolicy, "on-request");
    assert.deepEqual(thread.config.mcp_servers, {});
    const turn = JSON.parse(withCodexWorkspaceAccess(JSON.stringify({ method: "turn/start", params: {} }), helper)).params;
    assert.equal(turn.sandboxPolicy.type, "workspaceWrite");
    assert.deepEqual(turn.sandboxPolicy.writableRoots, []);
    assert.equal(turn.sandboxPolicy.networkAccess, false);
    assert.equal(turn.approvalsReviewer, "user");
    const previous = Object.keys(helper).map(key => [key, process.env[key]]);
    try {
      Object.assign(process.env, helper);
      const initialize = JSON.stringify({ method: "initialize", params: { clientCapabilities: {
        terminal: true, fs: { readTextFile: true, writeTextFile: true } } } });
      for (const profile of Object.values(ACP_ADAPTER_PROFILES)) {
        const caps = JSON.parse(profile.stream().toAdapter(initialize)).params.clientCapabilities;
        assert.equal(caps.terminal, false);
        assert.deepEqual(caps.fs, { readTextFile: true, writeTextFile: false });
      }
      const calls = [];
      const decide = createAcpPermissionHandler({ taskHelper: true, workspaceAccess: "readWrite", checkWorkspace: async () => {},
        toolPermissions: { async request(request) { calls.push(request.inferredKind); return { decision: "allow", canApply: () => true }; } } });
      const request = (kind, rawInput) => ({ inferredKind: kind, raw: { toolCall: { kind, rawInput } } });
      assert.equal((await decide(request("edit", { filePath: "lib/a.ts" }))).outcome, "allow_once");
      for (const attempt of [request("execute", { command: "build" }), request("read", { server: "external", path: "lib/a.ts" }),
        request("fetch", { url: "https://example.org" }), request("edit", { permissions: {}, path: "lib/a.ts" })])
        assert.equal((await decide(attempt)).outcome, "reject_once");
      assert.deepEqual(calls, ["edit"]);
      const hooks = {};
      const hook = async (name, handler) => { hooks[name] = handler; };
      await openCodeBoundary.setup({ location: { directory: resolve(".") }, tool: { hook }, shell: { hook }, session: { hook } });
      await hooks["execute.before"]({ tool: "edit", input: { filePath: "lib/a.ts" } });
      await assert.rejects(hooks["execute.before"]({ tool: "read", input: { filePath: "../outside" } }), /assigned Task/u);
      await assert.rejects(hooks["execute.before"]({ tool: "mcp_foo" }), /OUTSIDE_SCOPE/u);
      assert.throws(() => hooks["create.before"]({}), /OUTSIDE_SCOPE/u);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  await assertContractCase("FR-RUNTIME-003: owner helpers isolate tools without changing the provider or normal reader sessions", async () => {
    const helper = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly", ORCHESTRA_ACP_ANALYSIS_ONLY: "1" };
    const start = JSON.stringify({ method: "session/new", params: { mcpServers: [{ name: "unwanted" }] } });
    const claude = JSON.parse(withClaudeSessionOptions(start, helper)).params;
    assert.deepEqual(claude.mcpServers, []);
    assert.deepEqual(claude._meta.claudeCode.options.tools, []);
    assert.equal(claude._meta.claudeCode.options.strictMcpConfig, true);
    assert.deepEqual(claude._meta.claudeCode.options.settingSources, []);
    assert.equal(JSON.parse(withClaudeSessionOptions(start, { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" })).params.mcpServers.length, 1);
    const argv = copilotAdapterArguments(helper, "normal.json", ["external"]);
    assert.ok(argv.includes("--no-ask-user") && argv.includes("--available-tools=ask_user") && argv.includes("--disable-builtin-mcps"));
    assert.ok(!argv.some(arg => arg.startsWith("--additional-mcp-config") || arg.startsWith("--allow-tool")));
    const config = createOpenCodeConfig({ provider: "ollama", model: "fixture", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null });
    const environment = { ...helper, OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ORCHESTRA_ACP_SKILL_PATHS: '["private"]' };
    assert.deepEqual(configureIsolatedOpenCode(environment, resolve("empty"), new Set(["external"]),
      [{ name: "external", type: "http", url: "http://127.0.0.1:1" }]), []);
    const isolated = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
    assert.equal(isolated.providers.ollama.models.fixture.capabilities.tools, false);
    assert.deepEqual(isolated.providers.ollama.settings, config.providers.ollama.settings);
    assert.deepEqual(isolated.instructions, []);
    assert.deepEqual(isolated.skills, []);
    assert.equal(isolated.mcp.servers, undefined);
    assert.equal(environment.OPENCODE_ENABLE_EXA, undefined);
    const previous = process.env.ORCHESTRA_ACP_ANALYSIS_ONLY;
    try {
      process.env.ORCHESTRA_ACP_ANALYSIS_ONLY = "1";
      const hooks = {};
      const hook = async (name, handler) => { hooks[name] = handler; };
      await openCodeBoundary.setup({ tool: { hook }, shell: { hook }, session: { hook } });
      for (const kind of ["context", "generate", "compaction"]) {
        const event = { tools: { shell: {}, read: {}, mcp_custom: {} } };
        await hooks[kind](event);
        assert.deepEqual(event.tools, {});
      }
      await assert.rejects(hooks["execute.before"]({ tool: "read" }), /ANALYSIS_TOOLS_DISABLED/u);
      await assert.rejects(hooks["create.before"]({}), /ANALYSIS_TOOLS_DISABLED/u);
    } finally {
      if (previous === undefined) delete process.env.ORCHESTRA_ACP_ANALYSIS_ONLY;
      else process.env.ORCHESTRA_ACP_ANALYSIS_ONLY = previous;
    }
    const classify = body => isMcpReadOrLifecycleRequest("/agent/v1/task/helpers", "POST", Buffer.from(JSON.stringify(body)));
    assert.equal(classify({ action: "collect", key: "batch" }), true);
    assert.equal(classify({ action: "collect", key: "batch", questions: ["not a read"] }), false);
    assert.equal(classify({ action: "start", key: "batch", questions: ["inspect"] }), false);
  });
  await assertContractCase("FR-RUNTIME-003: Codex helpers disable every configured MCP and never reopen without the restrictions", async () => {
    const helper = { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly", ORCHESTRA_ACP_ANALYSIS_ONLY: "1" };
    const line = withCodexWorkspaceAccess(JSON.stringify({ id: 1, method: "thread/start", params: {
      config: { mcp_servers: { external: { url: "unwanted" } }, model: "fixture" } } }), helper);
    let question;
    const blocks = codexServerBlocks({ blocked: [], analysisOnly: true, send: value => { question = JSON.parse(value); } });
    const pending = blocks.toAppServer(line);
    assert.equal(question.method, "config/read");
    blocks.fromAppServer(JSON.stringify({ id: question.id, result: { config: {
      mcp_servers: { personal: { command: "private" }, hosted: { url: "private" } } } } }));
    const { params } = JSON.parse(await pending);
    assert.equal(params.sandbox, "read-only");
    assert.deepEqual(params.config.mcp_servers, { personal: { enabled: false }, hosted: { enabled: false } });
    assert.equal(params.config.model, "fixture");
    assert.equal(params.config.features.shell_tool, false);
    assert.equal(params.config.features.apps, false);
    assert.equal(params.config.web_search, "disabled");
    const refusal = JSON.stringify({ id: 1, error: { message: "mcp_servers invalid" } });
    assert.deepEqual(blocks.fromAppServer(refusal), { forward: refusal });
    const failed = codexServerBlocks({ blocked: [], analysisOnly: true, send: () => { throw new Error("offline"); } });
    await assert.rejects(failed.toAppServer(line), /ANALYSIS_MCP_UNAVAILABLE/u);
  });
  await assertContractCase("P10MCPSTOPCAUSE-01/NFR-SUP-001: content-free MCP notes retain trusted coordinates and never wait for a diagnostic sink", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-trace-"));
    const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe");
    const adapterEntry = join(runtimeRoot, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
    const callId = "00000000-0000-4000-8000-000000000001";
    const note = { callId, stage: "started", boundary: "managerRequest", outcome: "started", reasonCode: "MANAGER_TOOL_STARTED",
      delivery: "notDispatched", durationMs: 0, deadlineMs: 120_000 };
    const observations = []; let captured, closeCount = 0, unblock;
    const blocked = new Promise(resolve => { unblock = resolve; });
    try {
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
      await mkdir(resolve(adapterEntry, ".."), { recursive: true });
      await Promise.all([writeFile(nodeExecutable, "fixture"), writeFile(adapterEntry, "fixture"),
        writeFile(join(runtimeRoot, "orchestra-runtime-host", "index.js"), "fixture")]);
      const lease = await new ManagedAcpRuntimeHostSupervisor({ dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable,
        codexExecutable: nodeExecutable, agent: "codex", cwd: join(root, "workspace"), workspaceAccess: "readOnly", parentEnvironment: {},
        diagnosticCoordinates: { projectId: "trusted-project", workItemId: "trusted-task", attemptId: "trusted-attempt", correlationId: "trusted-correlation" },
        diagnostics: { async record(value) {
          observations.push(value);
          if (value.code === "ACP_MCP_CALL_STARTED") await blocked;
          if (value.code === "ACP_MCP_CALL_STOPPED") throw new Error("sink unavailable");
        } },
        createClient(options) {
          captured = options;
          options.onDiagnostic(note);
          options.onDiagnostic({ ...note, privatePayload: "private-canary" });
          return { async request() { return { ready: true }; }, async *events() {}, async close() { closeCount++; } };
        },
      }).start();
      assert.equal(typeof captured.onDiagnostic, "function");
      captured.onDiagnostic({ ...note, stage: "stopped", outcome: "cancelled", reasonCode: "MANAGER_TOOL_PROTOCOL_CANCELLED", delivery: "unknown", durationMs: 20 });
      await lease.close();
      assert.equal(closeCount, 1, "a pending diagnostic does not hold runtime shutdown");
      captured.onDiagnostic({ ...note, stage: "completed", outcome: "succeeded", reasonCode: "MANAGER_TOOL_COMMAND_SUCCEEDED", delivery: "observed", durationMs: 25 });
      const permissionId = "00000000-0000-4000-8000-000000000002";
      const prompt = { ...note, callId: permissionId, boundary: "nativePermission", deadlineMs: 585_000 };
      captured.onDiagnostic({ ...prompt, reasonCode: "ACP_PERMISSION_WAITING_FOR_APPROVAL" });
      captured.onDiagnostic({ ...prompt, reasonCode: "ACP_PERMISSION_PROMPT_LISTED", durationMs: 2_000 });
      captured.onDiagnostic({ ...prompt, stage: "stopped", outcome: "timedOut", reasonCode: "ACP_PERMISSION_TURN_DEADLINE",
        durationMs: 585_000 });
      await new Promise(resolve => setImmediate(resolve));
      const traces = observations.filter(value => value.code.startsWith("ACP_MCP_CALL_"));
      assert.deepEqual(traces.map(value => value.code), ["ACP_MCP_CALL_STARTED", "ACP_MCP_CALL_STOPPED", "ACP_MCP_CALL_COMPLETED"]);
      for (const trace of traces) {
        assert.equal(trace.projectId, "trusted-project"); assert.equal(trace.workItemId, "trusted-task");
        assert.equal(trace.attemptId, "trusted-attempt"); assert.equal(trace.correlationId, "trusted-correlation");
        assert.equal(trace.requestId, callId); assert.equal(trace.operationId, `mcp-call:${callId}`);
        assert.equal(trace.counters.deadlineMs, 120_000);
      }
      assert.deepEqual(traces[1].counters, { deadlineMs: 120_000, deliveryNotDispatched: 0, deliveryUnknown: 1, deliveryObserved: 0 });
      assert.doesNotMatch(JSON.stringify(traces), /private-canary|privatePayload|orchestra-managed-trace-/u);
      const permissionTraces = observations.filter(value => value.code.startsWith("ACP_TOOL_PERMISSION_"));
      assert.deepEqual(permissionTraces.map(value => [value.code, value.outcome, value.durationMs]), [
        ["ACP_TOOL_PERMISSION_WAITING", "started", 0],
        ["ACP_TOOL_PERMISSION_LISTED", "started", 2_000],
        ["ACP_TOOL_PERMISSION_STOPPED", "timedOut", 585_000],
      ]);
      assert.ok(permissionTraces.every(value => value.workItemId === "trusted-task" && value.attemptId === "trusted-attempt" &&
        value.requestId === permissionId && value.operationId === `permission:${permissionId}` && value.counters.deadlineMs === 585_000));
    } finally { unblock?.(); await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("P10MUSE-01/FR-RUNTIME-002/005: Muse reuses login configuration and isolates retained data without ambient credentials", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-muse-"));
    const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe");
    const adapterEntry = join(runtimeRoot, "node_modules", "@brokkai", "muse-acp", "bin", "muse-acp.cjs");
    const configHome = join(root, "user-config"), conversationDataRoot = join(root, "conversation");
    const captures = [];
    try {
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), {recursive:true});
      await mkdir(resolve(adapterEntry,".."), {recursive:true});
      await Promise.all([writeFile(join(runtimeRoot,"orchestra-runtime-host","index.js"),"fixture"),
        writeFile(adapterEntry,"fixture"),writeFile(nodeExecutable,"fixture")]);
      const probes = [];
      const options = {dataRoot:join(root,"attempt"),conversationDataRoot,runtimeRoot,nodeExecutable,agent:"muse",cwd:root,
        async prepareMuseSandbox(input) { probes.push(input); return "available"; },
        installedConfigHome:configHome,
        parentEnvironment:{ORCHESTRA_MUSE_CONFIG_HOME:join(root,"ambient-home-is-not-the-admitted-home"),ORCHESTRA_MUSE_CODE_SHA256:`sha256:${createHash("sha256").update("fixture").digest("hex")}`,
          META_API_KEY:"hidden",MUSE_LOG:"debug",MUSE_SERVE_ARGS:"--no-session-log"},
        externalAcpCli:{executable:nodeExecutable,version:"1.4.6-R6000.1",arguments:[]},
        createClient(value) { captures.push(value); return {async request(){return {ready:true};},async *events(){},async close(){}}; }};
      for(const workspaceAccess of ["readOnly","readWrite"]) {
        const lease = await new ManagedAcpRuntimeHostSupervisor({...options,workspaceAccess}).start();
        const {environment,stateDir} = captures.at(-1);
        assert.equal(environment.MUSE_CLI,nodeExecutable);
        assert.equal(environment.XDG_CONFIG_HOME,configHome);
        assert.equal(JSON.parse(environment.ORCHESTRA_INSTALLED_CLI_IDENTITY).configHome, configHome);
        assert.equal(environment.XDG_DATA_HOME,join(conversationDataRoot,"muse","data"));
        assert.equal(environment.XDG_STATE_HOME,join(conversationDataRoot,"muse","state"));
        assert.equal(environment.XDG_CACHE_HOME,join(conversationDataRoot,"muse","cache"));
        assert.equal(stateDir,join(conversationDataRoot,"sessions"));
        assert.equal(environment.META_API_KEY,undefined);
        assert.equal(environment.MUSE_LOG,undefined);
        assert.equal(environment.MUSE_SERVE_ARGS,workspaceAccess === "readOnly"
          ? "--trust-workspace --disable-write --disable-shell" : "--trust-workspace");
        assert.ok(!environment.MUSE_SERVE_ARGS.includes("--disable-sandbox"), "workspace trust preserves native sandboxing");
        await lease.close();
      }
      assert.equal(probes.length,1,"read-only discovery never probes shell execution");
      assert.equal(probes[0].environment.XDG_DATA_HOME,join(conversationDataRoot,"muse","data"));
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({...options,workspaceAccess:"readWrite",
        prepareMuseSandbox: async () => { throw new Error("ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE"); } }).start(), error => error.reasonCode === "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE" && error.retryable === false);
      assert.equal(captures.length,2,"an unavailable native shell starts no inference host");
      const managed = { ...options, workspaceAccess: "readWrite", nativeSupervisorExecutable: nodeExecutable,
        processOwnershipRoot: join(root, "custody"), prepareMuseSandbox: async () => { throw new Error("ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE"); } };
      const fallbackDiagnostics = [];
      const fallback = await new ManagedAcpRuntimeHostSupervisor({ ...managed,
        diagnostics: { async record(value) { fallbackDiagnostics.push(value); } } }).start();
      assert.equal(captures.at(-1).environment.MUSE_SERVE_ARGS, "--trust-workspace --disable-shell");
      assert.equal(captures.at(-1).environment.ORCHESTRA_MUSE_COMMANDS_REQUIRED, "1");
      assert.equal(captures.at(-1).environment.ORCHESTRA_ACP_PROCESS_SUPERVISOR, nodeExecutable);
      assert.deepEqual(fallbackDiagnostics.filter(value => value.code === "ACP_RUNTIME_MUSE_MANAGED_COMMANDS")
        .map(({ severity, outcome }) => ({ severity, outcome })), [{ severity: "warning", outcome: "succeeded" }]);
      assert.ok(fallbackDiagnostics.every(value => value.code !== "ACP_RUNTIME_HOST_PREFLIGHT_FAILED"));
      await fallback.close();
      for (const reason of ["ACP_RUNTIME_MUSE_SANDBOX_DISABLED", "ACP_RUNTIME_MUSE_SANDBOX_PROBE_TIMEOUT", "ACP_RUNTIME_MUSE_SANDBOX_PROBE_INVALID"]) {
        await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...managed,
          prepareMuseSandbox: async () => { throw new Error(reason); } }).start(), error => error.reasonCode === reason);
      }
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...managed, processOwnershipRoot: undefined, nativeSupervisorExecutable: undefined }).start(),
        error => error.reasonCode === "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE");
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...managed, includeAttemptBridgeAuthority: true,
        parentEnvironment: { ...options.parentEnvironment, ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "fixture",
          ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", ORCHESTRA_MANAGER_SESSION_KIND: "human" } }).start(),
        error => error.reasonCode === "ACP_RUNTIME_MUSE_SANDBOX_UNAVAILABLE");
      assert.equal(captures.length, 3, "only the eligible writable host selects existing command tools");
      assert.throws(() => new ManagedAcpRuntimeHostSupervisor({...options,workspaceAccess:"readOnly",
        externalAcpCli:{...options.externalAcpCli,arguments:["--no-session-log"]}}),/Muse model and effort/u);
      const observations = [];
      const legacy = await new ManagedAcpRuntimeHostSupervisor({...options,workspaceAccess:"readWrite",
        prepareMuseSandbox: async () => "unknown", diagnostics: { async record(value) { observations.push(value); } } }).start();
      assert.ok(observations.some(value => value.code === "ACP_RUNTIME_MUSE_SANDBOX_UNOBSERVED" && value.severity === "warning"));
      await legacy.close();
      const id = "analysis:" + "a".repeat(64);
      const helper = { ...options, workspaceAccess: "readOnly", includeAttemptBridgeAuthority: false,
        executionBinding: { tenantId: "local", projectId: "p", taskId: id, attemptId: id, workReceiptId: id } };
      const analysis = await new ManagedAcpRuntimeHostSupervisor(helper).start();
      const environment = captures.at(-1).environment;
      assert.equal(environment.ORCHESTRA_ACP_ANALYSIS_ONLY, "1");
      assert.equal(environment.ORCHESTRA_AGENT_BRIDGE_TOKEN, undefined);
      assert.equal(environment.ORCHESTRA_ACP_SKILL_PATHS, "[]");
      assert.equal(environment.XDG_CONFIG_HOME, configHome);
      assert.equal(environment.MUSE_SERVE_ARGS, "--disable-write --disable-shell --disable-request-user-input");
      await analysis.close();
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...helper, workspaceAccess: "readWrite" }).start(),
        /ANALYSIS_BINDING_INVALID/u);
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...helper, additionalReadableDirectories: [root] }).start(),
        /ANALYSIS_BINDING_INVALID/u);
      const recruitedId = "helper:" + "a".repeat(64);
      const writer = { ...helper, workspaceAccess: "readWrite", nativePermissionAgentId: "profile",
        helperOwner: { taskId: "task-owner", attemptId: "owner-attempt", agentId: "owner", current: async () => true },
        executionBinding: { tenantId: "local", projectId: "p", taskId: recruitedId, attemptId: recruitedId, workReceiptId: recruitedId } };
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor(writer).start(), /HELPER_BINDING_INVALID/u);
      const tracked = [];
      const recruited = { ...writer, nativeToolPermissions: { track(entry) { tracked.push(entry); return () => tracked.pop(); } } };
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({ ...recruited, additionalWritableDirectories: [root] }).start(),
        /HELPER_BINDING_INVALID/u);
      const worker = await new ManagedAcpRuntimeHostSupervisor(recruited).start();
      assert.equal(tracked[0].helperOwner, writer.helperOwner);
      assert.equal(captures.at(-1).environment.ORCHESTRA_ACP_COMMAND_PERMISSIONS, "1");
      assert.equal(captures.at(-1).environment.ORCHESTRA_ACP_TASK_HELPER, "1");
      assert.equal(captures.at(-1).environment.MUSE_SERVE_ARGS, "--disable-shell --disable-request-user-input");
      await worker.close();
      assert.equal(tracked.length, 0);
      await writeFile(nodeExecutable,"replaced");
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor({...options,workspaceAccess:"readWrite"}).start(),
        /ACP_RUNTIME_MUSE_EXECUTABLE_CHANGED/u);
      assert.equal(captures.length,6,"changed binaries never launch");
    } finally { await rm(root, {recursive:true,force:true}); }
  });
  await assertContractCase("ADR-410/FR-TOOL-004: an OpenCode host is told where the person's own OpenCode configuration is, and stays isolated", async () => {
    const xdg = resolve("person", "xdg"), home = resolve("person", "home");
    assert.equal(openCodeOwnConfigDirectory({ XDG_CONFIG_HOME: xdg, USERPROFILE: home }), join(xdg, "opencode"), "OpenCode's XDG folder first");
    assert.equal(openCodeOwnConfigDirectory({ USERPROFILE: home, HOME: resolve("other") }), join(home, ".config", "opencode"));
    assert.equal(openCodeOwnConfigDirectory({ HOME: home }), join(home, ".config", "opencode"));
    assert.equal(openCodeOwnConfigDirectory({ userprofile: home }), join(home, ".config", "opencode"), "Windows names are case-insensitive");
    assert.equal(openCodeOwnConfigDirectory({ XDG_CONFIG_HOME: "relative", HOME: home }), join(home, ".config", "opencode"));
    for (const parent of [{}, { HOME: "relative" }]) assert.equal(openCodeOwnConfigDirectory(parent), undefined);
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-opencode-own-"));
    try {
      const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe"), adapter = managedOpenCodeAdapterEntry(runtimeRoot);
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
      await mkdir(resolve(adapter, ".."), { recursive: true });
      await Promise.all([writeFile(join(runtimeRoot, "orchestra-runtime-host", "index.js"), "fixture"), writeFile(adapter, "fixture"),
        writeFile(nodeExecutable, "fixture")]);
      const captures = [];
      const launch = async (parentEnvironment) => {
        const lease = await new ManagedAcpRuntimeHostSupervisor({ dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable, cwd: join(root, "task"),
          parentEnvironment, agent: "ollama", workspaceAccess: "readOnly",
          ollama: { modelId: "own-tools:latest", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 32_768 },
          createClient(value) { captures.push(value); return { async request() { return { ready: true }; }, async *events() {}, async close() {} }; },
        }).start();
        await lease.close();
        return captures.at(-1).environment;
      };
      const own = await launch({ USERPROFILE: home });
      assert.equal(own.ORCHESTRA_OPENCODE_OWN_CONFIG_DIR, join(home, ".config", "opencode"));
      assert.equal(own.XDG_CONFIG_HOME, join(root, "attempt", "opencode", "config"), "OpenCode itself still reads only its isolated folder");
      assert.equal(own.OPENCODE_CONFIG_DIR, join(root, "attempt", "opencode", "config", "opencode"));
      assert.equal((await launch({})).ORCHESTRA_OPENCODE_OWN_CONFIG_DIR, undefined, "no known home folder, no own configuration");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-496/FR-RUNTIME-002: a Claude Code profile's billing reaches Claude Code as its own sign-in folder or cloud names, never a key", () => {
    const parent = { PATH: "/usr/bin", USERPROFILE: "/home/person", ANTHROPIC_API_KEY: "sk-ant-secret", AWS_SECRET_ACCESS_KEY: "aws-secret",
      CLAUDE_CONFIG_DIR: "/elsewhere" };
    const apiFolder = claudeApiConfigDirectory("/data");
    assert.equal(apiFolder, join("/data", "claude-accounts", "anthropic-api"));
    const usual = managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: "/bin/claude" });
    assert.equal(usual.CLAUDE_CONFIG_DIR, undefined, "the usual sign-in keeps Claude Code's own folder");
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: "/bin/claude", claudeBilling: { kind: "subscription" },
      claudeApiConfigDirectory: apiFolder }), usual, "naming the usual sign-in adds nothing");
    const api = managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: "/bin/claude", claudeBilling: { kind: "anthropicApi" },
      claudeApiConfigDirectory: apiFolder });
    assert.equal(api.CLAUDE_CONFIG_DIR, apiFolder);
    const bedrock = managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: "/bin/claude",
      claudeBilling: { kind: "bedrock", region: "us-east-1", awsProfile: "work" } });
    assert.deepEqual([bedrock.CLAUDE_CODE_USE_BEDROCK, bedrock.AWS_REGION, bedrock.AWS_PROFILE], ["1", "us-east-1", "work"]);
    const vertex = managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: "/bin/claude",
      claudeBilling: { kind: "vertex", region: "us-east5", projectId: "acme-ai-prod" } });
    assert.deepEqual([vertex.CLAUDE_CODE_USE_VERTEX, vertex.CLOUD_ML_REGION, vertex.ANTHROPIC_VERTEX_PROJECT_ID], ["1", "us-east5", "acme-ai-prod"]);
    for (const environment of [usual, api, bedrock, vertex]) {
      assert.equal(environment.ANTHROPIC_API_KEY, undefined, "no key crosses");
      assert.equal(environment.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(environment.USERPROFILE, "/home/person", "the person's own credentials stay findable in their home folder");
    }
    assert.throws(() => managedAcpRuntimeEnvironment(parent, false, { codexExecutable: "/bin/codex", claudeBilling: { kind: "anthropicApi" },
      claudeApiConfigDirectory: apiFolder }), /ACP_RUNTIME_BILLING_INVALID/, "billing belongs to Claude Code alone");
    assert.throws(() => claudeBillingEnvironment("claude", { kind: "anthropicApi" }, "relative"), /ACP_RUNTIME_BILLING_INVALID/);
    assert.throws(() => claudeBillingEnvironment("claude", { kind: "bedrock", region: "us-east-1", secret: "x" }, undefined),
      /ACP_RUNTIME_BILLING_INVALID/);
  });
  await assertContractCase("P10DUALAGENTBR-01/FR-RUNTIME-008: human session catalog flag crosses only an admitted Manager environment", () => {
    const parent = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:1", ORCHESTRA_AGENT_BRIDGE_TOKEN: "token",
      ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", ORCHESTRA_MANAGER_COMMANDS: "1", ORCHESTRA_MANAGER_SESSION_KIND: "human" };
    assert.equal(managedAcpRuntimeEnvironment(parent, true).ORCHESTRA_MANAGER_SESSION_KIND, "human");
    assert.equal(managedAcpRuntimeEnvironment(parent).ORCHESTRA_MANAGER_SESSION_KIND, undefined);
    assert.equal(managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" }, true).ORCHESTRA_MANAGER_SESSION_KIND, undefined);
  });
  await assertContractCase("P10OWNERSHIPID-01/FR-RUNTIME-008: synthetic attempts isolate custody without changing their conversation binding", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-scoped-custody-"));
    try {
      const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe");
      const adapterEntry = join(runtimeRoot, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
      await mkdir(resolve(adapterEntry, ".."), { recursive: true });
      await writeFile(join(runtimeRoot, "orchestra-runtime-host", "index.js"), "fixture");
      await writeFile(adapterEntry, "fixture");
      await writeFile(nodeExecutable, "fixture");
      const receipts = [];
      const start = async (binding) => {
        const lease = await new ManagedAcpRuntimeHostSupervisor({ dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable,
          agent: "codex", codexExecutable: nodeExecutable, cwd: root, workspaceAccess: "readOnly", parentEnvironment: {},
          nativeSupervisorExecutable: nodeExecutable, processOwnershipRoot: join(root, "ownership"),
          executionBinding: binding, diagnosticCoordinates: { attemptId: binding.attemptId },
          createClient(options) {
            receipts.push(options.supervision.receiptPath);
            return { async request() { return { ready: true }; }, async *events() {}, async close() {} };
          },
        }).start();
        await lease.close();
        return resolve(receipts.at(-1), "..");
      };
      const original = { tenantId: "local", projectId: "one", taskId: "manager:profile", attemptId: "manager:4:profile:mcp-v1", workReceiptId: "manager-receipt:4" };
      const first = await start(original);
      assert.equal(await start({ ...original }), first, "unchanged bindings reuse their custody namespace");
      assert.notEqual(await start({ ...original, projectId: "two" }), first, "another project cannot share Agent custody");
      const consultation = { ...original, taskId: "consultation:first", attemptId: "consultation:profile:1", workReceiptId: "consultation-receipt:first:1" };
      const consultationRoot = await start(consultation);
      assert.notEqual(await start({ ...consultation, taskId: "consultation:second", workReceiptId: "consultation-receipt:second:1" }), consultationRoot);
      const task = { ...original, taskId: "task:first", attemptId: "local-unique" };
      assert.equal(await start(task), join(root, "ownership", (await import("node:crypto")).createHash("sha256").update(task.attemptId).digest("hex")),
        "Task retry custody remains compatible with the existing recovery adapter");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  await assertContractCase("ADR-234/NFR-SEC-001: reader capabilities cannot inherit manager or Git write tools", () => {
    const reader = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "reader-token",
      ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" };
    assert.deepEqual(managedAcpRuntimeEnvironment({ ...reader, ORCHESTRA_MANAGER_COMMANDS: "1",
      ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH: "1", ORCHESTRA_AGENT_TASK_TOOLS: "design,image" }, true), reader);
    assert.equal(managedAcpRuntimeEnvironment(reader).ORCHESTRA_AGENT_BRIDGE_TOKEN, undefined);
  });
  await assertContractCase("FR-GIT-001/ADR-166: only admitted exact attempt bridge authority forwards Task refresh tool exposure", () => {
    const parent = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH: "1" };
    assert.equal(managedAcpRuntimeEnvironment(parent).ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH, undefined);
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, true), parent);
    for (const value of [undefined, "0", "true"]) {
      assert.equal(managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH: value }, true)
        .ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH, undefined);
    }
    assert.throws(() => managedAcpRuntimeEnvironment({ ORCHESTRA_AGENT_BRIDGE_GIT_UPSTREAM_REFRESH: "1" }, true),
      /ACP_RUNTIME_ATTEMPT_BRIDGE_AUTHORITY_MISSING/);
  });
  await assertContractCase("ADR-394/FR-RUNTIME-008: only a Task's admitted attempt authority forwards its tool groups, and only a well-formed list", () => {
    const parent = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
      ORCHESTRA_AGENT_TASK_TOOLS: "design,image" };
    assert.equal(managedAcpRuntimeEnvironment(parent).ORCHESTRA_AGENT_TASK_TOOLS, undefined);
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, true), parent);
    assert.equal(managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_TASK_TOOLS: "none" }, true).ORCHESTRA_AGENT_TASK_TOOLS, "none");
    for (const value of [undefined, "", "Design", "design,", "design;image", "design image"]) {
      assert.equal(managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_TASK_TOOLS: value }, true).ORCHESTRA_AGENT_TASK_TOOLS, undefined, String(value));
    }
    // The Agent's sessions never take a Task's groups.
    assert.equal(managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", ORCHESTRA_MANAGER_COMMANDS: "1" }, true)
      .ORCHESTRA_AGENT_TASK_TOOLS, undefined);
  });
  await assertContractCase("P8-33/FR-RUNTIME-005: ACP host environment excludes ambient provider secrets", () => {
    const environment = managedAcpRuntimeEnvironment({
      PATH: "C:\\runtime",
      OPENAI_API_KEY: "sentinel-openai",
      ANTHROPIC_API_KEY: "sentinel-anthropic",
      UNRELATED_SECRET: "sentinel-other",
    });
    assert.deepEqual(environment, { PATH: "C:\\runtime" });
  });

  await assertContractCase("P8-33/PM-123: attempt bridge authority is copied only when exact and requested", () => {
    const parent = {
      PATH: "C:\\runtime",
      ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100",
      ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token",
    };
    assert.equal(
      managedAcpRuntimeEnvironment(parent).ORCHESTRA_AGENT_BRIDGE_TOKEN,
      undefined,
    );
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, true), parent);
  });

  await assertContractCase("P10PLAYWRIGHTPERM-02/FR-TOOL-001: the real Task host environment admits bundled browser requests", async () => {
    const parent = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100", ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token" };
    const mcpServers = [{ name: "mcp_bundled_playwright" }];
    const permissions = createNativeToolPermissions({ timeoutMs: 1000 });
    const finish = permissions.begin("task-session", new AbortController().signal);
    try {
      const evaluate = (environment, tool, input) => {
        const name = `mcp__mcp_bundled_playwright__${tool}`;
        const decide = createAcpPermissionHandler({ workspaceAccess: "readWrite", checkWorkspace: async () => {},
          toolPermissions: permissions, publicCommentary: createManagedPublicCommentaryController(environment, mcpServers) });
        return decide({ sessionId: "task-session", inferredKind: "other", raw: {
          toolCall: { toolCallId: tool, name, title: name, kind: "other", rawInput: input },
          options: [{ kind: "allow_once" }, { kind: "reject_once" }],
        } });
      };
      const task = managedAcpRuntimeEnvironment(parent, true);
      assert.deepEqual(await evaluate(task, "browser_navigate", { url: "about:blank" }), { outcome: "allow_once" });
      assert.deepEqual(await evaluate(task, "browser_tabs", { action: "list" }), { outcome: "allow_once" });
      const unbound = managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_BRIDGE_ROLE: "consultant" });
      assert.deepEqual(await evaluate(unbound, "browser_tabs", { action: "list" }), { outcome: "reject_once" });
      const reader = managedAcpRuntimeEnvironment({ ...parent, ORCHESTRA_AGENT_BRIDGE_ROLE: "reader" }, true);
      assert.deepEqual(await evaluate(reader, "browser_tabs", { action: "list" }), { outcome: "reject_once" });
    } finally { finish(); }
  });

  await assertContractCase("P8-113/FR-RUNTIME-005: incomplete MCP authority fails closed", () => {
    for (const partial of [{ ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100" }, { ORCHESTRA_AGENT_BRIDGE_TOKEN: "attempt-token" }]) {
      assert.throws(() => managedAcpRuntimeEnvironment(partial, true), /ACP_RUNTIME_ATTEMPT_BRIDGE_AUTHORITY_MISSING/u);
    }
  });

  await assertContractCase("ADR-151: the reduced Manager role is projected only with complete bridge authority", () => {
    assert.equal(managedAcpRuntimeEnvironment({ ORCHESTRA_AGENT_BRIDGE_ROLE: "manager" }).ORCHESTRA_AGENT_BRIDGE_ROLE, undefined);
    const environment = { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100",
      ORCHESTRA_AGENT_BRIDGE_TOKEN: "turn-token", ORCHESTRA_AGENT_BRIDGE_ROLE: "manager", PRIVATE_KEY: "canary" };
    assert.deepEqual(managedAcpRuntimeEnvironment(environment, true), { ORCHESTRA_AGENT_BRIDGE_URL: "http://127.0.0.1:48100",
      ORCHESTRA_AGENT_BRIDGE_TOKEN: "turn-token", ORCHESTRA_AGENT_BRIDGE_ROLE: "manager" });
  });

  await assertContractCase("P8-43/ADR-416/FR-RUNTIME-002/005: only the admitted installed Claude and Codex routes reach the host", () => {
    const claude = "C:\\Users\\developer\\.local\\bin\\claude.exe";
    const codex = "C:\\Users\\developer\\AppData\\Roaming\\npm\\codex.exe";
    const parent = { PATH: "C:\\runtime", CLAUDE_CODE_EXECUTABLE: "C:\\unreviewed\\claude.exe",
      ORCHESTRA_CODEX_EXECUTABLE: "C:\\unreviewed\\codex.exe", ORCHESTRA_CODEX_EXECUTABLE_VERSION: "unreviewed",
      ORCHESTRA_INSTALLED_CLI_IDENTITY: "unreviewed" };
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, false, { claudeCodeExecutable: claude }),
      { PATH: "C:\\runtime", CLAUDE_CODE_EXECUTABLE: claude,
        ORCHESTRA_INSTALLED_CLI_IDENTITY: JSON.stringify({ agent: "claude", executable: claude, arguments: [] }) });
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, false, { codexExecutable: codex }),
      { PATH: "C:\\runtime", ORCHESTRA_CODEX_EXECUTABLE: codex,
        ORCHESTRA_INSTALLED_CLI_IDENTITY: JSON.stringify({ agent: "codex", executable: codex, arguments: [] }) });
    assert.deepEqual(managedAcpRuntimeEnvironment(parent, false, { codexExecutable: codex, installedVersion: "codex-cli 0.167.0" }),
      { PATH: "C:\\runtime", ORCHESTRA_CODEX_EXECUTABLE: codex, ORCHESTRA_CODEX_EXECUTABLE_VERSION: "codex-cli 0.167.0",
        ORCHESTRA_INSTALLED_CLI_IDENTITY: JSON.stringify({ agent: "codex", executable: codex, version: "codex-cli 0.167.0", arguments: [] }) });
    for (const [installed, expected] of [
      [{ claudeCodeExecutable: claude, installedVersion: "2.1.292" }, { agent: "claude", executable: claude, version: "2.1.292", arguments: [] }],
      [{ externalAcpCli: { executable: claude, version: "1.4.8", arguments: [] }, installedFingerprint: `sha256:${"a".repeat(64)}`, installedConfigHome: "C:\\Users\\developer\\.muse" },
        { agent: "muse", executable: claude, version: "1.4.8", arguments: [], fingerprint: `sha256:${"a".repeat(64)}`, configHome: "C:\\Users\\developer\\.muse" }],
    ]) assert.deepEqual(JSON.parse(managedAcpRuntimeEnvironment(parent, false, installed).ORCHESTRA_INSTALLED_CLI_IDENTITY), expected);
    assert.deepEqual(managedAcpRuntimeEnvironment(parent), { PATH: "C:\\runtime" }, "ambient routes never pass");
  });

  await assertContractCase("ADR-416/FR-RUNTIME-002/005: Codex and Claude hosts run only an installed executable, never a bundled copy", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-installed-cli-"));
    try {
      const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe");
      const codex = join(root, "codex.exe"), claude = join(root, "claude.exe");
      const adapters = ["codex-acp", "claude-agent-acp"].map((name) =>
        join(runtimeRoot, "node_modules", "@agentclientprotocol", name, "dist", "index.js"));
      await Promise.all([mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true }),
        ...adapters.map((adapter) => mkdir(resolve(adapter, ".."), { recursive: true }))]);
      await Promise.all([join(runtimeRoot, "orchestra-runtime-host", "index.js"), ...adapters, nodeExecutable, codex, claude]
        .map((file) => writeFile(file, "fixture")));
      const captures = [];
      const options = (agent, installed) => ({ dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable, agent, cwd: join(root, "task"),
        workspaceAccess: "readOnly", parentEnvironment: { PATH: "C:\\runtime", ORCHESTRA_CODEX_EXECUTABLE: "C:\\unreviewed\\codex.exe",
          CLAUDE_CODE_EXECUTABLE: "C:\\unreviewed\\claude.exe" }, ...installed,
        createClient(value) { captures.push(value); return { async request() { return { ready: true }; }, async *events() {}, async close() {} }; } });
      for (const [agent, installed, refusal] of [
        ["codex", {}, /codex requires one exact installed Codex executable/u],
        ["claude", {}, /claude requires one exact installed Claude Code executable/u],
        ["codex", { codexExecutable: "codex.exe" }, /codexExecutable requires an absolute Codex route/u],
        ["claude", { claudeCodeExecutable: "claude.exe" }, /claudeCodeExecutable requires an absolute Claude route/u],
        ["claude", { claudeCodeExecutable: claude, codexExecutable: codex }, /codex requires one exact installed Codex executable/u],
        ["codex", { codexExecutable: codex, claudeCodeExecutable: claude }, /claude requires one exact installed Claude Code executable/u],
        ["codex", { codexExecutable: codex, installedVersion: " " }, /installedVersion requires the exact observed installed CLI route/u],
        ["claude", { claudeCodeExecutable: claude, installedFingerprint: "unknown" }, /installedFingerprint requires the exact observed installed CLI route/u],
        ["claude", { claudeCodeExecutable: claude, installedConfigHome: root }, /installedConfigHome requires the exact observed Muse configuration home/u],
      ]) assert.throws(() => new ManagedAcpRuntimeHostSupervisor(options(agent, installed)), refusal, `${agent} ${JSON.stringify(installed)}`);
      await assert.rejects(new ManagedAcpRuntimeHostSupervisor(options("codex", { codexExecutable: join(root, "removed-codex.exe") })).start(),
        { code: "ENOENT" }, "a removed installed Codex fails before launch");
      assert.equal(captures.length, 0, "no host starts without its installed executable");
      for (const [agent, installed, expected] of [
        ["codex", { codexExecutable: codex, installedVersion: "codex-cli 0.167.0" },
          { ORCHESTRA_CODEX_EXECUTABLE: codex, ORCHESTRA_CODEX_EXECUTABLE_VERSION: "codex-cli 0.167.0", CLAUDE_CODE_EXECUTABLE: undefined }],
        ["claude", { claudeCodeExecutable: claude }, { ORCHESTRA_CODEX_EXECUTABLE: undefined, CLAUDE_CODE_EXECUTABLE: claude }],
      ]) {
        const lease = await new ManagedAcpRuntimeHostSupervisor(options(agent, installed)).start();
        const { environment } = captures.at(-1);
        for (const [name, value] of Object.entries(expected)) assert.equal(environment[name], value, `${agent}: ${name}`);
        await lease.close();
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("P8-121/FR-RUNTIME-002/005: Copilot receives only its exact observed native route", () => {
    const executable = "C:\\Tools\\GitHub Copilot\\copilot.exe";
    assert.deepEqual(
      managedAcpRuntimeEnvironment(
        {
          PATH: "C:\\runtime",
          GH_TOKEN: "must-not-reach-child",
          GITHUB_TOKEN: "must-not-reach-child",
          COPILOT_GITHUB_TOKEN: "must-not-reach-child",
        },
        false,
        { githubCopilotCli: { executable, version: "GitHub Copilot CLI 1.0.80" } },
      ),
      {
        PATH: "C:\\runtime",
        GITHUB_COPILOT_CLI_EXECUTABLE: executable,
        GITHUB_COPILOT_CLI_VERSION: "GitHub Copilot CLI 1.0.80",
        ORCHESTRA_INSTALLED_CLI_IDENTITY: JSON.stringify({ agent: "copilot", executable, version: "GitHub Copilot CLI 1.0.80", arguments: [] }),
      },
    );
  });

  await assertContractCase("ADR-399/FR-RUNTIME-005: retired Gemini CLI, Qwen Code and Grok Build cannot launch", () => {
    for (const agent of ["gemini", "qwen", "grok"]) {
      assert.throws(() => new ManagedAcpRuntimeHostSupervisor({
        dataRoot: resolve("test-data"), runtimeRoot: resolve("test-runtime"), nodeExecutable: resolve("test-node"),
        cwd: resolve("test-workspace"), parentEnvironment: {}, agent, workspaceAccess: "readOnly",
        externalAcpCli: { executable: resolve("test-node"), version: "0.40.0", arguments: ["--acp"] },
      }), /ACP_RUNTIME_AGENT_UNSUPPORTED/u, agent);
    }
  });
  await assertContractCase("ADR-327: a runtime starts with the human's limits, and the runtime keeps every value the service can send", async () => {
    const limits = new FakeAdjustableLimits({ fallback: DEFAULT_ADJUSTABLE_LIMITS, values: { shellCommandSeconds: 300, toolCallSeconds: 600,
      modelOutputTokens: 64_000, assumedContextWindowTokens: 128_000, imageGenerationSeconds: 200, gitOperationSeconds: 120,
      attachmentsPerMessage: 3, attachmentMegabytes: 2, promptAttachmentMegabytes: 20, repeatedReadsBeforeWarning: 9,
      runtimeStartSeconds: 300, runtimeStopSeconds: 60, modelIdleSeconds: 60, compactionSeconds: 120, overflowCompactionAttempts: 2, customRequestRetries: 4,
      backgroundCommandSeconds: 600, commandYieldSeconds: 2, commandOutputKib: 128, backgroundCommandCount: 2, commandSessionCount: 64,
      toolOpenMinutes: 90 } });
    const host = runtimeHostLimits(limits);
    assert.deepEqual(host, { ...RUNTIME_LIMIT_DEFAULTS, shellCommandMs: 300_000, toolCallMs: 600_000, modelOutputTokens: 64_000, assumedContextWindowTokens: 128_000,
      imageToolMs: 215_000, gitUpstreamToolMs: 150_000, runtimeStartMs: 300_000, runtimeStopMs: 60_000, modelIdleMs: 60_000, compactionMs: 120_000,
      overflowCompactionAttempts: 2, customRequestRetries: 4, backgroundCommandMs: 600_000, commandYieldMs: 2_000, commandOutputBytes: 128 * 1024,
      backgroundCommandCount: 2, commandSessionCount: 64, toolOpenMs: 5_400_000 }, "the image and Git tools wait longer than the service's own timeouts");
    const turn = acpTurnLimits(limits);
    assert.deepEqual(turn, { attachmentCount: 3, attachmentBytes: 2 * 1_048_576, attachmentTotalBytes: 20 * 1_048_576, repeatedReads: 9 });
    assert.deepEqual(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify(host) }), host);
    assert.deepEqual(turnLimits(turn), turn);
    // Defaults agree on both sides, and every in-range extreme survives the runtime's own bounds.
    assert.deepEqual(runtimeHostLimits(DEFAULT_ADJUSTABLE_LIMITS), RUNTIME_LIMIT_DEFAULTS);
    assert.deepEqual(acpTurnLimits(DEFAULT_ADJUSTABLE_LIMITS), TURN_LIMIT_DEFAULTS);
    for (const bound of ["minimum", "maximum"]) {
      const extreme = { value: (key) => ADJUSTABLE_LIMITS[key][bound] };
      assert.deepEqual(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify(runtimeHostLimits(extreme)) }), runtimeHostLimits(extreme), bound);
      assert.deepEqual(turnLimits(acpTurnLimits(extreme)), acpTurnLimits(extreme), bound);
    }
    assert.deepEqual(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: "{not json" }), RUNTIME_LIMIT_DEFAULTS);
    assert.deepEqual(runtimeLimits({ ORCHESTRA_RUNTIME_LIMITS: JSON.stringify({ shellCommandMs: 900_000, toolCallMs: "60000" }) }), RUNTIME_LIMIT_DEFAULTS);
    assert.deepEqual(turnLimits({ attachmentCount: 0, repeatedReads: 2.5 }), TURN_LIMIT_DEFAULTS);
    assert.deepEqual(turnLimits(undefined), TURN_LIMIT_DEFAULTS);

    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-limits-"));
    const runtimeRoot = join(root, "runtime");
    const nodeExecutable = join(root, "node.exe");
    let observedOptions;
    const adapterEntry = join(runtimeRoot, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
    try {
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
      await mkdir(resolve(adapterEntry, ".."), { recursive: true });
      await Promise.all([writeFile(nodeExecutable, "fixture", "utf8"), writeFile(join(runtimeRoot, "orchestra-runtime-host", "index.js"), "fixture", "utf8"),
        writeFile(adapterEntry, "fixture", "utf8")]);
      const lease = await new ManagedAcpRuntimeHostSupervisor({ dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable,
        parentEnvironment: { PATH: "C:\\runtime", ORCHESTRA_RUNTIME_LIMITS: "{\"shellCommandMs\":600000}" }, agent: "codex",
        codexExecutable: nodeExecutable, cwd: join(root, "workspace"), workspaceAccess: "readWrite", configuredModel: "gpt-5.6-sol", limits,
        createClient(options) {
          observedOptions = options;
          return { async request() { return { ready: true }; }, async *events() {}, async close() {} };
        },
      }).start();
      assert.deepEqual(JSON.parse(observedOptions.environment.ORCHESTRA_RUNTIME_LIMITS), host, "the service's limits replace any inherited value");
      await lease.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-121/FR-RUNTIME-001/002/005: Copilot is launched as the exact supervised ACP child", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-copilot-"));
    const runtimeRoot = join(root, "runtime");
    const nodeExecutable = join(root, "node.exe");
    const runtimeEntry = join(runtimeRoot, "orchestra-runtime-host", "index.js");
    const copilotExecutable = join(root, "copilot.exe");
    let observedOptions;
    try {
      await mkdir(resolve(runtimeEntry, ".."), { recursive: true });
      await Promise.all([
        writeFile(nodeExecutable, "fixture", "utf8"),
        writeFile(runtimeEntry, "fixture", "utf8"),
        writeFile(copilotExecutable, "fixture", "utf8"),
      ]);
      const lease = await new ManagedAcpRuntimeHostSupervisor({
        dataRoot: join(root, "attempt"),
        runtimeRoot,
        nodeExecutable,
        parentEnvironment: {
          PATH: "C:\\runtime",
          GH_TOKEN: "must-not-reach-child",
        },
        agent: "copilot",
        cwd: join(root, "workspace"),
        workspaceAccess: "readWrite",
        configuredModel: "gpt-5.4",
        reasoningEffort: "high",
        githubCopilotCli: {
          executable: copilotExecutable,
          version: "GitHub Copilot CLI 1.0.80",
        },

        /** Capture the admitted launch options and substitute a health-only runtime client. */
        createClient(options) {
          observedOptions = options;
          return {

            /** Accept only the supervisor health probe and report the fixture runtime ready. */
            async request(method) {
              assert.equal(method, "health");
              return { ready: true };
            },
            /** Produce no runtime events because this fixture tests launch configuration. */
            async *events() {},

            /** Complete the fake client cleanup; provider parity also counts each close. */
            async close() {},
          };
        },
      }).start();
      assert.equal(observedOptions.agent, "copilot");
      assert.equal(
        observedOptions.environment.GITHUB_COPILOT_CLI_EXECUTABLE,
        copilotExecutable,
      );
      assert.equal(observedOptions.environment.ORCHESTRA_ACP_MODEL, "gpt-5.4");
      assert.equal(
        observedOptions.environment.ORCHESTRA_ACP_REASONING_EFFORT,
        "high",
      );
      assert.equal(observedOptions.environment.COPILOT_AUTO_UPDATE, "false");
      assert.equal(observedOptions.environment.GH_TOKEN, undefined);
      await lease.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P8-34/FR-RUNTIME-002/005: Ollama ACP routes are exact and loopback-only", () => {
    const paths = {
      dataRoot: resolve("test-data"),
      runtimeRoot: resolve("test-runtime"),
      nodeExecutable: resolve("test-node"),
      cwd: resolve("test-workspace"),
    };
    assert.doesNotThrow(() => new ManagedAcpRuntimeHostSupervisor({
      ...paths, parentEnvironment: {}, agent: "ollama", workspaceAccess: "readOnly",
      configuredModel: "gpt-oss:120b-cloud",
      ollama: { modelId: "gpt-oss:120b-cloud", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: null },
    }));
    assert.doesNotThrow(
      () => new ManagedAcpRuntimeHostSupervisor({
        ...paths,
        parentEnvironment: {},
        agent: "ollama",
        workspaceAccess: "readOnly",
        ollama: {
          modelId: "qwen3.6:35b-a3b",
          baseUrl: "http://127.0.0.1:11434/v1",
          contextWindowTokens: 16_384,
        },
      }),
    );
    assert.throws(
      () => new ManagedAcpRuntimeHostSupervisor({
        ...paths,
        parentEnvironment: {},
        agent: "ollama",
        workspaceAccess: "readOnly",
        ollama: {
          modelId: "qwen3.6:35b-a3b",
          baseUrl: "http://192.168.1.4:11434/v1",
          contextWindowTokens: 16_384,
        },
      }),
      /loopback OpenAI v1/u,
    );
    assert.throws(
      () => new ManagedAcpRuntimeHostSupervisor({
        ...paths,
        parentEnvironment: {},
        agent: "codex",
        codexExecutable: resolve("test-codex"),
        workspaceAccess: "readOnly",
        ollama: {
          modelId: "qwen3.6:35b-a3b",
          baseUrl: "http://127.0.0.1:11434/v1",
          contextWindowTokens: 16_384,
        },
      }),
      /exact local model route/u,
    );
    assert.throws(
      () => new ManagedAcpRuntimeHostSupervisor({
        ...paths,
        parentEnvironment: {},
        agent: "ollama",
        workspaceAccess: "readOnly",
        ollama: {
          modelId: "qwen3.6:35b-a3b",
          baseUrl: "http://127.0.0.1:11434/v1",
          contextWindowTokens: 0,
        },
      }),
      /context window is invalid/u,
    );
    assert.throws(
      () => new ManagedAcpRuntimeHostSupervisor({
        ...paths,
        parentEnvironment: {},
        agent: "ollama",
        workspaceAccess: "readOnly",
        additionalWritableDirectories: [resolve("managed-output")],
        ollama: {
          modelId: "qwen3.6:35b-a3b",
          baseUrl: "http://127.0.0.1:11434/v1",
          contextWindowTokens: 16_384,
        },
      }),
      /require write access/u,
    );
  });

  await assertContractCase("P10RETIRELLAMA-01/FR-RUNTIME-005: retired managed llama.cpp cannot launch", () => {
    assert.throws(() => new ManagedAcpRuntimeHostSupervisor({
      dataRoot: resolve("test-data"), runtimeRoot: resolve("test-runtime"), nodeExecutable: resolve("test-node"),
      cwd: resolve("test-workspace"), parentEnvironment: {}, agent: "llamacpp", workspaceAccess: "readOnly",
    }), /ACP_RUNTIME_AGENT_UNSUPPORTED/);
  });

  await assertContractCase("ADR-237/FR-RUNTIME-004/005/007/008: every OpenCode provider shares host isolation, unknown context and cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-ollama-output-"));
    const runtimeRoot = join(root, "runtime");
    const nodeExecutable = join(root, "node.exe");
    const runtimeEntry = join(runtimeRoot, "orchestra-runtime-host", "index.js");
    const outputRoot = join(root, "project-output", "staging", "attempt-1");
    const reportRoot = join(root, "sealed-output");
    let observedOptions;
    try {
      const adapterFiles = [
        ...["@opencode/cli-windows-x64-baseline", "@opencode/cli-windows-arm64"].map(
          (name) => join(runtimeRoot, "node_modules", name, "bin", "opencode.exe"),
        ),
        ...[
          "@opencode/cli-darwin-x64-baseline",
          "@opencode/cli-darwin-arm64",
          "@opencode/cli-linux-x64-baseline",
          "@opencode/cli-linux-x64-baseline-musl",
          "@opencode/cli-linux-arm64",
          "@opencode/cli-linux-arm64-musl",
        ].map((name) => join(runtimeRoot, "node_modules", name, "bin", "opencode")),
      ];
      await Promise.all([
        mkdir(resolve(runtimeEntry, ".."), { recursive: true }),
        mkdir(outputRoot, { recursive: true }),
        mkdir(reportRoot, { recursive: true }),
        ...adapterFiles.map((file) => mkdir(resolve(file, ".."), { recursive: true })),
      ]);
      await Promise.all([
        writeFile(nodeExecutable, "fixture", "utf8"),
        writeFile(runtimeEntry, "fixture", "utf8"),
        ...adapterFiles.map((file) => writeFile(file, "fixture", "utf8")),
      ]);
      for (const [provider, property] of Object.entries({ ollama: "ollama", nvidia: "nvidiaKimi", openrouter: "openRouter", custom: "customModel" })) {
        let closes = 0;
        const lease = await new ManagedAcpRuntimeHostSupervisor({
          dataRoot: join(root, "attempt"),
          runtimeRoot,
          nodeExecutable,
          parentEnvironment: { PATH: "C:\\runtime" },
          agent: provider,
          cwd: join(root, "workspace"),
          workspaceAccess: "readWrite",
          additionalWritableDirectories: [outputRoot],
          additionalReadableDirectories: [reportRoot],
          // ADR-346: the project's blocked servers reach the host; an empty list sets nothing.
          ...(provider === "ollama" ? { blockedMcpServers: ["github", "notion"] } : provider === "custom" ? { blockedMcpServers: [] } : {}),
          configuredModel: "gpt-oss:120b-cloud",
          [property]: {
            modelId: "gpt-oss:120b-cloud",
            baseUrl: "http://127.0.0.1:11434/v1",
            contextWindowTokens: null,
            ...(provider === "custom" ? { reasoningField: "reasoning_content" } : {}),
            ...(["custom", "openrouter", "nvidia"].includes(provider) ? { routeToken: "provider-adapter-00000000-0000-4000-8000-000000000001" } : {}),
          },

          /** Capture the admitted launch options and substitute a health-only runtime client. */
          createClient(options) {
            observedOptions = options;
            return {

              /** Accept only the supervisor health probe and report the fixture runtime ready. */
              async request(method) {
                assert.equal(method, "health");
                return { ready: true };
              },
              /** Produce no runtime events because this fixture tests launch configuration. */
              async *events() {},

              /** Complete the fake client cleanup; provider parity also counts each close. */
              async close() { closes++; },
            };
          },
        }).start();
        assert.deepEqual(
          JSON.parse(
            observedOptions.environment
              .ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES,
          ),
          [await realpath(outputRoot)],
        );
        assert.deepEqual(JSON.parse(observedOptions.environment.ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES),
          [await realpath(reportRoot)], "sealed Output is readable without widening the write roots");
        assert.equal(observedOptions.environment.OPENAI_API_KEY, undefined);
        assert.equal(observedOptions.environment.ORCHESTRA_ACP_BLOCKED_MCP_SERVERS,
          provider === "ollama" ? JSON.stringify(["github", "notion"]) : undefined, `${provider}: blocked servers`);
        assert.equal(observedOptions.environment[`ORCHESTRA_${provider.toUpperCase()}_MODEL`], "gpt-oss:120b-cloud");
        assert.equal(observedOptions.environment.ORCHESTRA_ACP_MODEL, "gpt-oss:120b-cloud");
        assert.equal(observedOptions.environment[`ORCHESTRA_${provider.toUpperCase()}_REASONING_FIELD`],
          provider === "custom" ? "reasoning_content" : undefined, "exact compatibility metadata reaches only its selected route");
        const skillPaths = JSON.parse(observedOptions.environment.ORCHESTRA_ACP_SKILL_PATHS);
        assert.ok(skillPaths.includes(join(observedOptions.cwd, ".agents", "skills", "windows-mcp")));
        assert.ok(skillPaths.every(p => p.startsWith(join(observedOptions.cwd, ".agents", "skills"))));
        assert.equal(observedOptions.environment[`ORCHESTRA_${provider.toUpperCase()}_CONTEXT_TOKENS`], "");
        assert.equal(observedOptions.environment.XDG_DATA_HOME, join(root, "attempt", "opencode", "data"));
        await lease.close();
        assert.equal(closes, 1);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("P10TRACEFIX-01/NFR-SUP-001: client construction failure records the ACP startup boundary", async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-managed-start-failure-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const runtimeRoot = join(root, "runtime");
    const nodeExecutable = join(root, "node.exe");
    const runtimeEntry = join(runtimeRoot, "orchestra-runtime-host", "index.js");
    const adapterEntry = join(runtimeRoot, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js");
    await mkdir(resolve(runtimeEntry, ".."), { recursive: true });
    await mkdir(resolve(adapterEntry, ".."), { recursive: true });
    await Promise.all([writeFile(nodeExecutable, "fixture"), writeFile(runtimeEntry, "fixture"), writeFile(adapterEntry, "fixture")]);
    const events = [];
    const supervisor = new ManagedAcpRuntimeHostSupervisor({
      dataRoot: join(root, "attempt"), runtimeRoot, nodeExecutable,
      parentEnvironment: { PATH: "C:\\runtime" }, agent: "codex", codexExecutable: nodeExecutable, cwd: join(root, "workspace"), workspaceAccess: "readWrite",
      diagnostics: { async record(event) { events.push(event); return { diagnosticId: "diagnostic:start-failure" }; } },
      createClient() { throw new Error("fixture client construction failed"); },
    });
    await assert.rejects(supervisor.start(), /fixture client construction failed/u);
    assert.equal(events.at(-1).code, "ACP_RUNTIME_HOST_START_FAILED");
    assert.equal(events.at(-1).reasonCode, "ACP_RUNTIME_PROTOCOL_NOT_READY");
    assert.equal(events.at(-1).outcome, "failed");
  });
}

/** P10CHECKOUTGC-02: arbitrary environment strings cannot confer scratch access. */
export async function verifyTaskScratchForwardingContract() {
  await assertContractCase("P10CHECKOUTGC-02/NFR-SEC-001: the native scratch hint crosses only its exact existing writable grant", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orchestra-scratch-forwarding-")));
    try {
      const runtimeRoot = join(root, "runtime"), nodeExecutable = join(root, "node.exe"), adapter = managedOpenCodeAdapterEntry(runtimeRoot);
      const workspace = join(root, "workspace"), scratch = join(root, "scratch");
      await mkdir(join(runtimeRoot, "orchestra-runtime-host"), { recursive: true });
      await mkdir(resolve(adapter, ".."), { recursive: true });
      await mkdir(workspace); await mkdir(scratch);
      await Promise.all([writeFile(join(runtimeRoot, "orchestra-runtime-host", "index.js"), "fixture"),
        writeFile(adapter, "fixture"), writeFile(nodeExecutable, "fixture")]);
      const captures = [], diagnostics = [];
      for (const mode of ["admitted", "outside", "readOnly", "missing"]) {
        const lease = await new ManagedAcpRuntimeHostSupervisor({ dataRoot: join(root, "attempt-" + mode), runtimeRoot, nodeExecutable,
          agent: "ollama", cwd: workspace, workspaceAccess: mode === "readOnly" ? "readOnly" : "readWrite",
          ollama: { modelId: "fixture:latest", baseUrl: "http://127.0.0.1:11434/v1", contextWindowTokens: 32_768 },
          parentEnvironment: { TEMP: "existing-temp", TMP: "existing-tmp", ORCHESTRA_TASK_SCRATCH_DIRECTORY: mode === "missing" ? join(root, "absent") : scratch },
          additionalWritableDirectories: mode === "admitted" ? [scratch] : [],
          diagnostics: { async record(value) { diagnostics.push(value); } },
          createClient(value) { captures.push(value); return { async request() { return { ready: true }; }, async *events() {}, async close() {} }; },
        }).start();
        await lease.close();
        const environment = captures.at(-1).environment;
        assert.equal(environment.ORCHESTRA_TASK_SCRATCH_DIRECTORY, mode === "admitted" ? scratch : undefined);
        assert.equal(environment.TEMP, "existing-temp", "Windows temp mapping belongs to the native boundary");
        assert.equal(environment.TMP, "existing-tmp");
      }
      assert.equal(captures.length, 4, "unusable scratch never prevents model host admission");
      assert.equal(diagnostics.filter(value => value.code === "TASK_SCRATCH_DIRECTORY_DEFERRED").length, 2);
      assert.equal(managedAcpRuntimeEnvironment({ ORCHESTRA_TASK_SCRATCH_DIRECTORY: scratch }).ORCHESTRA_TASK_SCRATCH_DIRECTORY, undefined);
      assert.doesNotMatch(JSON.stringify(diagnostics), /existing-temp|existing-tmp|scratch-forwarding-/u);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
