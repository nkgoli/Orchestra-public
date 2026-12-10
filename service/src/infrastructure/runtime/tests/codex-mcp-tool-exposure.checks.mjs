/** Codex-facing MCP inventory regression: model names, readiness diagnostics and an authorized DisplayInventory call. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execPath } from "node:process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js";
import { Server } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "../../../../../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js";
import { startRuntimeMcp, assertMcpToolExposure, codexMcpToolName } from "../../../../../integrations/acp/runtime-host/runtime-http-mcp.js";
import { createAcpRuntime, createAgentRegistry, createRuntimeStore } from "../../../../../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js";
import { applyAndVerifySessionPreferences, codexAdapterConfiguration } from "../../../../../integrations/acp/runtime-host/session-preferences.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercise a fresh bundled-only catalog through the same HTTP descriptor path passed to Codex ACP. */
export async function verifyContract() {
  await assertContractCase("REQ-1/MANAGER-AC-1/2/3: Codex MCP schemas are named, counted and callable", async () => {
    const token = "fixture-attempt-token";
    const calls = [];
    let runtimeSession;
    const bridge = createServer(async (request, response) => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401);
        response.end();
        return;
      }
      if (request.url === "/agent/v1/mcp/configuration" && request.method === "GET") {
        runtimeSession = request.headers["x-orchestra-mcp-runtime-session"];
        assert.match(runtimeSession, /^[a-f0-9]{32}$/u);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ version: 1, connections: [{ name: "mcp_bundled_windows_mcp", path: "/agent/v1/mcp/bundled:windows-mcp" }] }));
        return;
      }
      if (request.url === "/agent/v1/mcp/configuration" && request.method === "DELETE") {
        assert.equal(request.headers["x-orchestra-mcp-runtime-session"], runtimeSession);
        response.end(JSON.stringify({ closed: true }));
        return;
      }
      if (request.url !== "/agent/v1/mcp/bundled:windows-mcp") {
        response.writeHead(404);
        response.end();
        return;
      }
      assert.equal(request.headers["x-orchestra-mcp-runtime-session"], runtimeSession);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
      if (body?.method === "notifications/initialized" || body?.method === "notifications/cancelled") {
        response.writeHead(202);
        response.end();
        return;
      }
      const server = new Server(
        { name: "Windows-MCP", version: "fixture" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
        { name: "DisplayInventory", description: "List displays", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
        { name: "Snapshot", description: "Capture snapshot", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
      ] }));
      server.setRequestHandler(CallToolRequestSchema, async (input) => {
        calls.push(input.params.name);
        return { content: [{ type: "text", text: JSON.stringify({ displays: ["fixture"] }) }] };
      });
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    });
    await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;
    let runtimeMcp;
    try {
      runtimeMcp = await startRuntimeMcp({
        runtimeRoot: fileURLToPath(new URL("../../../../../integrations/acp/managed-runtime", import.meta.url)),
        environment: {
          ORCHESTRA_AGENT_BRIDGE_URL: bridgeUrl,
          ORCHESTRA_AGENT_BRIDGE_TOKEN: token,
          ORCHESTRA_AGENT_BRIDGE_ROLE: "consultant",
        },
      });
      assert.equal(runtimeMcp.summary.find(({ name }) => name === "mcp_bundled_windows_mcp").state, "discovering",
        "bundled discovery warms up beside ACP instead of gating startup");
      const summary = (await runtimeMcp.discovery).find(({ name }) => name === "mcp_bundled_windows_mcp");
      assert.equal(summary.state, "available");
      assert.ok(summary);
      assert.deepEqual(summary.discoveredToolNames, ["DisplayInventory", "Snapshot"]);
      assert.deepEqual(summary.exposedToolNames, [
        "mcp__mcp_bundled_windows_mcp__DisplayInventory",
        "mcp__mcp_bundled_windows_mcp__Snapshot",
      ]);
      assert.equal(summary.discoveredToolCount, 2);
      assert.equal(summary.exposedToolCount, 2);
      assert.equal(codexMcpToolName("mcp_bundled_windows_mcp", "DisplayInventory"), summary.exposedToolNames[0]);
      assert.throws(() => assertMcpToolExposure({ discoveredToolCount: 2, exposedToolCount: 0 }), /MCP_TOOLS_NOT_EXPOSED/);

      const descriptor = runtimeMcp.servers.find(({ name }) => name === "mcp_bundled_windows_mcp");
      assert.notEqual(new URL(descriptor.url).port, new URL(bridgeUrl).port, "ACP receives a host-local relay, not the privileged bridge endpoint");
      assert.deepEqual(descriptor.headers.map(({ name }) => name.toLowerCase()), ["authorization"], "ACP never receives the bridge runtime-session header");
      const client = new Client({ name: "codex-native-regression", version: "1" }, { capabilities: {} });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(descriptor.url), {
          requestInit: { headers: Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value])) },
        }));
        const result = await client.callTool({ name: "DisplayInventory", arguments: {} });
        assert.equal(result.isError, undefined);
        assert.deepEqual(JSON.parse(result.content[0].text), { displays: ["fixture"] });
      } finally {
        await client.close();
      }
      assert.deepEqual(calls, ["DisplayInventory"]);

      // Exercise the actual codex-acp adapter with a provider-free app-server
      // fixture. The fixture records session/new's mcp_servers config, while
      // the HTTP call above proves the registered descriptor remains callable.
      const fixtureRoot = await mkdtemp(join(tmpdir(), "orchestra-codex-mcp-adapter-"));
      const capturePath = join(fixtureRoot, "session-config.json");
      const sessionModelsUrl = new URL("../../../../../integrations/acp/runtime-host/codex-session-models.js", import.meta.url).href;
      const appServerPath = join(fixtureRoot, "fixture-codex.mjs");
      // codex-acp spawns CODEX_PATH through the shell on Windows and directly elsewhere.
      const wrapperPath = join(fixtureRoot, process.platform === "win32" ? "fixture-codex.cmd" : "fixture-codex.sh");
      await writeFile(appServerPath, `import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { codexSessionModels } from ${JSON.stringify(sessionModelsUrl)};
const models = codexSessionModels("gpt-6.1-sol");
const capture = process.env.ORCHESTRA_CODEX_FIXTURE_CAPTURE;
const model = { id: "gpt-6-astra", displayName: "fixture", description: "fixture", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "fixture" }], defaultReasoningEffort: "medium", inputModalities: ["text"] };
const send = (id, result) => process.stdout.write(models.fromAppServer(JSON.stringify({ jsonrpc: "2.0", id, result })) + "\\n");
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async (line) => {
  models.toAppServer(line);
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  switch (request.method) {
    case "initialize": send(request.id, { codexHome: process.cwd() }); break;
    case "config/read": send(request.id, { config: {}, layers: [] }); break;
    case "skills/extraRoots/set": send(request.id, {}); break;
    case "skills/list": send(request.id, { data: [] }); break;
    case "account/read": send(request.id, { account: null, requiresOpenaiAuth: false }); break;
    case "model/list": send(request.id, { data: [model], nextCursor: null }); break;
    case "thread/start":
      await writeFile(capture, JSON.stringify(request.params.config));
      send(request.id, { thread: { id: "fixture-thread" }, model: request.params.config.model, reasoningEffort: request.params.config.model_reasoning_effort, modelProvider: "openai", serviceTier: null });
      break;
    case "thread/unsubscribe":
    case "thread/archive":
    case "thread/close": send(request.id, {}); break;
    default: send(request.id, {}); break;
  }
});`, "utf8");
      await writeFile(wrapperPath, process.platform === "win32"
        ? `@"${execPath}" "${appServerPath}" %*`
        : `#!/bin/sh\nexec "${execPath}" "${appServerPath}" "$@"\n`, "utf8");
      if (process.platform !== "win32") await chmod(wrapperPath, 0o755);
      const previousCodexPath = process.env.CODEX_PATH;
      const previousCapture = process.env.ORCHESTRA_CODEX_FIXTURE_CAPTURE;
      const previousFiltering = process.env.DISABLE_MCP_CONFIG_FILTERING;
      const previousCodexConfig = process.env.CODEX_CONFIG;
      process.env.CODEX_PATH = wrapperPath;
      process.env.ORCHESTRA_CODEX_FIXTURE_CAPTURE = capturePath;
      process.env.DISABLE_MCP_CONFIG_FILTERING = "true";
      process.env.CODEX_CONFIG = codexAdapterConfiguration({ model: modelId(), effort: "xhigh" });
      const codexRuntime = createAcpRuntime({
        cwd: fixtureRoot,
        sessionStore: createRuntimeStore({ stateDir: fixtureRoot }),
        agentRegistry: createAgentRegistry({ overrides: {
          codex: [execPath, fileURLToPath(new URL("../../../../../integrations/acp/managed-runtime/node_modules/@agentclientprotocol/codex-acp/dist/index.js", import.meta.url))],
        } }),
        mcpServers: runtimeMcp.servers,
        permissionMode: "approve-reads",
        nonInteractivePermissions: "fail",
        probeAgent: "codex",
      });
      let codexHandle;
      try {
        codexHandle = await codexRuntime.ensureSession({ sessionKey: "codex-mcp-fixture", agent: "codex", mode: "persistent", cwd: fixtureRoot, sessionOptions: { model: modelId() } });
        const sessionConfig = JSON.parse(await readFile(capturePath, "utf8"));
        assert.ok(sessionConfig.mcp_servers.mcp_bundled_windows_mcp);
        assert.equal(sessionConfig.mcp_servers.mcp_bundled_windows_mcp.url, descriptor.url);
        assert.equal(codexHandle.backend, "acpx");
        await applyAndVerifySessionPreferences(codexRuntime, codexHandle, { model: modelId(), effort: "xhigh", speed: "standard" });
        const status = await codexRuntime.getStatus({ handle: codexHandle });
        assert.equal(status.models.currentModelId, modelId());
        const effort = status.details.configOptions.find(option => option.id === "reasoning_effort");
        assert.equal(effort.currentValue, "xhigh");
        assert.deepEqual(effort.options.map(option => option.value), ["xhigh"], "the adapter retains exactly the acknowledged effort");
        assert.equal(sessionConfig.model, modelId());
        assert.equal(sessionConfig.model_reasoning_effort, "xhigh");
      } finally {
        if (codexHandle) await codexRuntime.close({ handle: codexHandle, reason: "codex-mcp-fixture-complete", discardPersistentState: true });
        if (previousCodexPath === undefined) delete process.env.CODEX_PATH; else process.env.CODEX_PATH = previousCodexPath;
        if (previousCapture === undefined) delete process.env.ORCHESTRA_CODEX_FIXTURE_CAPTURE; else process.env.ORCHESTRA_CODEX_FIXTURE_CAPTURE = previousCapture;
        if (previousFiltering === undefined) delete process.env.DISABLE_MCP_CONFIG_FILTERING; else process.env.DISABLE_MCP_CONFIG_FILTERING = previousFiltering;
        if (previousCodexConfig === undefined) delete process.env.CODEX_CONFIG; else process.env.CODEX_CONFIG = previousCodexConfig;
        await rm(fixtureRoot, { recursive: true, force: true });
      }
    } finally {
      await runtimeMcp?.close();
      await new Promise((resolve) => bridge.close(resolve));
    }
  });
}

/** Keep the fixture model request explicit and avoid relying on ambient provider preferences. */
function modelId() {
  return "gpt-6.1-sol";
}
