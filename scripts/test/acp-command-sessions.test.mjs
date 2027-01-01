/** FR-TOOL-001/FR-RUNTIME-008: background command identity, output bounds and owned cleanup. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommandSessions } from "../../integrations/acp/runtime-host/command-sessions.js";
import { RUNTIME_LIMIT_DEFAULTS } from "../../integrations/acp/runtime-host/runtime-limits.js";
import { FakeCommandProcesses, fakeDeadlineClock } from "../../testkit/src/fake-command-process.mjs";
import { startManagedCommand } from "../../app/src-tauri/scripts/managed-command-process.mjs";

async function fixture(t, limits = {}, expectStopUnconfirmed = false) {
  const directory = await mkdtemp(join(tmpdir(), "orchestra-command-tests-"));
  const processes = new FakeCommandProcesses(), clock = fakeDeadlineClock();
  const options = { root: join(directory, "commands"), cwd: directory,
    environment: { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readWrite" },
    limits: { ...RUNTIME_LIMIT_DEFAULTS, ...limits }, launch: processes.launch, ...clock };
  const commands = new CommandSessions(options);
  t.after(async () => {
    try {
      if (expectStopUnconfirmed) await assert.rejects(commands.close(), /COMMAND_PROCESS_STOP_UNCONFIRMED/u);
      else await commands.close();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { commands, processes, clock, options };
}

test("concurrent calls with one request key launch once and return a pollable session", async t => {
  const { commands, processes, clock } = await fixture(t);
  const input = { requestKey: "build", command: "build the assigned project", yieldMs: 0 };
  const [first, second] = await Promise.all([commands.execute(input), commands.execute(input)]);
  assert.equal(first.commandId, second.commandId); assert.equal(first.state, "running");
  assert.equal(processes.launches.length, 1);
  assert.equal((await commands.poll({ ...first, waitMs: 0 })).state, "running");
  await assert.rejects(commands.execute({ ...input, command: "other work" }), /COMMAND_REQUEST_KEY_CONFLICT/u);
  processes.launches[0].output("build complete\n"); processes.launches[0].complete();
  assert.equal((await commands.poll(first)).state, "completed");
  assert.equal(commands.log(first).text, "build complete\n");
  assert.equal(clock.pendingCount, 0);
});

test("bounded logs expose truncation and byte cursors without flooding poll results", async t => {
  const { commands, processes } = await fixture(t, { commandOutputBytes: 8 });
  const session = await commands.execute({ requestKey: "output", command: "test", yieldMs: 0 });
  processes.launches[0].output("0123456789abcdefgh");
  assert.deepEqual(commands.log(session), { commandId: session.commandId, offset: 10, nextOffset: 18, lostBytes: 10, text: "abcdefgh" });
  processes.launches[0].output("ij", "stderr");
  assert.equal(commands.log({ ...session, offset: 18 }).text, "ij");
  assert.equal((await commands.poll({ ...session, waitMs: 0 })).text, undefined);
  assert.throws(() => commands.log({ ...session, offset: 21 }), /COMMAND_LOG_OFFSET_INVALID/u);
});

test("a readiness poll returns state and new bytes together while an exit poll keeps waiting", async t => {
  const { commands, processes, clock } = await fixture(t, { commandOutputBytes: 8 });
  const session = await commands.execute({ requestKey: "serve", command: "serve", yieldMs: 0 });
  const child = processes.launches[0];
  const exiting = commands.poll(session);
  const ready = commands.poll({ ...session, offset: 0 });
  child.output("boot ready", "stderr");
  const seen = await ready;
  assert.equal(seen.state, "running");
  assert.deepEqual(seen.log, { commandId: session.commandId, offset: 2, nextOffset: 10, lostBytes: 2, text: "ot ready" });
  assert.equal(clock.pendingCount, 2); // Execution deadline and the original exit poll.
  child.output("!");
  const next = await commands.poll({ ...session, offset: seen.log.nextOffset });
  assert.equal(next.log.text, "!");
  const idle = commands.poll({ ...session, offset: next.log.nextOffset, waitMs: 10 });
  clock.advance(10);
  assert.equal((await idle).log.text, "");
  await assert.rejects(commands.poll({ ...session, offset: 12 }), /COMMAND_LOG_OFFSET_INVALID/u);
  const last = commands.poll({ ...session, offset: next.log.nextOffset });
  child.complete();
  assert.equal((await last).state, "completed");
  assert.equal((await exiting).log, undefined);
  assert.equal(clock.pendingCount, 0);
});

test("polling never renews execution time, and missing native stop proof stays explicit", async t => {
  const { commands, processes, clock } = await fixture(t, { backgroundCommandMs: 100 }, true);
  const first = await commands.execute({ requestKey: "deadline", command: "long build", yieldMs: 0 });
  clock.advance(99); await commands.poll({ ...first, waitMs: 0 }); clock.advance(1);
  await commands.kill(first); // Join the already-started timeout cleanup.
  assert.equal((await commands.poll(first)).state, "timedOut"); assert.equal(processes.launches[0].stops, 1);
  const second = await commands.execute({ requestKey: "missing-proof", command: "long test", yieldMs: 0 });
  processes.stopConfirmed = false;
  assert.equal((await commands.kill(second)).state, "stopUnconfirmed");
  assert.equal((await commands.poll(second)).reasonCode, "COMMAND_PROCESS_STOP_UNCONFIRMED");
  await assert.rejects(commands.execute({ requestKey: "unsafe-next-writer", command: "write", yieldMs: 0 }), /COMMAND_PROCESS_STOP_UNCONFIRMED/u);
  assert.equal(processes.launches.length, 2, "missing stop proof cannot authorize another command");
  assert.equal(clock.pendingCount, 0);
});

test("restart retains admission and refuses command replay; read-only sessions cannot launch", async t => {
  const { commands, processes, options } = await fixture(t);
  const input = { requestKey: "once", command: "publish once", yieldMs: 0 };
  const first = await commands.execute(input); processes.launches[0].complete(); await commands.close();
  const replacement = new CommandSessions(options);
  t.after(() => replacement.close());
  assert.deepEqual(await replacement.execute(input), { commandId: first.commandId, state: "outcomeUncertain", outputBytes: 0 });
  assert.equal(processes.launches.length, 1);
  const reader = new CommandSessions({ ...options, environment: { ORCHESTRA_ACP_WORKSPACE_ACCESS: "readOnly" } });
  t.after(() => reader.close());
  await assert.rejects(reader.execute(input), /ACP_RUNTIME_WORKSPACE_READ_ONLY/u);
});

test("parallel admission honors capacity, and cancellation closes pending launch authority", async t => {
  const { commands, processes, clock } = await fixture(t, { backgroundCommandCount: 1 });
  await assert.rejects(commands.execute({ requestKey: "invalid-wait", command: "must not execute", yieldMs: -1 }), /COMMAND_WAIT_INVALID/u);
  assert.equal(processes.launches.length, 0, "invalid input must be rejected before effect admission");
  const results = await Promise.allSettled([commands.execute({ requestKey: "one", command: "one", yieldMs: 0 }),
    commands.execute({ requestKey: "two", command: "two", yieldMs: 0 })]);
  assert.equal(results.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(processes.launches.length, 1);
  await commands.cancel(); assert.equal(processes.launches[0].stops, 1); assert.equal(clock.pendingCount, 0);
  const other = new CommandSessions({ ...((await fixture(t)).options) });
  const pending = other.execute({ requestKey: "cancel-before-launch", command: "must not launch", yieldMs: 0 });
  await other.cancel(); await pending;
  await other.close();
});

test("Windows commands refuse to start without the admitted native Job Object supervisor", () => {
  let spawned = false;
  assert.throws(() => startManagedCommand({ command: "test", cwd: tmpdir(), environment: {}, receiptPath: join(tmpdir(), "proof.json"),
    platform: "win32", spawnProcess: () => { spawned = true; } }), /COMMAND_PROCESS_OWNERSHIP_UNAVAILABLE/u);
  assert.equal(spawned, false);
});
