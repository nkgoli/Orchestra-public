/** NFR-SEC-001: the dedicated Playwright child authenticates every inbound exchange before upstream dispatch. */
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { request as httpRequest } from "node:http";
import { createInterface } from "node:readline";
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { takeBearerToken } from "../../integrations/acp/browser-runtime/launchers/http-auth.mjs";

const authModule = new URL("../../integrations/acp/browser-runtime/launchers/http-auth.mjs", import.meta.url).href;

/** Create only a disposable HTTP fixture; no browser, upstream tools, or user state is accessed. */
async function fixture(token) {
  const program = `
    import { createServer } from "node:http";
    import { takeBearerToken, installHttpAuthentication } from ${JSON.stringify(authModule)};
    installHttpAuthentication(takeBearerToken());
    let dispatched = 0;
    const server = createServer((request, response) => {
      dispatched++;
      if (request.url === "/stream") {
        response.writeHead(200, {"Content-Type":"text/event-stream"});
        response.write("data: first\\n\\n");
        setTimeout(() => response.end("data: last\\n\\n"), 5);
      } else response.end(JSON.stringify({dispatched, credentialInEnvironment: process.env.ORCHESTRA_MCP_BEARER_TOKEN !== undefined}));
    });
    server.on("connect", (_request, socket) => socket.end("UNEXPECTED"));
    server.on("upgrade", (_request, socket) => socket.end("UNEXPECTED"));
    server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({port:server.address().port})));
    process.stdin.resume();
    process.stdin.once("end", () => { server.closeAllConnections(); server.close(); });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program], {
    env: { ...process.env, ORCHESTRA_MCP_BEARER_TOKEN: token }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  let startup;
  const ready = new Promise((resolve, reject) => {
    startup = setTimeout(() => reject(new Error("fixture start timeout")), 5000);
    lines.once("line", line => resolve(JSON.parse(line)));
    child.once("exit", () => reject(new Error("fixture stopped: " + errors)));
  });
  try {
    const { port } = await ready;
    return {
      url: `http://127.0.0.1:${port}`, errors: () => errors,
      async close() { child.stdin.end(); await once(child, "close"); lines.close(); },
    };
  } catch (error) { child.kill(); lines.close(); throw error; }
  finally { clearTimeout(startup); }
}

/** Send exact raw header pairs so duplicate Authorization cannot be normalized away by fetch. */
function rawRequest(url, headers) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: "POST", headers: ["Host", new URL(url).host, ...headers] }, response => {
      response.resume(); response.on("end", () => resolve(response.statusCode));
    });
    request.once("error", reject); request.end();
  });
}

/** Exercise raw CONNECT/upgrade events, which use sockets rather than ServerResponse. */
function specialRequest(url, method, headers = "") {
  return new Promise((resolve, reject) => {
    const endpoint = new URL(url);
    const socket = connect(Number(endpoint.port), endpoint.hostname);
    let result = "";
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("socket timeout")); });
    socket.on("connect", () => socket.write(method + " /mcp HTTP/1.1\r\nHost: " + endpoint.host + "\r\n" + headers + "\r\n"));
    socket.on("data", chunk => { result += chunk; });
    socket.on("end", () => resolve(result));
    socket.on("error", reject);
  });
}

test("private launch token is mandatory and erased before upstream import", () => {
  for (const token of [undefined, "", "short", "A".repeat(64), "a".repeat(65)]) {
    const environment = { ORCHESTRA_MCP_BEARER_TOKEN: token };
    assert.throws(() => takeBearerToken(environment), /MCP_BUNDLED_AUTHENTICATION_REQUIRED/);
    assert.equal(environment.ORCHESTRA_MCP_BEARER_TOKEN, undefined);
  }
  const environment = { ORCHESTRA_MCP_BEARER_TOKEN: "a".repeat(64), OTHER: "retained" };
  assert.equal(takeBearerToken(environment), "a".repeat(64));
  assert.deepEqual(environment, { OTHER: "retained" });
});

test("all HTTP paths and methods reject missing, wrong, duplicate and previous-launch credentials before dispatch", async () => {
  const firstToken = "a".repeat(64), secondToken = "b".repeat(64);
  const first = await fixture(firstToken);
  try {
    for (const method of ["GET", "POST", "DELETE", "OPTIONS"]) {
      for (const route of ["/mcp", "/sse", "/killkillkill"]) {
        for (const authorization of [undefined, "Bearer wrong", "Bearer " + secondToken]) {
          const response = await fetch(first.url + route, { method, headers: authorization ? { Authorization: authorization } : {} });
          assert.equal(response.status, 401, method + " " + route);
          assert.equal(await response.text(), "");
        }
      }
    }
    assert.equal(await rawRequest(first.url + "/mcp", ["Authorization", "Bearer " + firstToken, "Authorization", "Bearer " + secondToken]), 401);
    assert.equal(await rawRequest(first.url + "/mcp", ["Authorization", "Bearer wrong", "Expect", "100-continue"]), 401);
    assert.match(await specialRequest(first.url, "CONNECT"), /^HTTP\/1\.1 401/u);
    assert.match(await specialRequest(first.url, "GET", "Connection: Upgrade\r\nUpgrade: websocket\r\n"), /^HTTP\/1\.1 401/u);
    const response = await fetch(first.url + "/mcp", { headers: { Authorization: "Bearer " + firstToken } });
    assert.deepEqual(await response.json(), { dispatched: 1, credentialInEnvironment: false });
    const stream = await fetch(first.url + "/stream", { headers: { Authorization: "Bearer " + firstToken } });
    assert.equal(await stream.text(), "data: first\n\ndata: last\n\n");
    assert.ok(!first.errors().includes(firstToken));
  } finally { await first.close(); }
  const replacement = await fixture(secondToken);
  try {
    assert.equal((await fetch(replacement.url + "/mcp", { headers: { Authorization: "Bearer " + firstToken } })).status, 401);
    assert.equal((await fetch(replacement.url + "/mcp", { headers: { Authorization: "Bearer " + secondToken } })).status, 200);
  } finally { await replacement.close(); }
});

/** Use an already prepared embedded interpreter; ordinary gates never install or depend on global Python. */
test("Python MCP middleware rejects unauthorized exchanges before ASGI dispatch", async (context) => {
  const candidates = [
    process.env.ORCHESTRA_MCP_TEST_PYTHON,
    fileURLToPath(new URL("../../integrations/acp/runtime-tools/.prepared/python/python.exe", import.meta.url)),
    fileURLToPath(new URL("../../integrations/acp/desktop-runtime/.prepared/python/python.exe", import.meta.url)),
  ].filter(Boolean);
  let executable;
  for (const candidate of candidates) {
    try { await access(candidate); executable = candidate; break; } catch { /* Unprepared optional package. */ }
  }
  if (!executable) { context.skip("bundled Python not prepared; run again after runtime package preparation"); return; }
  const script = fileURLToPath(new URL("./managed-mcp-auth.test.py", import.meta.url));
  const child = spawn(executable, ["-B", script], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, output);
  assert.match(output, /Ran 10 tests/u);
});
