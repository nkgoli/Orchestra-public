/** FR-RUNTIME-004/008: provider-free acceptance of V2's native Windows shell and the staged workspace guard.
 * Usage: node verify-opencode-shell-completion.mjs <opencode.exe> [fixture-directory]
 * The fixture loads the staged V2 plugin objects without an SDK install.
 * No upstream provider, credentials, background service, or preload is used.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(moduleDirectory, "../../..");
const binaryArgument = process.argv[2];
if (!binaryArgument || process.argv.length > 4) {
  throw new Error("Usage: node verify-opencode-shell-completion.mjs <opencode.exe> [fixture-directory]");
}
assert.equal(process.platform, "win32", "This acceptance script requires Windows.");
const binary = resolve(binaryArgument);
const fixtureRoot = process.argv[3]
  ? resolve(process.argv[3])
  : join(repositoryRoot, "service", ".live-evidence", `shell-completion-${randomUUID()}`);
await mkdir(dirname(fixtureRoot), { recursive: true });
// Never overwrite a supplied directory's existing project files or evidence.
await mkdir(fixtureRoot);

const OBSERVER_MS = 15_000;
const MAX_CAPTURE_BYTES = 4_000_000;
const MAX_OUTPUT_FILE_BYTES = 1_000_000;
const powershell = join(process.env.SYSTEMROOT ?? process.env.WINDIR, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const hostVariables = [
  "APPDATA", "COMSPEC", "HOME", "LOCALAPPDATA", "PATH", "PATHEXT",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE",
  "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR",
];
const baseEnvironment = Object.fromEntries(
  hostVariables.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]),
);
const records = [];
const daemonPids = new Set();
const runtimeRoot = join(fixtureRoot, "runtime");
const hostRoot = join(runtimeRoot, "orchestra-runtime-host");

await cp(join(repositoryRoot, "integrations", "acp", "runtime-host"), hostRoot, {
  recursive: true,
  filter: source => !source.split(sep).includes("node_modules"),
});
const { stageNativeRuntimeHooks } = await import(pathToFileURL(join(repositoryRoot, "service", "scripts", "stage-native-runtime-hooks.mjs")).href);
await stageNativeRuntimeHooks(repositoryRoot, runtimeRoot);
const { createOpenCodeConfig, configureIsolatedOpenCode } = await import(pathToFileURL(join(hostRoot, "open-code-config.js")).href);
const finiteChild = join(fixtureRoot, "finite-child.mjs");
await writeFile(finiteChild, "console.log('finite-child',process.pid);setTimeout(()=>console.log('finite-child-end'),6000);\n");
await writeFile(join(fixtureRoot, "AGENTS.md"), "Run only the exact finite command supplied by the local acceptance fixture.\n");

/** Quote exact fixture paths for PowerShell without interpreting embedded text. */
function psQuote(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Observe finite test children; this check never terminates a process. */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Register only a PID produced by this fixture's background launch. */
async function readDaemonPid(pidFile) {
  try {
    const value = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(Number.isSafeInteger(value) && value > 0, "Invalid scratch daemon PID.");
    daemonPids.add(value);
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Stop only the exact supervised test process on observer/output failure. */
function observeProcess(command, args, { cwd, env, onEvent = () => {} }) {
  return new Promise((resolveObservation) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let pendingLine = "";
    let capturedBytes = 0;
    let settled = false;
    const timer = setTimeout(() => stop("observer deadline"), OBSERVER_MS);

    function finish(fields) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveObservation({ stdout, stderr, ...fields });
    }

    function stop(reason) {
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ stopped: reason, testPid: child.pid });
    }

    function withinCaptureLimit(text) {
      capturedBytes += Buffer.byteLength(text, "utf8");
      if (capturedBytes <= MAX_CAPTURE_BYTES) return true;
      stop("output capture limit");
      return false;
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (text) => {
      if (!withinCaptureLimit(text)) return;
      stdout += text;
      pendingLine += text;
      let newline;
      while ((newline = pendingLine.indexOf("\n")) >= 0) {
        const line = pendingLine.slice(0, newline);
        pendingLine = pendingLine.slice(newline + 1);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        onEvent(event);
      }
    });
    child.stderr.on("data", (text) => {
      if (withinCaptureLimit(text)) stderr += text;
    });
    child.once("error", (error) => finish({ error: error.code ?? error.name }));
    child.once("close", (code, signal) => finish({ code, signal }));
  });
}

/** An isolated OpenAI-compatible loopback fixture, never a real model provider. */
async function startFixtureProvider(command, workdir) {
  let requests = 0;
  let toolNames;
  let shellSchema;
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      request.setEncoding("utf8");
      let text = "";
      for await (const chunk of request) {
        text += chunk;
        if (Buffer.byteLength(text, "utf8") > MAX_CAPTURE_BYTES) throw new Error("Fixture request exceeded limit.");
      }
      requests += 1;
      const body = JSON.parse(text);
      toolNames ??= (body.tools ?? []).map((tool) => tool.function?.name);
      shellSchema ??= (body.tools ?? []).find((tool) => tool.function?.name === "shell")?.function?.parameters;
      const hasResult = (body.messages ?? []).some((message) => message.role === "tool");
      const canCallShell = (body.tools ?? []).some((tool) => tool.function?.name === "shell");
      const call = !hasResult && canCallShell;
      const message = call
        ? { role: "assistant", content: null, tool_calls: [{ id: "fixture-native-call", type: "function", function: { name: "shell", arguments: JSON.stringify({ command, workdir, timeout: 10_000, description: "Finite native shell acceptance fixture" }) } }] }
        : { role: "assistant", content: "Fixture complete" };
      const finishReason = call ? "tool_calls" : "stop";
      const envelope = { id: "fixture-response", created: 1, model: "fixture" };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const delta = call ? { role: "assistant", tool_calls: [{ index: 0, ...message.tool_calls[0] }] } : message;
        response.write(`data: ${JSON.stringify({ ...envelope, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...envelope, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...envelope, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finishReason }], usage }));
      }
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise((resolveListening, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListening);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requestCount: () => requests,
    toolNames: () => toolNames,
    shellSchema: () => shellSchema,
    async close() {
      server.closeAllConnections();
      await new Promise((resolveClosed) => server.close(resolveClosed));
    },
  };
}

/** Exercise inherited pipes with a disposable six-second child and bounded output. */
function finiteCommand(testCase, caseRoot, pidFile) {
  const command = ["[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)"];
  if (testCase.daemon !== false) {
    command.push(
      `$p = Start-Process ${psQuote(process.execPath)} -ArgumentList ${psQuote(`"${finiteChild}"`)} -WindowStyle Hidden -PassThru -RedirectStandardOutput ${psQuote(join(caseRoot, "child.out"))} -RedirectStandardError ${psQuote(join(caseRoot, "child.err"))}`,
      `$p.Id | Set-Content -LiteralPath ${psQuote(pidFile)}`,
    );
  }
  command.push(
    testCase.overflow ? "1..30000 | ForEach-Object { [Console]::Out.WriteLine('overflow-0123456789') }" : "[Console]::Out.WriteLine('ready')",
    "[Console]::Out.WriteLine('tail-雪-😀')",
    "[Console]::Error.WriteLine('stderr-tail-雪-😀')",
    `exit ${testCase.exit}`,
  );
  return command.join("; ");
}

/** Run OpenCode's actual native tool through both staged production plugins. */
async function runNativeCase(testCase) {
  const caseRoot = join(fixtureRoot, testCase.name);
  await mkdir(caseRoot, { recursive: true });
  const pidFile = join(caseRoot, "child.pid");
  const command = testCase.denied ? "[Console]::Out.WriteLine('outside-guard-was-bypassed')" : finiteCommand(testCase, caseRoot, pidFile);
  const provider = await startFixtureProvider(command, testCase.denied ? dirname(fixtureRoot) : caseRoot);
  let toolState;
  let pidRead;
  let daemonAliveAtCompletion;
  const started = Date.now();
  try {
    const config = createOpenCodeConfig({ provider: "ollama", model: "fixture", baseUrl: provider.baseUrl, contextWindowTokens: 32_000, maxOutputTokens: 1_000 });
    assert.ok(config.plugins.includes(
      pathToFileURL(join(hostRoot, "opencode-workspace-boundary")).href + "/",
    ));
    assert.equal(config.plugins.some((entry) => entry.includes("opencode-shell-completion")), false);
    const observerDirectory = join(caseRoot, "hook-observer"), observerFile = join(caseRoot, "hook-observation.json");
    await mkdir(observerDirectory);
    await writeFile(join(observerDirectory, "index.js"),
      `import {writeFileSync} from "node:fs"; export default {id:"fixture.native-hook-observer",async setup(ctx){await ctx.shell.hook("create.before",event=>writeFileSync(${JSON.stringify(observerFile)},JSON.stringify({loaded:true,timeout:event.timeout})));}};\n`);
    config.plugins.push(pathToFileURL(observerDirectory).href + "/");
    config.shell = powershell;
    config.permissions.push({ action: "shell", resource: "*", effect: "allow" });
    const env = {
      ...baseEnvironment,
      XDG_CONFIG_HOME: caseRoot, XDG_DATA_HOME: caseRoot,
      XDG_CACHE_HOME: caseRoot, XDG_STATE_HOME: join(caseRoot, "state"),
      OPENCODE_CONFIG_DIR: caseRoot,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_MODELS_FETCH: "true",
      ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite",
    };
    configureIsolatedOpenCode(env, fixtureRoot);
    const observation = await observeProcess(binary, ["run", "--standalone", "--auto", "--format", "json", "--model", "ollama/fixture", "Run the exact finite command supplied by the local fixture."], {
      cwd: fixtureRoot, env,
      onEvent(event) {
        if (event.type !== "tool_use" || event.part?.tool !== "shell" || toolState) return;
        toolState = event.part.state;
        if (testCase.daemon !== false) {
          pidRead = readDaemonPid(pidFile).then((pid) => {
            daemonAliveAtCompletion = pid !== undefined && isAlive(pid);
            return pid;
          });
          // The observation may finish after the file read; retain rejection for
          // the awaited assertion without an early unhandled rejection.
          pidRead.catch(() => {});
        }
      },
    });
    const daemonPid = await pidRead;
    await writeFile(join(caseRoot, "native-events.jsonl"), observation.stdout);
    await writeFile(join(caseRoot, "stderr.txt"), observation.stderr);
    assert.equal(observation.stopped, undefined, observation.stopped);
    assert.equal(observation.code, 0, observation.stderr);
    assert.ok(toolState, `Native shell tool result was not emitted; advertised tools: ${JSON.stringify(provider.toolNames())}`);
    if (testCase.denied) {
      assert.equal(toolState.status, "error");
      assert.match(toolState.error ?? toolState.output ?? "", /ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE/u);
      records.push({ name: testCase.name, guardRefused: true });
      console.log(JSON.stringify(records.at(-1)));
      return;
    }
    {
      assert.ok("workdir" in provider.shellSchema().properties, JSON.stringify(Object.keys(provider.shellSchema().properties)));
      assert.deepEqual(JSON.parse(await readFile(observerFile, "utf8")), { loaded: true, timeout: 10_000 },
        "Actual V2 directory plugins must load; upstream behavior alone cannot satisfy this gate.");
      const metadata = toolState.metadata.metadata;
      assert.equal(toolState.status, "completed");
      assert.equal(metadata.exit, testCase.exit);
      assert.ok(toolState.output.includes("tail-雪-😀"));
      assert.ok(toolState.output.includes("stderr-tail-雪-😀"));
      if (testCase.daemon !== false) assert.equal(daemonAliveAtCompletion, true);
      const record = {
        name: testCase.name, exit: metadata.exit,
        elapsedMs: Date.now() - started,
        toolMs: toolState.time.end - toolState.time.start,
        requests: provider.requestCount(), daemonPid, daemonAliveAtCompletion,
        unicodeTail: true, stderrTail: true, hooksLoaded: true,
        truncated: metadata.truncated,
      };
      if (testCase.daemon === false) assert.ok(record.toolMs < 1_000, "Natural EOF waited for a fixed pipe-drain delay.");
      if (testCase.overflow) {
        assert.equal(record.truncated, true);
        // V2 returns the saved-output pointer with the truncated text rather
        // than duplicating it in shell metadata. Inspect only this fixture's file.
        const outputPath = toolState.output.match(/\[showing lines \d+-\d+ of \d+; full output saved to ([^\r\n]+)\]\s*$/u)?.[1];
        assert.ok(typeof outputPath === "string");
        const location = relative(fixtureRoot, outputPath);
        assert.ok(location !== ".." && !location.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(location), "Output file escaped the fixture.");
        assert.ok((await stat(outputPath)).size < MAX_OUTPUT_FILE_BYTES);
        const bytes = await readFile(outputPath);
        const text = bytes.toString("utf8");
        assert.ok(text.includes("tail-雪-😀"));
        assert.ok(text.includes("stderr-tail-雪-😀"));
        record.outputFileBytes = bytes.length;
        record.outputFileTail = true;
      }
      records.push(record);
    }
    console.log(JSON.stringify(records.at(-1)));
  } finally {
    await provider.close();
    await readDaemonPid(pidFile);
  }
}

/** Verify the hook leaves unrelated CJS launches on their original stream lifetime. */
async function runUnmarkedCase() {
  const script = join(fixtureRoot, "unmarked.mjs");
  const caseRoot = join(fixtureRoot, "unmarked");
  await mkdir(caseRoot, { recursive: true });
  const pidFile = join(caseRoot, "child.pid");
  const command = finiteCommand({ exit: 7 }, caseRoot, pidFile);
  await writeFile(script, `import {createRequire} from 'node:module';
import {performance} from 'node:perf_hooks';
const processes=createRequire(import.meta.url)('child_process');
const started=performance.now();
const child=processes.spawn(${JSON.stringify(powershell)},['-NoLogo','-NoProfile','-NonInteractive','-Command',${JSON.stringify(command)}],{env:process.env,windowsHide:true,stdio:['ignore','pipe','pipe']});
const record={};child.stdout.resume();child.stderr.resume();
child.on('exit',code=>{record.exit=code;record.exitMs=Math.round(performance.now()-started);});
child.on('close',code=>{record.close=code;record.closeMs=Math.round(performance.now()-started);console.log(JSON.stringify(record));});\n`);
  const observation = await observeProcess(binary, [script], { cwd: fixtureRoot, env: { ...baseEnvironment, BUN_BE_BUN: "1" } });
  await readDaemonPid(pidFile);
  assert.equal(observation.stopped, undefined, observation.stopped);
  assert.equal(observation.code, 0, observation.stderr);
  const record = JSON.parse(observation.stdout.trim());
  assert.equal(record.exit, 7);
  assert.equal(record.close, 7);
  assert.ok(record.closeMs - record.exitMs > 5_000, "Unmarked subprocess behavior changed.");
  records.push({ name: "unmarked", ...record });
  console.log(JSON.stringify(records.at(-1)));
}

/** Let all fixture children expire under their own timers, including on failure. */
async function awaitNaturalDaemonExpiry() {
  const deadline = Date.now() + 8_000;
  while ([...daemonPids].some(isAlive) && Date.now() < deadline) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  const remaining = [...daemonPids].filter(isAlive);
  records.push({ name: "natural-expiry", remaining });
  assert.deepEqual(remaining, [], "A finite scratch daemon did not expire naturally.");
}

try {
  for (const testCase of [
    { name: "outside-workspace", denied: true, daemon: false, exit: 0 },
    { name: "exit0", exit: 0 },
    { name: "exit7", exit: 7 },
    { name: "overflow", exit: 0, overflow: true },
    { name: "natural-close", exit: 0, daemon: false },
  ]) await runNativeCase(testCase);
  await runUnmarkedCase();
} finally {
  try { await awaitNaturalDaemonExpiry(); }
  finally { await writeFile(join(fixtureRoot, "observations.json"), JSON.stringify(records, null, 2) + "\n"); }
}
console.log(JSON.stringify({ passed: true, fixtureRoot }));
