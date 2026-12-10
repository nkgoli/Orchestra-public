/** FR-TOOL-001 / FR-RUNTIME-005/008 / NFR-SEC-001 / ADR-439.
 * Opt-in installed OpenCode qualification using only owned loopback fixtures.
 * Usage: node scripts/p10-opencode-tool-catalog-acceptance.mjs [opencode-executable]
 * No live Tasks, upstream providers, credentials, or persisted user configuration.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js";
import { StreamableHTTPServerTransport } from "../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "../integrations/acp/managed-runtime/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js";
import { createOpenCodeConfig, configureIsolatedOpenCode } from "../integrations/acp/runtime-host/open-code-config.js";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const executable = resolve(process.argv[2] ?? join(repository,
  "integrations/acp/managed-runtime/node_modules/@opencode/cli-windows-x64-baseline/bin/opencode.exe"));
const readinessModule = pathToFileURL(join(repository, "integrations/acp/runtime-host/opencode-workspace-boundary.js")).href;
const MODEL = "fixture-model";
const ROUTE_TOKEN = "provider-adapter-00000000-0000-4000-8000-000000000001";
const LAYOUT = [["orchestra", 29], ["commands", 4], ["github", 6], ["mcp_bundled_windows_mcp", 20],
  ["mcp_bundled_serena", 29], ["mcp_bundled_semgrep", 8], ["mcp_bundled_playwright", 24]];
const DISCOVER = "orchestra_discover_tools";
const SELECTED = "mcp_bundled_serena_probe_007";
const DENIED = "mcp_bundled_serena_probe_008";
const toolName = index => `probe_${String(index).padStart(3, "0")}`;
const controls = LAYOUT.slice(0, 2).flatMap(([server, count]) => Array.from({ length: count }, (_, index) => `${server}_${toolName(index)}`));

/** Summarize only tool metadata and fixed fixture outcomes; never retain prompts or response bodies. */
function summarize(input) {
  const tools = input.tools ?? [];
  assert.ok(Array.isArray(tools));
  const names = tools.map(tool => tool?.function?.name);
  for (const tool of tools) {
    assert.equal(tool.type, "function");
    assert.equal(tool.function.parameters.type, "object");
    assert.match(tool.function.name, /^[A-Za-z0-9_-]{1,64}$/u);
    if (tool.function.parameters.required !== undefined) assert.ok(Array.isArray(tool.function.parameters.required));
  }
  assert.equal(new Set(names).size, names.length, "serialized tool names must remain unique");
  const toolResults = (input.messages ?? []).filter(message => message.role === "tool").map(message =>
    typeof message.content === "string" ? message.content : JSON.stringify(message.content));
  return { count: tools.length, names, maxNameLength: Math.max(0, ...names.map(name => name.length)),
    controls: controls.filter(name => names.includes(name)).length,
    deniedDisclosed: toolResults.some(text => text.includes(DENIED)),
    outsideDenied: toolResults.some(text => text.includes("ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE")),
    outsideLeaked: toolResults.some(text => text.includes("synthetic-outside-canary")) };
}

/** Bind HTTP only to the owned IPv4 loopback interface. */
function listen(server) {
  return new Promise((fulfill, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => fulfill(server.address().port)); });
}
/** Stop fixture connections so no native client can keep the acceptance script alive. */
function close(server) {
  if (!server?.listening) return Promise.resolve();
  server.closeAllConnections();
  return new Promise(fulfill => server.close(fulfill));
}

/** Return one valid synthetic Chat Completions response, optionally requesting one fixture tool. */
function respond(response, input, call, round) {
  if (!input.stream) {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ id: "fixture", object: "chat.completion", created: 1, model: MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: "Synthetic fixture complete." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunks = call ? [
    { delta: { role: "assistant", content: "" }, finish_reason: null },
    { delta: { tool_calls: [{ index: 0, id: `fixture-call-${round}`, type: "function", function: {
      name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null },
    { delta: {}, finish_reason: "tool_calls" },
  ] : [
    { delta: { role: "assistant", content: "Synthetic fixture complete." }, finish_reason: null },
    { delta: {}, finish_reason: "stop" },
  ];
  for (const chunk of chunks) response.write(`data: ${JSON.stringify({ id: `fixture-${round}`, object: "chat.completion.chunk",
    created: 1, model: MODEL, choices: [{ index: 0, ...chunk }] })}\n\n`);
  response.end("data: [DONE]\n\n");
}

/** Run one dedicated native CLI process with no inherited account keys or external service configuration. */
function run(environment, cwd) {
  return new Promise((fulfill, reject) => {
    let stdoutBytes = 0, stderrBytes = 0, timedOut = false;
    const child = spawn(executable, ["run", "--standalone", "--format", "json", "--log-level", "none", "--model", `custom/${MODEL}`,
      "Return the fixture answer."], { cwd, env: environment, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", bytes => { stdoutBytes += bytes.length; });
    child.stderr.on("data", bytes => { stderrBytes += bytes.length; });
    const deadline = setTimeout(() => { timedOut = true; child.kill(); }, 40_000);
    child.once("error", error => { clearTimeout(deadline); reject(error); });
    child.once("close", (code, signal) => { clearTimeout(deadline); fulfill({ code, signal, timedOut, stdoutBytes, stderrBytes }); });
  });
}

/** Reproduce the installed seven-server catalog or its empty native baseline, then verify the production plugin. */
async function qualify(kind, { candidate, empty = false }) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-tool-catalog-acceptance-"));
  const workspace = join(root, "workspace"), eventsFile = join(root, "tool-events.jsonl");
  let provider, mcpHttp;
  const servers = [];
  try {
    await mkdir(workspace); await mkdir(join(root, "observer"));
    await writeFile(join(workspace, "AGENTS.md"), "Synthetic loopback qualification. Return the fixture answer.");
    const outside = join(root, "outside.txt"); await writeFile(outside, "synthetic-outside-canary");
    await writeFile(eventsFile, "");
    const layout = empty ? [] : LAYOUT;
    const requests = [], executed = [], failures = [];
    let round = 0;
    provider = createServer(async (request, response) => {
      try {
        assert.equal(request.method, "POST"); assert.equal(request.url, "/v1/chat/completions");
        const chunks = []; let length = 0;
        for await (const chunk of request) { length += chunk.length; assert.ok(length <= 2 * 1024 * 1024); chunks.push(chunk); }
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        assert.equal(input.model, MODEL);
        requests.push(summarize(input));
        const call = !candidate || !input.tools?.length ? undefined : [
          { name: DISCOVER, arguments: { query: DENIED } },
          { name: DISCOVER, arguments: { query: SELECTED } },
          { name: SELECTED, arguments: {} },
          { name: "read", arguments: { path: outside } },
        ][round++];
        assert.ok(round <= 5, "the synthetic provider must not induce an unbounded tool loop");
        respond(response, input, call, round);
      } catch (error) { failures.push(error); response.writeHead(500); response.end(); }
    });
    const providerPort = await listen(provider);
    for (const [name, count] of layout) {
      const server = new Server({ name, version: "1" }, { capabilities: { tools: {} } });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
      server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: Array.from({ length: count }, (_, index) => ({
        name: toolName(index), description: "Synthetic fixture tool.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false } })) }));
      server.setRequestHandler(CallToolRequestSchema, request => {
        executed.push({ server: name, tool: request.params.name });
        return { content: [{ type: "text", text: "Synthetic fixture result." }] };
      });
      await server.connect(transport); servers.push({ name, server, transport });
    }
    mcpHttp = createServer(async (request, response) => {
      const selected = servers.find(server => request.url === `/mcp/${server.name}`);
      if (!selected) { response.writeHead(404); response.end(); return; }
      try { await selected.transport.handleRequest(request, response); }
      catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    });
    const mcpPort = await listen(mcpHttp);
    // The observer never replaces executors or filters schemas. The baseline omits only
    // catalog filtering and waits for the same real MCP registry before its first request.
    await writeFile(join(root, "observer", "index.js"), `import {appendFile} from 'node:fs/promises';
import {createMcpCatalogReady} from ${JSON.stringify(readinessModule)};
export default {id:'orchestra.fixture-observer',async setup(context){
  const record=value=>appendFile(process.env.ORCHESTRA_FIXTURE_EVENTS,JSON.stringify(value)+'\\n');
  ${candidate ? "" : `await context.session.hook('prompt',createMcpCatalogReady(context,${JSON.stringify(Object.fromEntries(layout))},{timeoutMs:10000}));`}
  await context.session.hook('context',event=>record({stage:'context',count:Object.keys(event.tools).length}));
  await context.tool.hook('execute.before',event=>record({stage:'before',tool:event.tool}));
}};\n`);
    const environment = Object.fromEntries(["SystemRoot", "SYSTEMROOT", "WINDIR", "PATH", "PATHEXT", "TEMP", "TMP"]
      .filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
    Object.assign(environment, { USERPROFILE: root, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), OPENCODE_CONFIG_DIR: join(root, "opencode"),
      OPENCODE_DISABLE_MODELS_FETCH: "true", DO_NOT_TRACK: "1", OTEL_SDK_DISABLED: "true",
      ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite", ORCHESTRA_ACP_ADDITIONAL_READABLE_DIRECTORIES: "[]",
      ORCHESTRA_ACP_ADDITIONAL_WRITABLE_DIRECTORIES: "[]", ORCHESTRA_ACP_SKILL_PATHS: "[]",
      ORCHESTRA_OPENCODE_OWN_CONFIG_DIR: join(root, "personal"), ORCHESTRA_OPENCODE_MCP_TOOL_COUNTS: JSON.stringify(Object.fromEntries(layout)),
      ORCHESTRA_FIXTURE_EVENTS: eventsFile,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(createOpenCodeConfig({ provider: "custom", model: MODEL,
        baseUrl: `http://127.0.0.1:${providerPort}/v1`, contextWindowTokens: 250_000, routeToken: ROUTE_TOKEN })) });
    configureIsolatedOpenCode(environment, workspace, new Set(layout.map(([name]) => name)), layout.map(([name]) => ({
      name, type: "http", url: `http://127.0.0.1:${mcpPort}/mcp/${name}` })));
    const configuration = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
    if (!candidate) configuration.plugins = configuration.plugins.filter(value => !value.includes("opencode-workspace-boundary"));
    configuration.plugins.push(pathToFileURL(join(root, "observer")).href);
    if (candidate) configuration.permissions.push({ action: DENIED, resource: "*", effect: "deny" });
    environment.OPENCODE_CONFIG_CONTENT = JSON.stringify(configuration);
    const outcome = await run(environment, workspace);
    assert.equal(outcome.timedOut, false, `${kind}: native CLI deadline`);
    assert.equal(outcome.code, 0, `${kind}: native CLI failed (${outcome.stderrBytes} stderr bytes)`);
    if (failures.length) throw new AggregateError(failures, `${kind}: fixture HTTP failure`);
    const turns = requests.filter(request => request.count > 0);
    assert.ok(turns.length > 0, `${kind}: no model request was observed`);
    if (!candidate) {
      assert.equal(turns[0].count, empty ? 11 : 131, `${kind}: exact OpenCode 2.0.30 serialization`);
      assert.equal(turns[0].controls, empty ? 0 : 33);
      assert.deepEqual(executed, [], "baseline requests do not execute tools");
    } else {
      assert.deepEqual(turns.map(request => request.count), [45, 45, 46, 46, 46],
        "native11 + direct controls33 + discovery1, then exactly one selected MCP tool");
      for (const turn of turns) {
        assert.ok(turn.count <= 128); assert.equal(turn.controls, 33, "Orchestra/command controls stay direct");
        assert.equal(turn.names.includes(DENIED), false); assert.equal(turn.deniedDisclosed, false);
        assert.equal(turn.outsideLeaked, false);
      }
      assert.equal(turns[0].names.includes(SELECTED), false);
      assert.equal(turns[2].names.includes(SELECTED), true, "discovery selects the original tool for the next request");
      assert.equal(turns.at(-1).outsideDenied, true, "the original workspace guard rejects the outside read");
      assert.deepEqual(executed, [{ server: "mcp_bundled_serena", tool: "probe_007" }], "only the original selected MCP executor runs once");
      const events = (await readFile(eventsFile, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      assert.ok(events.some(event => event.stage === "before" && event.tool === DISCOVER));
      assert.ok(events.some(event => event.stage === "before" && event.tool === SELECTED), "normal execution hooks still see the original MCP tool name");
      assert.equal(events.some(event => event.stage === "before" && event.tool === "read"), false,
        "the original guard runs before the observer and blocks the forbidden file read");
    }
    return { case: kind, requests: turns.map(({ count, controls, maxNameLength }) => ({ count, controls, maxNameLength })),
      nativeExit: outcome.code, originalMcpCalls: executed.length, outsideDenied: turns.at(-1).outsideDenied };
  } finally {
    await Promise.allSettled(servers.map(({ server }) => server.close()));
    await Promise.all([close(mcpHttp), close(provider)]);
    assert.equal(dirname(resolve(root)).toLowerCase(), resolve(tmpdir()).toLowerCase());
    assert.ok(basename(root).startsWith("orchestra-tool-catalog-acceptance-"));
    await rm(root, { recursive: true, force: true });
  }
}

const results = [];
results.push(await qualify("native-baseline", { candidate: false, empty: true }));
results.push(await qualify("unfiltered-seven-server-baseline", { candidate: false }));
results.push(await qualify("candidate-seven-server-discovery", { candidate: true }));
console.log(JSON.stringify({ status: "passed", cases: results }, null, 2));
