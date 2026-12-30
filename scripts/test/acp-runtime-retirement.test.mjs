/** FR-RUNTIME-008/009: the host, not startup heuristics, decides whether a retained ACP turn is idle. */
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { RuntimeServiceState } from "../../integrations/acp/runtime-host/runtime-service-state.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRuntimeService } from "../../integrations/acp/runtime-host/runtime-service.js";

test("orphan cleanup requires controller exit, lease expiry and a finished turn, and resets on reattach", () => {
  const gone = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
  assert.equal(gone.status, 0);
  let now = 0;
  const booting = new RuntimeServiceState({ binding: {}, launcherPid: gone.pid, now: () => now, newId: () => "boot" });
  assert.equal(booting.controllerAvailable(), false);
  assert.equal(booting.orphaned(), false);
  now += 16_000;
  assert.equal(booting.orphaned(), true);
  booting.attach("replacement", process.pid);
  now += 16_000;
  assert.equal(booting.orphaned(), false);
  const state = new RuntimeServiceState({ binding: {}, now: () => now, newId: () => "lease" });
  state.attach("first", gone.pid);
  assert.equal(state.orphaned(), false);
  const turn = { sessionKey: "manager", requestId: "work", text: "test" };
  state.admitTurn(turn);
  state.acceptTurn(turn);
  now += 16_000;
  assert.equal(state.orphaned(), true);
  assert.equal(state.canRetire(), false);
  state.observe({ kind: "turn.result", sessionKey: "manager", requestId: "work", result: { status: "completed" } });
  assert.equal(state.canRetire(), true);
  state.attach("next", process.pid);
  now += 16_000;
  assert.equal(state.orphaned(), false);
  state.attach("legacy");
  now += 16_000;
  assert.equal(state.orphaned(), false);
});

test("a result after lease loss stays replayable, then a replacement refuses to repeat that exact request", () => {
  let now = 1;
  const binding = { projectId: "test", attemptId: "owner" };
  const options = { binding, now: () => now, newId: () => "lease" };
  const state = new RuntimeServiceState(options);
  state.attach("first", process.pid);
  const request = { requestId: "request:original", binding };
  const turn = { sessionKey: "manager", requestId: request.requestId, text: "test" };
  state.bindExecution(request);
  state.admitTurn(turn);
  state.acceptTurn(turn);
  now += 20_000;
  state.observe({ kind: "turn.result", sessionKey: "manager", requestId: turn.requestId, result: { status: "completed" } });
  assert.equal(state.canRetire(), false);
  assert.equal(state.restoreExecution(binding, request.requestId).finished, true);
  assert.equal(state.events(0)[0].payload.kind, "turn.result");
  now += 60_000;
  assert.equal(state.canRetire(), true);
  const retiredRequestDigest = state.retirementDigest();
  assert.match(retiredRequestDigest, /^[a-f0-9]{64}$/u);
  const fresh = new RuntimeServiceState({ ...options, retiredRequestDigest });
  assert.throws(() => fresh.restoreExecution(binding, request.requestId), { code: "ACP_RUNTIME_TURN_OUTCOME_UNCERTAIN" });
  assert.throws(() => fresh.bindExecution(request), { code: "ACP_RUNTIME_TURN_OUTCOME_UNCERTAIN" });
  assert.equal(fresh.restoreExecution(binding, "request:new"), undefined);
  fresh.bindExecution({ binding, requestId: "request:new" });
  assert.equal(fresh.restoreExecution(binding, "request:new").finished, false);
});

test("a detached idle host retires after losing its controller without a shutdown request", async t => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-acp-controller-exit-"));
  const descriptorPath = join(root, "connection.json");
  const runtimeEntry = join(root, "idle-host.mjs");
  await writeFile(runtimeEntry, "setInterval(() => {}, 1000);\n");
  const binding = { tenantId: "local", projectId: "project", attemptId: "detached" };
  const gone = spawnSync(process.execPath, ["-e", "process.exit(0)"], { windowsHide: true });
  assert.equal(gone.status, 0);
  const runtime = await startRuntimeService({ binding, instanceId: "lost-controller",
    configurationDigest: "digest", token: "private-test-token", descriptorPath,
    executable: process.execPath, runtimeEntry, cwd: root, environment: {} });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const response = await fetch(`${runtime.baseUrl}/runtime/v1/attach`, {
    method: "POST", headers: { Authorization: "Bearer private-test-token", "Content-Type": "application/json" },
    body: JSON.stringify({ binding, configurationDigest: "digest", controllerId: "gone", controllerPid: gone.pid }),
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(response.status, 200);
  await response.json();
  // Advance only the lease clock. The real heartbeat must close the listener.
  // This test has no native supervisor, so claiming a verified process exit would be incorrect.
  runtime.state.now = () => Date.now() + 16_000;
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    try {
      const probe = await fetch(runtime.baseUrl, { signal: AbortSignal.timeout(1000) });
      await probe.body?.cancel();
    } catch (error) {
      if (error.cause?.code === "ECONNREFUSED") {
        assert.notEqual(JSON.parse(await readFile(descriptorPath, "utf8")).stopped, true);
        return;
      }
      if (error.cause?.code !== "UND_ERR_SOCKET" && error.cause?.code !== "ECONNRESET") throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail("Host listener did not close after controller exit");
});

test("a retired release refuses cleanup while a standalone Manager turn is active", async t => {
  const root = await mkdtemp(join(tmpdir(), "orchestra-acp-retire-contract-"));
  const entry = join(root, "idle-host.mjs");
  await writeFile(entry, "setInterval(() => {}, 1000);\n");
  const binding = { tenantId: "local", projectId: "project", attemptId: "attempt" };
  const runtime = await startRuntimeService({ binding, instanceId: "retirement-contract",
    configurationDigest: "digest", token: "private-test-token", descriptorPath: join(root, "connection.json"),
    executable: process.execPath, runtimeEntry: entry, cwd: root, environment: {} });
  t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
  const post = (body, token = "private-test-token") => fetch(`${runtime.baseUrl}/runtime/v1/retire-idle`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
  });
  const request = { binding, configurationDigest: "digest" };
  assert.equal((await post(request, "wrong-token")).status, 401);
  assert.equal((await post({ ...request, configurationDigest: "changed" })).status, 409);
  const turn = { sessionKey: "manager", requestId: "turn", text: "work" };
  runtime.state.admitTurn(turn);
  runtime.state.acceptTurn(turn);
  const active = await post(request);
  assert.equal(active.status, 409);
  assert.equal((await active.json()).error.code, "ACP_RUNTIME_RETIRE_NOT_IDLE");
  runtime.state.observe({ kind: "turn.result", sessionKey: "manager", requestId: "turn",
    result: { status: "completed" } });
  const idle = await post(request);
  assert.equal(idle.status, 202);
  assert.deepEqual(await idle.json(), { retiring: true });
});
