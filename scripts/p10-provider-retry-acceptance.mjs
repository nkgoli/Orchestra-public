/** FR-RUNTIME-008/009: pinned OpenCode against a fake loopback provider, no live inference.
 * Usage: node scripts/p10-provider-retry-acceptance.mjs <managed-opencode-executable>
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute, resolve } from "node:path";
import { startRuntimeService } from "../integrations/acp/runtime-host/runtime-service.js";
import { createOpenCodeConfig } from "../integrations/acp/runtime-host/open-code-config.js";

const executable = resolve(process.argv[2] ?? "missing-executable");
const root = await mkdtemp(join(tmpdir(), "orchestra-retry-acceptance-"));
let runtime;
let current;
const provider = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  if (!current || request.url !== "/v1/chat/completions") { response.writeHead(404); response.end(); return; }
  const parsed = JSON.parse(body);
  assert.equal(parsed.model, "retry-fixture");
  current.calls.push(body);
  if (current.kind === "invalid") {
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Invalid request: model option is unsupported", type: "invalid_request_error" } }));
  } else if (current.kind === "exhausted" || current.calls.length === 1) {
    response.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
    response.end(JSON.stringify({ error: { message: "Temporarily overloaded", type: "server_error" } }));
  } else {
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1,
      model: "retry-fixture", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\ndata: [DONE]\n\n`);
  }
});
try {
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const upstream = `http://127.0.0.1:${provider.address().port}/v1`;
  const host = join(root, "fixture-host.mjs");
  await writeFile(host, `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
 const request = JSON.parse(line);
 process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:request.id,ok:true,
 result:{baseUrl:process.env.ORCHESTRA_OLLAMA_BASE_URL,token:process.env.ORCHESTRA_RUNTIME_PROVIDER_ROUTE_TOKEN}})+'\\n');
});`);
  const binding = { tenantId: "test", projectId: "retry", attemptId: "retained-attempt" };
  // Deliberately omit provider credentials and the user's OpenCode configuration.
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|LANG)$/iu.test(key)));
  runtime = await startRuntimeService({ binding, instanceId: "acceptance", configurationDigest: "exact",
    token: "acceptance-control-token", descriptorPath: join(root, "runtime.json"), executable: process.execPath,
    runtimeEntry: host, cwd: root, environment: { ...environment, ORCHESTRA_ACP_AGENT: "ollama", ORCHESTRA_OLLAMA_BASE_URL: upstream } });
  const control = (path, body, lease) => fetch(`${runtime.baseUrl}${path}`, { method: "POST", headers: {
    Authorization: "Bearer acceptance-control-token", "Content-Type": "application/json",
    ...(lease ? { "x-orchestra-runtime-lease": lease } : {}) }, body: JSON.stringify(body) });
  const attached = await control("/runtime/v1/attach", { binding, configurationDigest: "exact", controllerId: "test",
    provider: { kind: "ollama", baseUrl: upstream, token: "provider-adapter-00000000-0000-0000-0000-000000000001" } });
  assert.equal(attached.status, 200);
  const { lease } = await attached.json();
  const { result: route } = await (await control("/runtime/v1/request", { method: "models.list" }, lease)).json();
  for (const [kind, expected] of [["recovered", 2], ["exhausted", 6], ["invalid", 1]]) {
    const cwd = join(root, kind);
    await mkdir(cwd);
    const config = createOpenCodeConfig({ provider: "ollama", model: "retry-fixture", baseUrl: route.baseUrl,
      routeToken: route.token, contextWindowTokens: 32768 });
    config.agent = { title: { disable: true }, summary: { disable: true } };
    current = { kind, calls: [] };
    const result = await new Promise((resolve, reject) => {
      const child = spawn(executable, ["--pure", "run", "--format", "json", "Reply OK"], { cwd, windowsHide: true,
        env: { ...environment, OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
          OPENCODE_CONFIG_DIR: join(cwd, "config", "opencode"), XDG_CONFIG_HOME: join(cwd, "config"),
          XDG_DATA_HOME: join(cwd, "data"), XDG_CACHE_HOME: join(cwd, "cache"),
          OPENCODE_DISABLE_MODELS_FETCH: "true" }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      const timer = setTimeout(() => { child.kill(); reject(new Error(`${kind}: fixture timeout`)); }, 60000);
      child.on("error", reject);
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-12000); });
      child.on("close", code => { clearTimeout(timer); resolve({ code, output }); });
    });
    assert.equal(current.calls.length, expected, `${kind}: ${result.output}`);
    if (kind === "recovered") assert.match(result.output, /OK/u);
    if (kind === "invalid") assert.match(result.output, /model option is unsupported/u);
    assert.equal(new Set(current.calls).size, 1, "retries keep exact inference bytes");
    process.stdout.write(`${kind}: ${current.calls.length} provider requests; passed\n`);
  }
} finally {
  await runtime?.stop();
  provider.closeAllConnections();
  await new Promise(resolve => provider.close(resolve));
  const actual = await realpath(root);
  const suffix = relative(await realpath(tmpdir()), actual);
  assert.ok(!isAbsolute(suffix) && /^orchestra-retry-acceptance-[^\\/]+$/u.test(suffix));
  await rm(actual, { recursive: true, force: true });
}
