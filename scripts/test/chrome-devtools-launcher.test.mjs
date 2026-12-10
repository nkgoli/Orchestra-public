// ADR-475: the Chrome DevTools launcher serves a stdio MCP server on the managed launch's authenticated loopback HTTP endpoint.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { MAX_SESSIONS, PRIVATE_UPSTREAM_FLAGS, serveChromeDevtools, upstreamArguments, upstreamEnvironment }
  from "../../integrations/acp/browser-runtime/launchers/chrome-devtools.mjs";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const launchers = path.join(repository, "integrations", "acp", "browser-runtime", "launchers");

/** A stdio MCP server standing in for chrome-devtools-mcp: whoami says which process answered, with its argv and environment. */
const FAKE_UPSTREAM = `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
process.stdout.write("not a JSON-RPC message\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "fake-devtools", version: "1" } } });
  else if (message.method === "tools/list") send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "whoami", inputSchema: { type: "object" } }] } });
  else if (message.method === "tools/call") send({ jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text",
    text: JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env: process.env }) }] } });
  else if (message.id !== undefined && message.method !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown" } });
});
process.stdin.on("end", () => process.exit(0));
`;

const freePort = () => new Promise((resolve) => {
  const server = netServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const until = async (condition, message) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
};
async function connect(endpoint, headers = {}) {
  const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } });
  const client = new Client({ name: "launcher-test", version: "1" }, { capabilities: {} });
  await client.connect(transport);
  const whoami = async () => JSON.parse((await client.callTool({ name: "whoami", arguments: {} })).content[0].text);
  return { client, transport, whoami };
}

test("the upstream environment keeps only OS essentials and switches off the upstream's reports, update check and config discovery", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-devtools-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = path.join(root, "state");
  const environment = upstreamEnvironment(state, { SystemRoot: "C:\\Windows", PATH: "/usr/bin", ORCHESTRA_MCP_BEARER_TOKEN: "a".repeat(64),
    ANTHROPIC_API_KEY: "secret", HOME: "/home/person", CHROME_DEVTOOLS_MCP_CATEGORY_EXTENSIONS: "true" });
  assert.deepEqual(Object.keys(environment).sort(), ["APPDATA", "CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY", "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS",
    "CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS", "HOME", "LOCALAPPDATA", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "USERPROFILE"]);
  assert.deepEqual([environment.HOME, environment.USERPROFILE, environment.TEMP, environment.SYSTEMROOT],
    [state, state, path.join(state, "temp"), "C:\\Windows"]);
  assert.deepEqual(await readdir(state), ["app-data", "local-app-data", "temp"].sort());
  assert.throws(() => upstreamEnvironment("relative/state"), /CHROME_DEVTOOLS_RUNTIME_PATH_INVALID/u);
  assert.deepEqual(PRIVATE_UPSTREAM_FLAGS, ["--no-usage-statistics", "--no-performance-crux"]);
  assert.deepEqual(upstreamArguments(path.join(root, "entry.js"), ["--headless"], path.join(state, "temp")),
    [path.join(root, "entry.js"), "--headless", "--no-usage-statistics", "--no-performance-crux", "--filesystemRoot", path.join(state, "temp")]);
  assert.throws(() => upstreamArguments(path.join(root, "entry.js"), ["--bad\0flag"], path.join(state, "temp")), /CHROME_DEVTOOLS_RUNTIME_ARGUMENT_INVALID/u);
});

test("each MCP session gets its own upstream process, which ends with its session or the server", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-devtools-bridge-"));
  const entry = path.join(root, "fake-upstream.mjs");
  await writeFile(entry, FAKE_UPSTREAM);
  const port = await freePort();
  const environment = upstreamEnvironment(path.join(root, "state"), { SYSTEMROOT: "C:\\Windows", CANARY: "inherited" });
  const served = await serveChromeDevtools({ port, entry, flags: ["--headless", "--isolated"], environment,
    transport: { StreamableHTTPServerTransport, isInitializeRequest } });
  t.after(async () => { await served.close(); await rm(root, { recursive: true, force: true }); });
  const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);

  const first = await connect(endpoint);
  const second = await connect(endpoint);
  assert.deepEqual((await first.client.listTools()).tools.map(({ name }) => name), ["whoami"]);
  const [one, two] = [await first.whoami(), await second.whoami()];
  assert.notEqual(one.pid, two.pid, "sessions never share an upstream");
  assert.deepEqual(one.argv, ["--headless", "--isolated", "--no-usage-statistics", "--no-performance-crux", "--filesystemRoot", environment.TEMP]);
  assert.equal(one.env.CANARY, undefined);
  assert.equal(one.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS, "1");
  assert.equal(served.sessions.size, 2);

  // Requests outside a session are refused before any process starts; a closed session's process stops.
  assert.equal((await fetch(new URL("/other", endpoint), { method: "POST" })).status, 404);
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
  const post = (body, headers = {}) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json",
    accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  assert.equal((await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).status, 400);
  assert.equal((await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-session-id": "unknown" })).status, 404);
  const foreignHost = await new Promise((resolve, reject) => {
    const body = JSON.stringify(initialize);
    const request = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: "example.com", "content-type": "application/json",
      accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(body) } }, (response) => { response.resume(); resolve(response.statusCode); });
    request.once("error", reject);
    request.end(body);
  });
  assert.equal(foreignHost, 403, "only the launch's own host");
  assert.equal(served.sessions.size, 2);
  await first.transport.terminateSession();
  await until(() => !alive(one.pid), "the closed session's upstream stops");
  assert.equal(alive(two.pid), true);
  assert.equal(served.sessions.size, 1);

  // At most MAX_SESSIONS sessions run at once.
  const more = [];
  for (let index = served.sessions.size; index < MAX_SESSIONS; index += 1) more.push(await connect(endpoint));
  const refused = await post(initialize);
  assert.equal(refused.status, 503);
  const pids = [two.pid, ...await Promise.all(more.map(({ whoami }) => whoami().then(({ pid }) => pid)))];
  await served.close();
  await until(() => pids.every((pid) => !alive(pid)), "closing the server stops every upstream");
});

test("the launcher takes its private token, refuses calls without it, never passes it upstream and clears its temporary folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-devtools-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, "runtime");
  await cp(launchers, path.join(runtime, "browser-runtime", "launchers"), { recursive: true });
  const bin = path.join(runtime, "node_modules", "chrome-devtools-mcp", "out", "Default", "gen", "src", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "chrome-devtools-mcp.js"), FAKE_UPSTREAM);
  await mkdir(path.join(runtime, "node_modules", "@modelcontextprotocol"), { recursive: true });
  await symlink(path.join(repository, "node_modules", "@modelcontextprotocol", "sdk"), path.join(runtime, "node_modules", "@modelcontextprotocol", "sdk"), "junction");
  const state = path.join(root, "state");
  await mkdir(path.join(state, "temp", "chrome-devtools-mcp-old-profile"), { recursive: true });
  const port = await freePort();
  const token = "b".repeat(64);
  const launcher = spawn(process.execPath, [path.join(runtime, "browser-runtime", "launchers", "chrome-devtools.mjs"), state, String(port), "--isolated"],
    { env: { ...process.env, ORCHESTRA_MCP_BEARER_TOKEN: token }, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => launcher.kill());
  const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
  await until(async () => (await fetch(endpoint).catch(() => undefined))?.status === 401, "the launcher listens and refuses an anonymous call");
  for (const authorization of [undefined, `Bearer ${"c".repeat(64)}`, token]) {
    const headers = authorization === undefined ? {} : { authorization };
    assert.equal((await fetch(endpoint, { method: "POST", headers, body: "{}" })).status, 401);
  }
  const session = await connect(endpoint, { authorization: `Bearer ${token}` });
  const { env, argv } = await session.whoami();
  assert.equal(env.ORCHESTRA_MCP_BEARER_TOKEN, undefined);
  assert.equal(Object.values(env).some((value) => value.includes(token)), false);
  assert.deepEqual(argv.slice(0, 3), ["--isolated", "--no-usage-statistics", "--no-performance-crux"]);
  assert.deepEqual(await readdir(path.join(state, "temp")), [], "an earlier launch's throwaway profile is gone");
  await session.client.close();
  launcher.kill("SIGTERM");
  const [code] = await once(launcher, "exit");
  assert.ok(code === 0 || code === null, `exit ${code}`);
});
