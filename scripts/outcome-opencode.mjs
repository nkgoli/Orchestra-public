/** Real OpenCode CLI and pinned ACPX using the same single-edit loopback model. No inference credentials. */
import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configureIsolatedOpenCode, createOpenCodeConfig } from "../integrations/acp/runtime-host/open-code-config.js";

const script = fileURLToPath(import.meta.url);
const instructions = 'Correct answer.json to contain {"total":4} followed by a newline. Change no other files.';
const model = "fixture-model";
const edit = { path: "answer.json", oldString: '{"total":3}', newString: '{"total":4}' };
const timeoutMs = 40_000;
const failure = code => Object.assign(new Error(code), { benchmarkCode: code });

/** Never modify the running sidecar's environment. Both arms pay the same isolated Node host startup cost. */
async function launch(mode, executable) {
  const cwd = process.cwd();
  if (mode === "direct") {
    // The CLI escapes quoted JSON in positional arguments. A closed input stream preserves the exact ACP prompt.
    const cli = spawn(executable, ["run", "--standalone", "--format", "json", "--log-level", "none",
      "--model", "custom/" + model], { cwd, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: timeoutMs });
    cli.stdin.end(instructions);
    const [code] = await once(cli, "exit");
    if (code !== 0) throw failure("OPENCODE_CLI_FAILED");
    return;
  }
  const { createAcpRuntime, createAgentRegistry, createRuntimeStore } =
    await import("../integrations/acp/managed-runtime/node_modules/acpx/dist/runtime.js");
  const runtime = createAcpRuntime({
    cwd, sessionStore: createRuntimeStore({ stateDir: join(process.env.HOME, "sessions") }),
    agentRegistry: createAgentRegistry({ overrides: { custom: [executable, "acp"] } }),
    permissionMode: "approve-all", nonInteractivePermissions: "fail", timeoutMs, probeAgent: "custom",
  });
  const handle = await runtime.ensureSession({ sessionKey: "outcome", agent: "custom", mode: "persistent", cwd });
  try {
    const turn = runtime.startTurn({ handle, mode: "prompt", text: instructions, requestId: "fixture-edit", timeoutMs });
    for await (const _event of turn.events) { /* Drain updates without retaining agent output. */ }
    if ((await turn.result).status !== "completed") throw failure("OPENCODE_TURN_FAILED");
  } finally {
    await runtime.close({ handle, reason: "benchmark", discardPersistentState: true });
  }
}

if (process.send && process.argv[1] && resolve(process.argv[1]) === script) {
  const [{ mode, executable }] = await once(process, "message");
  process.disconnect();
  try { await launch(mode, executable); process.exit(0); } catch { process.exit(1); }
}

function isolatedEnvironment(home, port, routeToken) {
  const env = {};
  for (const key of ["SystemRoot", "WINDIR", "PATH", "PATHEXT", "ComSpec"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const config = createOpenCodeConfig({ provider: "custom", model, baseUrl: "http://127.0.0.1:" + port + "/v1",
    contextWindowTokens: 250_000, routeToken });
  // The only tool action is a native edit inside the synthetic Git checkout.
  config.permissions.push(...["websearch", "webfetch", "shell", "subagent"].map(action => ({ action, resource: "*", effect: "deny" })));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
    APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_CONFIG_DIR: join(home, "opencode"), OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_MODELS_FETCH: "true", DO_NOT_TRACK: "1", OTEL_SDK_DISABLED: "true",
    ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite",
  });
  // Use the empty home as the config source so no project MCP servers or instructions are imported.
  configureIsolatedOpenCode(env, home);
  return env;
}

function reply(response, call) {
  const chunks = [{ delta: { role: "assistant", content: call ? "" : "Done." }, finish_reason: null }];
  if (call) chunks.push({ delta: { tool_calls: [{ index: 0, id: "fixture-edit", type: "function",
    function: { name: "edit", arguments: JSON.stringify(edit) } }] }, finish_reason: null });
  chunks.push({ delta: {}, finish_reason: call ? "tool_calls" : "stop" });
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) response.write("data: " + JSON.stringify({
    id: "fixture", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, ...chunk }],
  }) + "\n\n");
  response.end("data: [DONE]\n\n");
}

/** Ignore tool-free title requests. Require the edit receipt AND matching bytes before acknowledging completion. */
function modelServer(routeToken, file, run, started) {
  let rounds = 0, failed = false;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions" || request.headers.authorization !== "Bearer " + routeToken) {
      response.writeHead(403).end();
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw failure("OPENCODE_REQUEST_TOO_LARGE");
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (input.model !== model || !input.stream) throw failure("OPENCODE_MODEL_MISMATCH");
      if (!input.tools?.length) return reply(response, false);
      const hasPrompt = input.messages.some(message => message.role === "user" && (typeof message.content === "string"
        ? message.content === instructions : message.content.some(part => part.text === instructions)));
      if (!hasPrompt || !input.tools.some(tool => tool.function.name === "edit")) throw failure("OPENCODE_TOOL_MISMATCH");
      if (++rounds === 1) return reply(response, true);
      const receipts = input.messages.filter(message => message.role === "tool");
      if (rounds !== 2 || receipts.length !== 1 || receipts[0].tool_call_id !== "fixture-edit" ||
        await readFile(file, "utf8") !== edit.newString + "\n") throw failure("OPENCODE_EDIT_MISMATCH");
      run.firstResultMs = Math.round((performance.now() - started) * 1000) / 1000;
      run.toolCalls = receipts.length;
      reply(response, false);
    } catch (error) {
      failed = error.benchmarkCode ?? "OPENCODE_INVALID_REQUEST";
      response.writeHead(400).end();
    }
  });
  return { server, check() {
    if (failed) throw failure(failed);
    if (rounds !== 2 || run.toolCalls !== 1) throw failure("OPENCODE_MISSING_RESULT");
  } };
}

export function createOpenCodeWorker(executable) {
  const binary = resolve(executable);
  return async (cwd, mode, run, started = performance.now()) => {
    if (mode !== "direct" && mode !== "orchestra") throw failure("OPENCODE_UNKNOWN_MODE");
    const file = join(cwd, edit.path);
    if (!(await lstat(file)).isFile() || await readFile(file, "utf8") !== edit.oldString + "\n") throw failure("OPENCODE_BASE_MISMATCH");
    const routeToken = "provider-adapter-" + randomUUID();
    const { server, check } = modelServer(routeToken, file, run, started);
    const parent = await realpath(tmpdir());
    const home = await mkdtemp(join(parent, "orchestra-opencode-"));
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const child = fork(script, [], {
        cwd, env: isolatedEnvironment(home, server.address().port, routeToken), execArgv: [],
        stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, timeout: timeoutMs + 15_000,
      });
      child.send({ mode, executable: binary });
      const [code, signal] = await once(child, "exit");
      if (signal) throw failure("OPENCODE_HOST_STOPPED");
      check();
      if (code !== 0) throw failure("OPENCODE_TURN_FAILED");
    } finally {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
      const actual = await realpath(home);
      if (actual !== home || !/^orchestra-opencode-[a-zA-Z0-9]+$/u.test(relative(parent, actual))) throw failure("OPENCODE_HOME_CHANGED");
      await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}
