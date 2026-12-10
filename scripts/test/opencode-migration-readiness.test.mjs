/** FR-RUNTIME-005/008: migration precedes retained ACP lookup, using only the provider's durable completion proof. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { awaitOpenCodeMigration, migrationEndpoint, openCodeMigrationRequired, prepareOpenCodeMigration } from "../../integrations/acp/runtime-host/open-code-migration.js";

function processFixture({ closeOnEnd = true, ready = '{"url":"http://127.0.0.1:43210"}\n' } = {}) {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.exitCode = null;
  let kills = 0;
  const close = () => { if (child.exitCode !== null) return; child.exitCode = 0; child.emit("close", 0); };
  if (closeOnEnd) child.stdin.once("finish", close);
  child.kill = () => { kills++; close(); return true; };
  return { child, start() { process.nextTick(() => child.stdout.write(ready)); return child; }, get kills() { return kills; } };
}

test("FR-RUNTIME-005/008: missing/empty/completed databases skip preflight; partial V2 projections still require migration", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-migration-proof-"));
  const environment = { XDG_DATA_HOME: root };
  try {
    assert.equal(await openCodeMigrationRequired({}), false);
    assert.equal(await openCodeMigrationRequired(environment), false);
    await mkdir(path.join(root, "opencode"));
    const db = new DatabaseSync(path.join(root, "opencode", "opencode.db"));
    try {
      db.exec("CREATE TABLE session (id TEXT PRIMARY KEY); CREATE TABLE session_v2 (id TEXT PRIMARY KEY)");
      assert.equal(await openCodeMigrationRequired(environment), false);
      db.exec("INSERT INTO session VALUES ('retained'); INSERT INTO session_v2 VALUES ('retained')");
      assert.equal(await openCodeMigrationRequired(environment), true, "a V2 table or retained ID is no completion proof");
      db.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT); INSERT INTO kv VALUES ('migration.v1-v2','{\"phase\":\"sessions\",\"cursor\":\"retained\"}')");
      assert.equal(await openCodeMigrationRequired(environment), true, "an interrupted migration resumes");
      db.exec("UPDATE kv SET value='{\"phase\":\"completed\"}'");
      assert.equal(await openCodeMigrationRequired(environment), false, "the native durable completion proof avoids future coldstarts");
    } finally { db.close(); }
    await assert.rejects(openCodeMigrationRequired({ ...environment, OPENCODE_DB: path.join(root, "..", "outside.db") }), /MIGRATION_SCOPE_INVALID/);
    assert.equal(await openCodeMigrationRequired({ ...environment, OPENCODE_DB: ":memory:" }), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("FR-RUNTIME-008/009: progress is polled until completion; native failure is returned without its prose", async () => {
  const controller = new AbortController();
  const states = [{ status: "required" }, { status: "running", progress: { numerator: 1, denominator: 2 } }, { status: "completed" }];
  const waits = [];
  await awaitOpenCodeMigration({ signal: controller.signal, readStatus: async () => states.shift(), pause: async ms => { waits.push(ms); } });
  assert.equal(states.length, 0);
  assert.equal(waits.length, 2);
  await assert.rejects(awaitOpenCodeMigration({ signal: controller.signal,
    readStatus: async () => ({ status: "error", error: "private-path-and-record" }) }), error => error.code === "ACP_RUNTIME_OPENCODE_MIGRATION_FAILED" && !error.message.includes("private"));
  for (const state of [undefined, {}, { status: "unknown" }]) await assert.rejects(awaitOpenCodeMigration({ signal: controller.signal,
    readStatus: async () => state }), /MIGRATION_PROTOCOL_INVALID/);
  const abort = new AbortController();
  const stopped = awaitOpenCodeMigration({ signal: abort.signal, readStatus: async () => new Promise(() => {}) });
  abort.abort(new Error("fixture-abort"));
  await assert.rejects(stopped, /fixture-abort/);
});

test("FR-RUNTIME-005/008: preflight owns the exact executable, private loopback auth and process cleanup on every outcome", async () => {
  const environment = { XDG_DATA_HOME: "/isolated", OPENCODE_PASSWORD: "ambient-must-not-win" };
  const fixture = processFixture(); let launched;
  assert.equal(await prepareOpenCodeMigration({ adapterEntry: "exact-opencode.exe", environment, required: async () => false,
    spawnProcess: () => { throw new Error("must not start"); } }), false);
  assert.equal(await prepareOpenCodeMigration({ adapterEntry: "exact-opencode.exe", environment, required: async () => true,
    spawnProcess: (command, args, options) => { launched = { command, args, options }; return fixture.start(); },
    fetchStatus: async (url, options) => {
      assert.equal(url, "http://127.0.0.1:43210/api/experimental/migration/v1");
      assert.equal(options.redirect, "error");
      assert.match(options.headers.Authorization, /^Basic /);
      assert.notEqual(launched.options.env.OPENCODE_PASSWORD, environment.OPENCODE_PASSWORD);
      assert.equal(Buffer.from(options.headers.Authorization.slice(6), "base64").toString(), "opencode:" + launched.options.env.OPENCODE_PASSWORD);
      return Response.json({ status: "completed" });
    } }), true);
  assert.equal(launched.command, "exact-opencode.exe");
  assert.deepEqual(launched.args, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"]);
  assert.equal(launched.options.windowsHide, true);
  assert.equal(fixture.child.stdin.writableEnded, true);
  assert.equal(fixture.child.exitCode, 0);
  assert.equal(fixture.kills, 0);
  for (const outcome of ["migration-failed", "invalid-ready", "timeout", "cancel", "oversized-status"]) {
    const owned = processFixture({ closeOnEnd: false, ...(outcome === "invalid-ready" ? { ready: '{"url":"https://outside.invalid/"}\n' } : {}) });
    const abort = new AbortController();
    const operation = prepareOpenCodeMigration({ adapterEntry: "exact-opencode.exe", environment, required: async () => true,
      timeoutMs: 25, stopMs: 25, signal: abort.signal, spawnProcess: () => owned.start(),
      fetchStatus: async () => {
        if (outcome === "timeout" || outcome === "cancel") return new Promise(() => {});
        if (outcome === "oversized-status") return new Response("x".repeat(16 * 1024 + 1));
        return Response.json({ status: "error", error: "private-provider-detail" });
      } });
    if (outcome === "cancel") process.nextTick(() => abort.abort());
    // AbortSignal.timeout timers are unref'ed; a real child keeps the process live, whereas this fake needs an owned handle.
    const keepAlive = setInterval(() => {}, 1000);
    try { await assert.rejects(operation, error => /^ACP_RUNTIME_OPENCODE_MIGRATION_/.test(error.code) && !error.message.includes("private")); }
    finally { clearInterval(keepAlive); }
    assert.equal(owned.child.stdin.writableEnded, true, outcome);
    assert.equal(owned.kills, 1, outcome);
    assert.equal(owned.child.exitCode, 0, outcome);
  }
  for (const outcome of ["timeout", "cancel"]) {
    const abort = new AbortController();
    const operation = prepareOpenCodeMigration({ adapterEntry: "exact-opencode.exe", environment,
      timeoutMs: 25, signal: abort.signal, required: () => new Promise(() => {}),
      spawnProcess: () => { throw new Error("probe did not admit a process"); } });
    if (outcome === "cancel") process.nextTick(() => abort.abort());
    const keepAlive = setInterval(() => {}, 1000);
    try { await assert.rejects(operation, error => error.code === `ACP_RUNTIME_OPENCODE_MIGRATION_${outcome.toUpperCase()}${outcome === "cancel" ? "LED" : ""}`); }
    finally { clearInterval(keepAlive); }
  }
  for (const line of ['not JSON','{"url":"http://localhost:43210"}','{"url":"http://127.0.0.1:43210/?token=private"}','{"url":"http://user:secret@127.0.0.1:43210"}']) {
    assert.throws(() => migrationEndpoint(line), /MIGRATION_PROTOCOL_INVALID/);
  }
});


test("FR-RUNTIME-008/009: closing the ACPX stdin lease during migration releases its exact owned server", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-migration-lease-"));
  const pidFile = path.join(root, "owned.pid");
  let shim, ownedPid;
  const live = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    await mkdir(path.join(root, "data", "opencode"), { recursive: true });
    const db = new DatabaseSync(path.join(root, "data", "opencode", "opencode.db"));
    db.exec("CREATE TABLE session(id TEXT PRIMARY KEY); INSERT INTO session VALUES ('fixture')"); db.close();
    await writeFile(path.join(root, "serve"), `const fs=require('node:fs');const http=require('node:http');
fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify({status:'running'}));});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({url:'http://127.0.0.1:'+server.address().port})));
process.stdin.resume();process.stdin.on('end',()=>server.close(()=>process.exit(0)));`);
    const environment = Object.fromEntries(["SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP"].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    const shimFile = fileURLToPath(new URL("../../integrations/acp/runtime-host/acp-adapter-shim.js", import.meta.url));
    shim = spawn(process.execPath, [shimFile, "opencode", process.execPath, "acp"], {
      cwd: root, env: { ...environment, XDG_DATA_HOME: path.join(root, "data") }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(shim, "close");
    let stderr = ""; shim.stderr.on("data", value => { stderr = (stderr + value).slice(-8192); });
    shim.stdout.resume();
    shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } }) + "\n");
    const end = Date.now() + 5000;
    while (ownedPid === undefined && Date.now() < end) {
      try { ownedPid = Number(await readFile(pidFile, "utf8")); } catch { await delay(10); }
    }
    assert.ok(Number.isSafeInteger(ownedPid) && ownedPid > 0, "the exact preflight server was admitted");
    shim.stdin.end();
    const result = await Promise.race([closed, delay(5000).then(() => { throw new Error("shim did not close"); })]);
    assert.equal(result[0], 1);
    assert.match(stderr, /ACP_RUNTIME_OPENCODE_MIGRATION_CANCELLED/);
    assert.equal(live(ownedPid), false, "EOF cancelled and joined the owned native server before the shim exited");
  } finally {
    if (shim?.exitCode === null) shim.kill();
    if (ownedPid && live(ownedPid)) process.kill(ownedPid);
    await rm(root, { recursive: true, force: true });
  }
});
