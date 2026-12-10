/** FR-RUNTIME-008/009: actual Windows clock pipes and runtime shutdown, using only the tiny test supervisor. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import test from "node:test";
import { createNativeAwakeClock } from "../../../integrations/acp/runtime-host/native-awake-clock.js";
import { startRuntimeService } from "../../../integrations/acp/runtime-host/runtime-service.js";
import { prepareNativeCommandTestSupervisor } from "./native-command-fixture.mjs";

let testSupervisor;
/** Never select an ambient installed app executable: this regression compiles the maintained native module alone. */
function supervisor() {
  if (testSupervisor !== undefined) return testSupervisor;
  const environment = { ...process.env };
  delete environment.ORCHESTRA_ACP_PROCESS_SUPERVISOR;
  testSupervisor = prepareNativeCommandTestSupervisor({ environment });
  return testSupervisor;
}

/** Await a process/transport boundary without leaving a live timeout after it settles. */
async function bounded(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

test("P10SLEEPAWAREIDLE-01/FR-RUNTIME-008: native awake clock preserves identity, bounded input and headless EOF", { timeout: 150_000 }, t => {
  if (process.platform !== "win32") { t.skip("Windows native awake clock contract"); return; }
  const executable = supervisor();
  const run = (input, extra = []) => spawnSync(executable, ["--supervise-acp-runtime", "--awake-clock", ...extra], {
    input, encoding: "utf8", timeout: 5_000, windowsHide: true, shell: false,
  });
  const valid = run('{"requestId":1}\n{"requestId":9007199254740991}\n');
  assert.equal(valid.error, undefined);
  assert.equal(valid.status, 0, valid.stderr);
  const samples = valid.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(samples.map(value => value.requestId), [1, Number.MAX_SAFE_INTEGER]);
  assert.ok(samples.every(value => Number.isSafeInteger(value.awakeMilliseconds) && value.awakeMilliseconds >= 0));
  assert.ok(samples[1].awakeMilliseconds >= samples[0].awakeMilliseconds);
  assert.deepEqual(Object.keys(samples[0]).sort(), ["awakeMilliseconds", "requestId"]);
  const eof = run("");
  assert.equal(eof.status, 0); assert.equal(eof.stdout, "");
  for (const [input, extra, reason] of [
    ['{"requestId":1,"command":"private-canary"}\n', [], "ACP_AWAKE_CLOCK_REQUEST_INVALID"],
    [" ".repeat(257), [], "ACP_AWAKE_CLOCK_REQUEST_TOO_LARGE"],
    ["", ["unexpected"], "ACP_PROCESS_COMMAND_INVALID"],
  ]) {
    const refused = run(input, extra);
    assert.equal(refused.error, undefined);
    assert.equal(refused.status, 70);
    assert.equal(refused.stdout, "");
    assert.equal(refused.stderr.trim(), reason);
  }
});

test("P10SLEEPAWAREIDLE-01/FR-RUNTIME-008: stopping the runtime closes its actual native awake-clock child", { timeout: 150_000 }, async t => {
  if (process.platform !== "win32") { t.skip("Windows native awake clock ownership"); return; }
  const executable = supervisor();
  const root = await mkdtemp(join(tmpdir(), "orchestra-native-awake-"));
  const sample = Promise.withResolvers(), helperClosed = Promise.withResolvers();
  let runtime, nativeClock, helper, closeCalls = 0;
  t.after(async () => {
    try { await runtime?.stop(); }
    finally {
      nativeClock?.close();
      if (helper) await bounded(helperClosed.promise, 2_000, "Native clock cleanup did not close its child");
      const actual = await realpath(root);
      const suffix = relative(await realpath(tmpdir()), actual);
      assert.ok(!isAbsolute(suffix) && /^orchestra-native-awake-[^\\/]+$/u.test(suffix));
      await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  const runtimeEntry = join(root, "fixture-host.mjs");
  await writeFile(runtimeEntry, `import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line);
 if(request.params?.testEvent) process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',...request.params.testEvent})+'\\n');
 process.stdout.write(JSON.stringify({protocolVersion:'orchestra.acp-runtime-host.v1',kind:'response',id:request.id,ok:true,result:{}})+'\\n');
});`);
  const binding = { tenantId: "test", projectId: "awake-clock", attemptId: "owned-fixture" };
  const environment = Object.fromEntries(["SystemRoot", "SYSTEMROOT", "COMSPEC", "PATH", "Path", "TEMP", "TMP", "USERPROFILE"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  runtime = await startRuntimeService({ binding, instanceId: "awake-fixture", configurationDigest: "awake-fixture-v1",
    token: "native-awake-fixture-runtime-auth", descriptorPath: join(root, "descriptor.json"), executable: process.execPath,
    runtimeEntry, cwd: root, environment: { ...environment, ORCHESTRA_ACP_AGENT: "claude" },
    supervision: { executable, receiptPath: join(root, "process-owner.json") },
  }, { awakeClockFactory: options => {
    nativeClock = createNativeAwakeClock({ ...options, spawn: (program, args, spawnOptions) => {
      assert.equal(program, executable);
      assert.deepEqual(args, ["--supervise-acp-runtime", "--awake-clock"]);
      assert.equal(helper, undefined, "One native clock reader belongs to this runtime");
      helper = spawn(program, args, spawnOptions);
      helper.once("close", (...outcome) => helperClosed.resolve(outcome));
      return helper;
    } });
    return {
      async readNow() { const value = await nativeClock.readNow(); sample.resolve(value); return value; },
      close() { closeCalls += 1; nativeClock.close(); },
    };
  } });
  const post = async (path, body, lease) => {
    const response = await fetch(`${runtime.baseUrl}${path}`, { method: "POST", headers: {
      Authorization: "Bearer native-awake-fixture-runtime-auth", "Content-Type": "application/json",
      ...(lease === undefined ? {} : { "x-orchestra-runtime-lease": lease }),
    }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const { lease } = await post("/runtime/v1/attach", { binding, configurationDigest: "awake-fixture-v1", controllerId: "controller:awake-fixture" });
  const identity = { sessionKey: "fixture-session", requestId: "fixture-turn" };
  await post("/runtime/v1/request", { method: "turn.start", params: identity }, lease);
  await post("/runtime/v1/request", { method: "models.list", params: { testEvent: {
    kind: "turn.event", ...identity, event: { type: "status", tag: "prompt_started" },
  } } }, lease);
  assert.ok(Number.isSafeInteger(await bounded(sample.promise, 5_000, "The runtime never sampled its native awake clock")));
  assert.ok(helper.pid > 0);
  assert.equal(helper.exitCode, null, "The runtime owns a live reader before shutdown");
  assert.equal(closeCalls, 0);
  assert.equal(runtime.state.events(0).some(frame => frame.payload.kind === "turn.failure"), false);
  await runtime.stop();
  await bounded(helperClosed.promise, 2_000, "runtime.stop() leaked its native awake-clock child");
  assert.equal(closeCalls, 1, "Shutdown explicitly releases the private native clock");
  assert.ok(helper.exitCode !== null || helper.signalCode !== null);
  await assert.rejects(nativeClock.readNow(), error => error.code === "NATIVE_AWAKE_CLOCK_CLOSED");
  await runtime.stop();
  assert.equal(closeCalls, 1, "Repeated shutdown neither leaks nor recloses the channel");
});
