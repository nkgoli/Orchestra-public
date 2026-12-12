/** Deterministic qualification of the optional, content-free native idle probe. */
import assert from "node:assert/strict";
import { EventEmitter, getEventListeners } from "node:events";
import { join, resolve } from "node:path";
import { observeNativeTaskCheckoutIdle } from "../../../../dist/infrastructure/runtime/native-task-checkout-idle.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const OBSERVATION = { schemaVersion: "orchestra.checkout-idle-observation.v1", idle: true, unknown: false };
const HOST = resolve("native-checkout-idle-fixture");
const INPUT = { workspaceRoot: join(HOST, "project", ".orchestra", "workspaces", "@0123456789012345678"), projectRoot: join(HOST, "project") };

/** Only the addressed synthetic helper can be killed; time never advances implicitly. */
function fixture() {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdout = new EventEmitter();
  const writes = [], launches = [], timers = new Map(), cancelled = [];
  let sequence = 0, kills = 0;
  child.stdin.end = value => { writes.push(value); };
  child.kill = () => { kills++; return true; };
  const options = {
    executable: join(HOST, "orchestra-native.exe"), cwd: HOST, timeoutMs: 5000, stopTimeoutMs: 2000, input: INPUT,
    spawnProcess: (...arguments_) => { launches.push(arguments_); return child; },
    schedule: (run, delay) => { const id = ++sequence; timers.set(id, { run, delay }); return id; },
    unschedule: id => { cancelled.push(id); timers.delete(id); },
  };
  return {
    child, writes, launches, timers, cancelled, options,
    get kills() { return kills; },
    finish(value = OBSERVATION, exitCode = 0) {
      child.stdout.emit("data", Buffer.isBuffer(value) ? value : Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
      child.emit("close", exitCode);
    },
    expire() {
      assert.equal(timers.size, 1);
      const [id, timer] = [...timers][0]; timers.delete(id); timer.run();
    },
  };
}

/** Observe promise state after queued reactions, without advancing a wall clock. */
async function assertPending(pending) {
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "kill/exit alone cannot prove that native directory handles were released");
}

export async function verifyContract() {
  await assertContractCase("FR-RUNTIME-004/NFR-REL-001: maintenance distinguishes an uncertain observation from positive native use after helper close", async () => {
    const unknown = { ...OBSERVATION, idle: false, unknown: true };
    for (const [value, code] of [
      [unknown, "TASK_CHECKOUT_ARCHIVE_OBSERVATION_UNKNOWN"],
      [{ ...unknown, reason: "DIRECTORY_TIMEOUT" }, "TASK_CHECKOUT_PROBE_DIRECTORY_TIMEOUT"],
      [{ ...unknown, reason: "sensitive content" }, "TASK_CHECKOUT_PROBE_INVALID_RESPONSE"],
      [{ ...OBSERVATION, reason: "DIRECTORY_OPEN" }, "TASK_CHECKOUT_PROBE_INVALID_RESPONSE"],
      [{}, "TASK_CHECKOUT_PROBE_INVALID_RESPONSE"], ["malformed", "TASK_CHECKOUT_PROBE_INVALID_RESPONSE"],
    ]) {
      const host = fixture();
      const pending = observeNativeTaskCheckoutIdle({ ...host.options, unknownIsError: true });
      const rejected = assert.rejects(pending, { code });
      host.finish(value); await rejected;
      assert.equal(host.kills, 0); assert.equal(host.timers.size, 0);
    }
    const timeout = fixture();
    const rejected = assert.rejects(observeNativeTaskCheckoutIdle({ ...timeout.options, unknownIsError: true }),
      { code: "TASK_CHECKOUT_PROBE_TIMEOUT" });
    timeout.timers.values().next().value.run(); timeout.finish(); await rejected;
    assert.equal(timeout.kills, 1);
    const busy = fixture(), pending = observeNativeTaskCheckoutIdle({ ...busy.options, unknownIsError: true });
    busy.finish({ ...OBSERVATION, idle: false });
    assert.equal(await pending, false, "a known busy tree retains its ordinary in-use result");
  });

  await assertContractCase("FR-RUNTIME-004/NFR-SEC-001: only the exact hidden native helper receives the bounded stdin request, without ambient credentials", async () => {
    const host = fixture();
    const pending = observeNativeTaskCheckoutIdle(host.options);
    assert.deepEqual(host.launches, [[host.options.executable, ["--supervise-acp-runtime", "--checkout-idle-probe"], {
      cwd: HOST, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: {},
    }]]);
    assert.equal(host.writes.length, 1);
    assert.deepEqual(JSON.parse(host.writes[0]), { schemaVersion: "orchestra.checkout-idle-probe.v1", ...INPUT });
    assert.equal(host.launches[0][1].some(value => value.includes(INPUT.workspaceRoot)), false, "private coordinates stay off the command line");
    assert.equal([...host.timers.values()][0].delay, 5000);
    const bytes = Buffer.from(JSON.stringify(OBSERVATION));
    host.child.stdout.emit("data", bytes.subarray(0, 19));
    host.child.stdout.emit("data", bytes.subarray(19));
    host.child.emit("close", 0);
    assert.equal(await pending, true);
    assert.equal(host.kills, 0); assert.equal(host.timers.size, 0); assert.deepEqual(host.cancelled, [1]);
  });

  await assertContractCase("NFR-REL-001/NFR-SEC-001: malformed, busy, unknown and noncanonical observations never admit cleanup", async () => {
    const invalid = [
      { ...OBSERVATION, idle: false }, { ...OBSERVATION, unknown: true }, { ...OBSERVATION, idle: "true" },
      { ...OBSERVATION, unknown: 0 }, { ...OBSERVATION, schemaVersion: "orchestra.checkout-idle-observation.v0" },
      { ...OBSERVATION, extra: "untrusted output" }, { schemaVersion: OBSERVATION.schemaVersion, idle: true },
      {}, [], null, true, "", "{", `native diagnostic\n${JSON.stringify(OBSERVATION)}`,
      `${JSON.stringify(OBSERVATION)}${JSON.stringify(OBSERVATION)}`,
      Buffer.concat([Buffer.from(JSON.stringify(OBSERVATION)), Buffer.from([0xff])]),
    ];
    for (const value of invalid) {
      const host = fixture(), pending = observeNativeTaskCheckoutIdle(host.options);
      host.finish(value);
      assert.equal(await pending, false, "only an exact positive schema can authorize optional maintenance");
      assert.equal(host.kills, 0); assert.equal(host.timers.size, 0);
    }
  });

  await assertContractCase("NFR-REL-001: stdout has an exact byte ceiling and an overflowing helper cannot recover admission with later output", async () => {
    const encoded = JSON.stringify(OBSERVATION);
    const exact = fixture(), accepted = observeNativeTaskCheckoutIdle(exact.options);
    exact.finish(Buffer.from(encoded + " ".repeat(1024 - Buffer.byteLength(encoded))));
    assert.equal(await accepted, true); assert.equal(exact.kills, 0);

    const overflow = fixture(), refused = observeNativeTaskCheckoutIdle(overflow.options);
    overflow.child.stdout.emit("data", Buffer.alloc(600, 32));
    overflow.child.stdout.emit("data", Buffer.alloc(425, 32));
    await assertPending(refused);
    assert.equal(overflow.kills, 1); assert.equal(overflow.timers.size, 1);
    overflow.finish();
    assert.equal(await refused, false); assert.equal(overflow.kills, 1); assert.equal(overflow.timers.size, 0);
  });

  await assertContractCase("FR-RUNTIME-004/NFR-REL-001: the injected deadline stops only its own helper and late success cannot change the refusal", async () => {
    const timed = fixture(), unrelated = fixture();
    const pending = observeNativeTaskCheckoutIdle(timed.options);
    timed.expire();
    await assertPending(pending);
    assert.equal(timed.kills, 1); assert.equal(unrelated.kills, 0);
    assert.equal(timed.timers.size, 1); assert.equal([...timed.timers.values()][0].delay, 2000);
    timed.child.emit("exit", 0);
    await assertPending(pending);
    timed.finish();
    assert.equal(await pending, false); assert.equal(timed.kills, 1); assert.equal(unrelated.launches.length, 0);
    assert.equal(timed.timers.size, 0); assert.deepEqual(timed.cancelled, [1, 2]);
  });

  await assertContractCase("NFR-REL-001: timeout and output overflow settle refusal before a synchronous kill-exit can report success", async () => {
    for (const scenario of ["timeout", "overflow"]) {
      const host = fixture(), kill = host.child.kill;
      host.child.kill = () => { kill(); host.child.emit("close", 0); return true; };
      const pending = observeNativeTaskCheckoutIdle(host.options);
      const valid = JSON.stringify(OBSERVATION);
      host.child.stdout.emit("data", Buffer.from(valid + (scenario === "overflow" ? " ".repeat(1024 - Buffer.byteLength(valid)) : "")));
      if (scenario === "timeout") host.expire();
      else host.child.stdout.emit("data", Buffer.from(" "));
      assert.equal(await pending, false); assert.equal(host.kills, 1); assert.equal(host.timers.size, 0);
    }
  });

  await assertContractCase("FR-RUNTIME-004/NFR-REL-001: reuse cancellation admits no new helper, stops only an in-flight helper and releases every abort listener", async () => {
    const preCancelled = new AbortController(); preCancelled.abort();
    const unopened = fixture(), before = observeNativeTaskCheckoutIdle({ ...unopened.options, signal: preCancelled.signal });
    assert.equal(unopened.launches.length, 0); assert.equal(await before, false); assert.equal(unopened.timers.size, 0);
    assert.equal(getEventListeners(preCancelled.signal, "abort").length, 0);

    const controller = new AbortController(), active = fixture(), unrelated = fixture();
    const pending = observeNativeTaskCheckoutIdle({ ...active.options, signal: controller.signal });
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    controller.abort();
    assert.equal(active.kills, 1); assert.equal(unrelated.kills, 0); assert.equal(active.timers.size, 1);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await assertPending(pending);
    active.finish(); active.child.emit("error", new Error("late synthetic shutdown"));
    assert.equal(await pending, false); assert.equal(active.kills, 1); assert.equal(active.timers.size, 0);

    const completedController = new AbortController(), completed = fixture();
    const success = observeNativeTaskCheckoutIdle({ ...completed.options, signal: completedController.signal });
    completed.finish(); assert.equal(await success, true);
    assert.equal(getEventListeners(completedController.signal, "abort").length, 0);
    completedController.abort(); assert.equal(completed.kills, 0);

    // A cancellation during synchronous process creation must not orphan the
    // returned helper or install a timer after the cancellation was observed.
    const startingController = new AbortController(), starting = fixture();
    const interrupted = observeNativeTaskCheckoutIdle({ ...starting.options, signal: startingController.signal,
      spawnProcess: (...arguments_) => { starting.launches.push(arguments_); startingController.abort(); return starting.child; } });
    assert.equal(starting.kills, 1); assert.equal(starting.timers.size, 1);
    await assertPending(interrupted);
    starting.finish(); assert.equal(await interrupted, false); assert.equal(starting.timers.size, 0);
    assert.equal(getEventListeners(startingController.signal, "abort").length, 0);
  });

  await assertContractCase("FR-RUNTIME-004/NFR-REL-001: an unconfirmed helper stop is bounded and never represented as released custody", async () => {
    const controller = new AbortController(), host = fixture();
    const pending = observeNativeTaskCheckoutIdle({ ...host.options, signal: controller.signal });
    host.child.stdout.emit("data", Buffer.from(JSON.stringify(OBSERVATION)));
    controller.abort();
    await assertPending(pending);
    const refused = assert.rejects(pending, {
      code: "TASK_CHECKOUT_PROBE_STOP_UNCONFIRMED", message: "TASK_CHECKOUT_PROBE_STOP_UNCONFIRMED",
    });
    host.expire(); await refused;
    assert.equal(host.kills, 1); assert.equal(host.timers.size, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    host.finish(); host.child.emit("error", new Error("late synthetic close"));
    assert.equal(host.kills, 1); assert.equal(host.timers.size, 0);
  });

  await assertContractCase("NFR-REL-001: launch and pipe failures stop only a possibly running helper while known terminal exits need no kill", async () => {
    for (const scenario of ["spawn", "child", "stdin", "stdout", "endThrow", "exit", "signal", "oldHelper"]) {
      const host = fixture();
      if (scenario === "endThrow") host.child.stdin.end = () => { throw new Error("synthetic synchronous pipe failure"); };
      const pending = observeNativeTaskCheckoutIdle(scenario === "spawn" ? {
        ...host.options, spawnProcess: (...arguments_) => { host.launches.push(arguments_); throw new Error("synthetic helper unavailable"); },
      } : host.options);
      if (scenario === "child") host.child.emit("error", new Error("synthetic process failure"));
      else if (scenario === "stdin") host.child.stdin.emit("error", new Error("synthetic pipe failure"));
      else if (scenario === "stdout") host.child.stdout.emit("error", new Error("synthetic output pipe failure"));
      else if (scenario === "exit") host.finish(OBSERVATION, 1);
      else if (scenario === "signal") host.finish(OBSERVATION, null);
      else if (scenario === "oldHelper") host.finish("", 2);
      if (["child", "stdin", "stdout", "endThrow"].includes(scenario)) {
        await assertPending(pending);
        host.finish();
      }
      assert.equal(await pending, false); assert.equal(host.launches.length, 1); assert.equal(host.timers.size, 0);
      assert.equal(host.kills, ["child", "stdin", "stdout", "endThrow"].includes(scenario) ? 1 : 0,
        "a possibly running helper must release its directory handles, while an already closed helper needs no stop");
    }
  });

  await assertContractCase("NFR-SEC-001: relative coordinates, invalid deadlines and oversized requests never start a native process", async () => {
    const changes = [
      { executable: "native.exe" }, { cwd: "relative-host" },
      { input: { ...INPUT, workspaceRoot: "relative-checkout" } }, { input: { ...INPUT, projectRoot: "relative-project" } },
      ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(timeoutMs => ({ timeoutMs })),
      ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(stopTimeoutMs => ({ stopTimeoutMs })),
      { input: { ...INPUT, workspaceRoot: join(HOST, "x".repeat(33 * 1024)) } },
    ];
    for (const change of changes) {
      const host = fixture();
      assert.equal(await observeNativeTaskCheckoutIdle({ ...host.options, ...change }), false);
      assert.equal(host.launches.length, 0); assert.equal(host.writes.length, 0); assert.equal(host.timers.size, 0);
    }
  });
}
