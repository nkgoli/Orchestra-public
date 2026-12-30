/** FR-RUNTIME-008/009: the host, not startup heuristics, decides whether a retained ACP turn is idle. */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { RuntimeServiceState } from "../../integrations/acp/runtime-host/runtime-service-state.js";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

test("Windows lease loss releases only the idle adapter's file lock and preserves its saved edits",
  { skip: process.platform !== "win32", timeout: 30_000 }, async t => {
    const { DatabaseSync } = await import("node:sqlite");
    const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-acp-lock-"));
    const hosts = [];
    t.after(async () => {
      await Promise.all(hosts.map(host => host.stop()));
      assert.equal(dirname(await realpath(root)), await realpath(tmpdir()));
      await rm(root, { recursive: true, force: true });
    });

    // Each real adapter child owns its own Windows SQLite file lock. Save an
    // edit before taking the lock so interruption cannot pass by recreating it.
    const entry = join(root, "adapter.mjs");
    await writeFile(entry, `import { DatabaseSync } from "node:sqlite";
      import { createInterface } from "node:readline";
      const db = new DatabaseSync(process.env.FIXTURE_FILE);
      db.exec("CREATE TABLE edits(saved TEXT); INSERT INTO edits VALUES ('keep my changes'); BEGIN EXCLUSIVE");
      createInterface({ input: process.stdin }).on("line", line => {
        const { id } = JSON.parse(line);
        process.stdout.write(JSON.stringify({ protocolVersion: "orchestra.acp-runtime-host.v1",
          kind: "response", id, ok: true, result: { pid: process.pid, status: "accepted" } }) + "\\n");
      });`);
    const file = id => join(root, id + ".db");
    const endpoints = [];
    for (const projectId of ["idle", "active"]) {
      const binding = { tenantId: "local", projectId, attemptId: projectId };
      const host = await startRuntimeService({ binding, instanceId: projectId, configurationDigest: "digest",
        token: "fixture", descriptorPath: join(root, projectId + ".json"), executable: process.execPath,
        runtimeEntry: entry, cwd: root, environment: { FIXTURE_FILE: file(projectId) } });
      hosts.push(host);
      endpoints.push({ baseUrl: host.baseUrl, binding });
    }

    // The controller acquires both leases, starts one turn and exits without
    // detaching. Neither the test nor the controller signals an adapter.
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      const pids = [];
      for (const {baseUrl, binding} of JSON.parse(process.argv[1])) {
        const post = async (path, body, lease) => {
          const response = await fetch(baseUrl + "/runtime/v1/" + path, { method: "POST",
            headers: { Authorization: "Bearer fixture", "Content-Type": "application/json",
              ...(lease ? { "x-orchestra-runtime-lease": lease } : {}) }, body: JSON.stringify(body) });
          if (!response.ok) throw Error("Fixture request failed " + response.status);
          return response.json();
        };
        const { lease } = await post("attach", { binding, configurationDigest: "digest",
          controllerId: "fixture", controllerPid: process.pid });
        const { result } = await post("request", { method: binding.projectId === "active" ? "turn.start" : "health",
          params: { sessionKey: "manager", requestId: "work", text: "fixture" } }, lease);
        pids.push(result.pid);
      }
      console.log(JSON.stringify(pids));`, JSON.stringify(endpoints)], { cwd: root, env: {}, windowsHide: true, timeout: 10_000 });
    const [idlePid, activePid] = JSON.parse(stdout);
    const readSaved = id => {
      const db = new DatabaseSync(file(id), { readOnly: true });
      try { return db.prepare("SELECT saved FROM edits").get().saved; }
      finally { db.close(); }
    };
    for (const id of ["idle", "active"]) assert.throws(() => readSaved(id), { errcode: 5 }); // SQLITE_BUSY
    assert.equal(hosts[1].state.status().state, "working");
    for (const host of hosts) {
      host.state.now = () => Date.now() + 16_000;
      assert.equal(host.state.orphaned(), true);
    }
    // Only accelerate lease expiry. Let the actual heartbeat decide whom to stop.
    const active = hosts[1].state;
    const inspected = Promise.withResolvers();
    const canRetire = active.canRetire.bind(active);
    active.canRetire = () => {
      const decision = canRetire();
      inspected.resolve(decision);
      return decision;
    };
    assert.equal(await inspected.promise, false, "the active host also ran its heartbeat");
    const deadline = performance.now() + 6_000;
    let closed = false;
    while (!closed && performance.now() < deadline) {
      try {
        const probe = await fetch(hosts[0].baseUrl, { signal: AbortSignal.timeout(1000) });
        await probe.body?.cancel();
      } catch (error) {
        if (error.cause?.code === "ECONNREFUSED") closed = true;
        else if (!["UND_ERR_SOCKET", "ECONNRESET"].includes(error.cause?.code)) throw error;
      }
      if (!closed) await delay(100);
    }
    assert.ok(closed, "the idle listener closed");
    assert.throws(() => process.kill(idlePid, 0), { code: "ESRCH" });
    assert.equal(readSaved("idle"), "keep my changes");
    assert.equal(process.kill(activePid, 0), true);
    assert.throws(() => readSaved("active"), { errcode: 5 });
    const response = await fetch(hosts[1].baseUrl + "/runtime/v1/attach", {
      method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" },
      body: JSON.stringify({ binding: endpoints[1].binding, configurationDigest: "digest",
        controllerId: "replacement", controllerPid: process.pid }), signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status.state, "working");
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
