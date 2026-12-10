// P10STRUCTURE-01/ADR-257: every admitted ACP adapter declares its MCP scope and usage source, and every shimmed profile
// passes the same conformance cases: unrelated traffic is untouched, MCP scope holds, and usage is reported once in one shape.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ACP_ADAPTER_CONTRACTS, ACP_ADAPTER_PROFILES, adapterContractViolations } from "../../integrations/acp/runtime-host/acp-adapter-profiles.js";
import { OPEN_CODE_PROVIDERS } from "../../integrations/acp/runtime-host/open-code-providers.js";
import { patchAcpxNativeSteering } from "../../service/scripts/patch-acpx-native-steering.mjs";
import { patchAcpxProviderConnection } from "../../service/scripts/patch-acpx-provider-connection.mjs";

const rpc = (value) => JSON.stringify({ jsonrpc: "2.0", ...value });
const SHARED_USAGE_FIELDS = new Set(["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"]);
const MCP_SCOPES = new Set(["acpCatalogOnly", "startupConfigOnly", "adapterDefined"]);
const USAGE_SOURCES = new Set(["promptResult", "appServerTotals", "sessionCumulative", "providerProxy"]);

/** The host's admitted adapters, as index.js declares them: shimmed codex, claude, copilot and muse, and OpenCode routes. */
const HOST_ADAPTERS = {
  codex: { shim: "codex" }, claude: { shim: "claude" }, copilot: { shim: "copilot" }, muse: { shim: "muse" },
  ...Object.fromEntries(Object.keys(OPEN_CODE_PROVIDERS).map((provider) => [provider, { shim: "opencode" }])),
};

test("ADR-257: every admitted adapter has a valid declared contract and the host enforces it at startup", async () => {
  for (const [agent, contract] of Object.entries(ACP_ADAPTER_CONTRACTS)) {
    assert.ok(MCP_SCOPES.has(contract.mcpScope), `${agent} mcpScope`);
    assert.ok(USAGE_SOURCES.has(contract.usageSource), `${agent} usageSource`);
    assert.equal(typeof contract.shim, "string", `${agent}: usage and lifecycle shims are declared explicitly`);
  }
  assert.deepEqual(adapterContractViolations(HOST_ADAPTERS), []);
  assert.deepEqual(adapterContractViolations({ ...HOST_ADAPTERS, newcomer: {} }), ["newcomer: no declared contract"]);
  assert.deepEqual(adapterContractViolations({ ...HOST_ADAPTERS, claude: {} }), ["claude: shim undefined does not match claude"]);
  const { copilot: _copilot, ...withoutCopilot } = HOST_ADAPTERS;
  assert.deepEqual(adapterContractViolations(withoutCopilot), ["copilot: declared but not admitted"]);

  const host = await readFile(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8");
  const check = host.indexOf("adapterContractViolations(ADAPTERS)");
  assert.ok(check > 0 && check < host.indexOf("const adapter = ADAPTERS[agent];"), "the host refuses to start before admitting an agent under a broken contract");
  for (const [agent, { shim }] of Object.entries(HOST_ADAPTERS)) {
    if (Object.hasOwn(OPEN_CODE_PROVIDERS, agent)) {
      assert.match(host, /launchWithNode: false,[^}]*shim: "opencode"/u, `index.js ${agent} shared shim`);
    } else if (shim !== undefined) assert.match(host, new RegExp(`${agent}: \\{[^}]*shim: "${shim}"`, "u"), `index.js ${agent} shim`);
  }
});

test("ADR-410/FR-TOOL-004: Copilot and every OpenCode route keep the agent's own MCP servers beside Orchestra's catalog", () => {
  for (const agent of ["copilot", ...Object.keys(OPEN_CODE_PROVIDERS)]) {
    assert.equal(ACP_ADAPTER_CONTRACTS[agent].mcpScope, "adapterDefined", `${agent} uses its own servers`);
  }
  assert.equal(ACP_ADAPTER_PROFILES.copilot.mcpScope, "adapterDefined");
  assert.equal(Object.values(ACP_ADAPTER_CONTRACTS).some(({ mcpScope }) => mcpScope === "startupConfigOnly"), false,
    "no admitted adapter is held to Orchestra's startup catalog any longer");
});

/** Each shimmed profile with a harness that feeds it one turn and reports what it measured. */
const HARNESSES = {
  opencode: async () => ({
    stream: ACP_ADAPTER_PROFILES.opencode.stream(),
    /** Provider responses own token accounting; native ACP context and costs remain visible without a second count. */
    async turn(stream, id) {
      stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
      const live = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId: "s", update: {
        sessionUpdate: "usage_update", used: 100, size: 1000, cost: { amount: 0.5, currency: "USD" },
        _meta: { usage: { inputTokens: 999, outputTokens: 999 }, retained: true } } } }));
      assert.deepEqual(JSON.parse(live[0]).params.update, { sessionUpdate: "usage_update", used: 100, size: 1000,
        cost: { amount: 0.5, currency: "USD" }, _meta: { retained: true } });
      return [...live, ...stream.fromAdapter(rpc({ id, result: { stopReason: "end_turn",
        usage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 30 } } }))];
    },
    expectedTokens: 0,
    cleanup: async () => {},
  }),
  muse: async () => ({
    stream: ACP_ADAPTER_PROFILES.muse.stream(),
    /** Muse input includes both cache buckets: 90 - 30 - 10 plus 20 output = 70. */
    async turn(stream, id) {
      stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
      return stream.fromAdapter(rpc({ id, result: { stopReason: "end_turn",
        usage: { inputTokens: 90, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 10 } } }));
    },
    expectedTokens: 70,
    cleanup: async () => {},
  }),
  claude: async () => ({
    stream: ACP_ADAPTER_PROFILES.claude.stream(),
    /** One turn whose result reports 70 tokens. */
    async turn(stream, id) {
      stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
      return stream.fromAdapter(rpc({ id, result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 20 } } }));
    },
    expectedTokens: 70,
    cleanup: async () => {},
  }),
  copilot: async () => ({
    stream: ACP_ADAPTER_PROFILES.copilot.stream(),
    /** One turn whose result reports 90 input tokens, 30 of them cache reads, and 20 output: 80 counted (ADR-384). */
    async turn(stream, id) {
      stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
      // Counts in Copilot's own usage_update would be counted a second time.
      const live = stream.fromAdapter(rpc({ method: "session/update", params: { sessionId: "s", update: {
        sessionUpdate: "usage_update", used: 100, size: 1000, _meta: { usage: { inputTokens: 999, outputTokens: 999 } } } } }));
      return [...live, ...stream.fromAdapter(rpc({ id, result: { stopReason: "end_turn",
        usage: { totalTokens: 110, inputTokens: 90, outputTokens: 20, cachedReadTokens: 30 } } }))];
    },
    expectedTokens: 80,
    cleanup: async () => {},
  }),
  codex: async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-conformance-"));
    const usageFile = join(root, "adapter-usage.json");
    const totals = (input, output) => ({ inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 });
    let total = { input: 0, output: 0 };
    /** The app-server reports two model requests in the turn, then the turn ends. */
    const request = async (input, output) => {
      total = { input: total.input + input, output: total.output + output };
      await writeFile(usageFile, JSON.stringify({ version: 1, threads: { s: { total: totals(total.input, total.output), last: totals(input, output) } } }));
    };
    return {
      stream: ACP_ADAPTER_PROFILES.codex.stream({ usageFile }),
      async turn(stream, id) {
        stream.toAdapter(rpc({ id, method: "session/prompt", params: { sessionId: "s", prompt: [] } }));
        const update = rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "usage_update", used: 100, size: 1000 } } });
        await request(30, 10);
        const first = stream.fromAdapter(update);
        await request(20, 10);
        return [...first, ...stream.fromAdapter(rpc({ id, result: { stopReason: "end_turn" } }))];
      },
      expectedTokens: 70,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  },
};

/** Sum the shared usage fields across every usage_update in the forwarded lines. */
function reportedTokens(lines) {
  let sum = 0;
  for (const line of lines) {
    const message = JSON.parse(line);
    const usage = message.params?.update?.sessionUpdate === "usage_update" ? message.params.update._meta?.usage : undefined;
    if (usage === undefined) continue;
    for (const [field, value] of Object.entries(usage)) {
      assert.ok(SHARED_USAGE_FIELDS.has(field), `usage field ${field} is in the shared shape`);
      assert.ok(Number.isSafeInteger(value) && value >= 0, `${field} is a count`);
    }
    sum += (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return sum;
}

for (const [name, harness] of Object.entries(HARNESSES)) {
  test(`ADR-257: the ${name} profile passes adapter conformance`, async () => {
    assert.ok(ACP_ADAPTER_PROFILES[name], `${name} has a profile`);
    const fixture = await harness();
    try {
      const { stream } = fixture;
      // Unrelated traffic is forwarded byte for byte in both directions.
      for (const line of ["not json", "{\"jsonrpc\":\"2.0\",  \"method\":\"x\"}", rpc({ id: 99, result: { ok: true } }),
        rpc({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } } })]) {
        assert.deepEqual(stream.fromAdapter(line), [line], `${name} forwards adapter line`);
      }
      for (const line of ["not json", rpc({ id: 5, method: "fs/read_text_file", params: { path: "/w/a" } })]) {
        assert.equal(stream.toAdapter(line), line, `${name} forwards client line`);
      }
      // MCP scope: the ACP catalog reaches the adapter unchanged; an adapterDefined Claude session adds its own
      // servers rather than being held to the catalog (ADR-342).
      const catalog = [{ type: "http", name: "orchestra", url: "http://127.0.0.1:1/mcp", headers: [] }];
      for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
        const sent = JSON.parse(stream.toAdapter(rpc({ id: 1, method, params: { sessionId: "s", cwd: "/w", mcpServers: catalog } })));
        assert.deepEqual(sent.params.mcpServers, catalog, `${name} ${method} keeps the ACP catalog`);
        if (name === "claude") assert.equal(sent.params._meta.claudeCode.options.strictMcpConfig, undefined);
      }
      // Usage is reported once per measured token, in the shared shape, before the turn's result.
      const lines = await fixture.turn(stream, 42);
      assert.equal(reportedTokens(lines), fixture.expectedTokens, `${name} reports each token once`);
      assert.equal(JSON.parse(lines.at(-1)).id, 42, `${name} forwards the prompt result last`);
      assert.equal(reportedTokens(stream.fromAdapter(rpc({ id: 42, result: { stopReason: "end_turn", usage: { inputTokens: 1 } } }))), 0,
        `${name} never reports a finished turn twice`);
    } finally {
      await fixture.cleanup();
    }
  });
}

test("ADR-257: every shimmed contract has a conformance harness", () => {
  const shims = Object.values(ACP_ADAPTER_CONTRACTS).flatMap(({ shim }) => shim === undefined ? [] : [shim]);
  assert.deepEqual([...new Set(shims)].sort(), Object.keys(HARNESSES).sort());
  assert.deepEqual(Object.keys(ACP_ADAPTER_PROFILES).sort(), Object.keys(HARNESSES).sort());
});

/** Inspect installed pinned bytes only. These tests never construct a native
 * provider or run the ACP entrypoint; all transport effects are injected. */
async function pinnedSteeringSources() {
  const root = new URL("../../integrations/acp/managed-runtime/node_modules/acpx/", import.meta.url);
  const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  const source = { runtimeSource: await readFile(new URL("dist/runtime.js", root), "utf8"),
    clientSource: await readFile(new URL("dist/live-checkpoint-BSIrfgVo.js", root), "utf8") };
  return { source, patched: patchAcpxNativeSteering(source, version) };
}

test("FR-RUNTIME-003/005: the native transport overlay binds full pinned bytes and remains in the manifest digest", async () => {
  const { source, patched } = await pinnedSteeringSources();
  assert.deepEqual(patchAcpxNativeSteering(patched, "0.13.1"), patched);
  assert.throws(() => patchAcpxNativeSteering(source, "0.13.2"), /VERSION_UNSUPPORTED/u);
  for (const key of ["runtimeSource", "clientSource"]) {
    assert.throws(() => patchAcpxNativeSteering({ ...source, [key]: source[key] + "\n" }, "0.13.1"), /SOURCE_MISMATCH/u);
  }
  const partial = { ...patched, runtimeSource: patched.runtimeSource.replace("\t\t\tnativeSteeringFeatures: () => turn.client.nativeSteeringFeatures(),\n", "") };
  assert.throws(() => patchAcpxNativeSteering(partial, "0.13.1"), /SOURCE_MISMATCH/u);
  const combined = patchAcpxProviderConnection(patched.runtimeSource, "0.13.1");
  assert.match(combined, /orchestraProviderConnectionEvent/u);
  assert.match(combined, /getNativeSteeringFeatures/u);
  const preparation = await readFile(new URL("../../service/scripts/prepare-managed-acp-runtime.mjs", import.meta.url), "utf8");
  assert.match(preparation, /join\(import.meta.dirname, "patch-acpx-native-steering.mjs"\)/u);
  assert.ok(preparation.indexOf("await stageAcpxNativeSteeringPatch(runtimeStage)") < preparation.indexOf("await stageAcpxProviderConnectionPatch(runtimeStage)"));
});

/** Execute the actual patched client methods with a scripted public ACP SDK
 * connection. Exact activePrompt identity is rechecked at request submission. */
async function nativeClientFixture() {
  const { patched } = await pinnedSteeringSources();
  const methods = patched.clientSource.slice(patched.clientSource.indexOf("\tnativeSteeringFeatures() {"), patched.clientSource.indexOf("\tasync setSessionMode(sessionId, modeId) {"));
  const Client = new Function("withTimeout", `return class { ${methods} };`)(async promise => promise);
  const client = new Client();
  client.initResult = { agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.81.2" }, _meta: { steering: { supported: true } } };
  client.activePrompt = { sessionId: "retained" }; client.cancellingSessionIds = new Set();
  client.options = { timeoutMs: 90000 }; client.normalizePromptForAgent = prompt => prompt;
  const calls = []; let outcome = { outcome: "injected" };
  client.getConnection = () => ({ extMethod: async (method, params) => { calls.push({ method, params }); return outcome; } });
  client.runConnectionRequest = async run => { await Promise.resolve(); return run(); };
  return { client, calls, setOutcome: value => { outcome = value; }, patched };
}

test("FR-RUNTIME-005/008: Claude injection uses its public extension on the same prompt and forbids detached fallback", async () => {
  const f = await nativeClientFixture(); const active = f.client.activePrompt;
  const prompt = [{ type: "text", text: "fixture correction" }];
  assert.deepEqual(f.client.nativeSteeringFeatures(), { nativeSteering: true });
  assert.deepEqual(await f.client.steerActivePrompt("retained", prompt), { outcome: "injected" });
  assert.equal(f.client.activePrompt, active, "steering creates no new active prompt");
  assert.deepEqual(f.calls, [{ method: "_session/steering", params: { sessionId: "retained", prompt,
    _meta: { steering: { idleBehavior: "promptRequired" } } } }]);
  f.setOutcome({ outcome: "promptRequired", reason: "noRunningTurn" });
  assert.deepEqual(await f.client.steerActivePrompt("retained", prompt), { outcome: "promptRequired", reason: "noRunningTurn" });
  for (const response of [{ outcome: "startedNewTurn" }, {}, { outcome: "promptRequired", reason: "anotherReason" }]) {
    f.setOutcome(response);
    await assert.rejects(f.client.steerActivePrompt("retained", prompt), { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" });
  }
  f.client.getConnection = () => ({ extMethod: async () => { throw new Error("secret provider text"); } });
  await assert.rejects(f.client.steerActivePrompt("retained", prompt), error => error.code === "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN" && !error.message.includes("secret"));
});

test("FR-RUNTIME-005/009: only negotiated pinned Claude may steer, and cancelled or replaced prompt ownership cannot inject", async () => {
  const f = await nativeClientFixture(); const prompt = [{ type: "text", text: "fixture" }];
  for (const identity of [
    { name: "@agentclientprotocol/codex-acp", version: "1.13.1" },
    { name: "@agentclientprotocol/claude-agent-acp", version: "0.81.3" },
    { name: "opencode", version: "2.0.30" },
  ]) {
    f.client.initResult.agentInfo = identity;
    assert.equal(f.client.nativeSteeringFeatures().nativeSteering, false);
    assert.equal((await f.client.steerActivePrompt("retained", prompt)).outcome, "promptRequired");
  }
  f.client.initResult.agentInfo = { name: "@agentclientprotocol/claude-agent-acp", version: "0.81.2" };
  f.client.initResult._meta.steering.supported = "true";
  assert.equal(f.client.nativeSteeringFeatures().nativeSteering, false);
  f.client.initResult._meta.steering.supported = true;
  f.client.cancellingSessionIds.add("retained");
  assert.equal((await f.client.steerActivePrompt("retained", prompt)).outcome, "promptRequired");
  f.client.cancellingSessionIds.clear();
  const decision = f.client.steerActivePrompt("retained", prompt);
  f.client.activePrompt = { sessionId: "retained" };
  assert.equal((await decision).outcome, "promptRequired", "same session is insufficient; the exact captured prompt must still own it");
  assert.equal(f.calls.length, 0);
});

test("P10MUSE-01/FR-RUNTIME-009: negotiated Muse steering keeps exact-turn and cancellation fences", async () => {
  const f = await nativeClientFixture();
  const prompt = [{type:"text",text:"fixture correction"}];
  f.client.initResult.agentInfo = {name:"muse-acp",version:"0.12.1"};
  assert.equal(f.client.nativeSteeringFeatures().nativeSteering,true);
  assert.deepEqual(await f.client.steerActivePrompt("retained",prompt),{outcome:"injected"});
  f.setOutcome({outcome:"promptRequired",reason:"noRunningTurn"});
  assert.deepEqual(await f.client.steerActivePrompt("retained",prompt),{outcome:"promptRequired",reason:"noRunningTurn"});
  f.client.initResult.agentInfo.version = "0.12.2";
  assert.equal(f.client.nativeSteeringFeatures().nativeSteering,false);
  f.client.initResult.agentInfo.version = "0.12.1";
  f.client.initResult._meta.steering.supported = false;
  assert.equal(f.client.nativeSteeringFeatures().nativeSteering,false);
  f.client.initResult._meta.steering.supported = true;
  f.client.cancellingSessionIds.add("retained");
  assert.deepEqual(await f.client.steerActivePrompt("retained",prompt),{outcome:"promptRequired",reason:"noRunningTurn"});
  f.client.cancellingSessionIds.clear();
  const pending = f.client.steerActivePrompt("retained",prompt);
  f.client.activePrompt = {sessionId:"retained"};
  assert.deepEqual(await pending,{outcome:"promptRequired",reason:"noRunningTurn"});
  assert.equal(f.calls.length,2);
});

test("FR-RUNTIME-005: captured turn/controller steering cannot switch to the manager's latest controller", async () => {
  const f = await nativeClientFixture();
  const source = f.patched.runtimeSource;
  const methods = source.slice(source.indexOf("\tbuildRuntimeTurnController(task, turn) {"), source.indexOf("\tasync waitForRuntimeControlSession(task, turn) {"));
  const Manager = new Function("toPromptInput", `return class { ${methods} };`)(text => [{ type: "text", text }]);
  const manager = new Manager(); manager.activeControllers = new Map();
  const task = { state: { turnActive: true, pendingCancel: false } };
  const turn = { record: { acpxRecordId: "record" }, client: f.client, activeSessionId: "retained" };
  const controller = manager.buildRuntimeTurnController(task, turn);
  task.state.activeController = controller; manager.activeControllers.set("record", controller);
  assert.equal((await controller.steer({ text: "first" })).outcome, "injected");
  manager.activeControllers.set("record", { steer: () => { throw new Error("wrong controller"); } });
  assert.equal((await controller.steer({ text: "late" })).outcome, "promptRequired");
  assert.equal(f.calls.length, 1);
  manager.activeControllers.set("record", controller); task.state.pendingCancel = true;
  assert.equal((await controller.steer({ text: "cancelled" })).outcome, "promptRequired");
  assert.equal(f.calls.length, 1);
});

test("FR-RUNTIME-008/009: the host preserves the nonretryable unknown-steering fence across its private envelope", async () => {
  const source = await readFile(new URL("../../integrations/acp/runtime-host/index.js", import.meta.url), "utf8");
  const errorCodeSource = source.slice(source.indexOf("function errorCode(error) {"), source.indexOf("/** Classify causes"));
  const retryStart = source.indexOf("function isRetryable(error) {");
  const retrySource = source.slice(retryStart, source.indexOf("\n}", retryStart) + 2);
  const classify = new Function("normalizedFailureCode", `const isText=value=>typeof value==='string'&&value.length>0;
    ${errorCodeSource} ${retrySource}; return error=>({code:errorCode(error),retryable:isRetryable(error)});`)(() => "ACP_RUNTIME_FAILURE");
  assert.deepEqual(classify({ code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN", message: "private canary" }),
    { code: "ACP_RUNTIME_STEER_OUTCOME_UNCERTAIN", retryable: false });
});
