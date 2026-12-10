/** FR-RUNTIME-008/009: the private native clock is fresh, bounded, replaceable and content-free. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createNativeAwakeClock } from "../../integrations/acp/runtime-host/native-awake-clock.js";
import { fakeDeadlineClock } from "../../testkit/src/fake-command-process.mjs";

/** A local duplex fixture; tests never launch the app or need native code or real time. */
function fixture() {
  const timing = fakeDeadlineClock();
  const children = [], callbacks = [];
  const spawn = (executable, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kills = 0; child.requests = [];
    child.kill = () => { child.kills += 1; child.emit("exit", 0, null); return true; };
    let input = "";
    child.stdin.on("data", bytes => {
      input += bytes.toString("utf8");
      while (input.includes("\n")) {
        const end = input.indexOf("\n");
        child.requests.push(JSON.parse(input.slice(0, end)));
        input = input.slice(end + 1);
      }
    });
    child.reply = (awakeMilliseconds, requestId = child.requests.at(-1).requestId) =>
      child.stdout.write(`${JSON.stringify({ requestId, awakeMilliseconds })}\n`);
    children.push({ child, executable, args, options });
    return child;
  };
  const clock = createNativeAwakeClock({ executable: "fixture-native-reader", spawn, ...timing,
    schedule(callback, milliseconds) { callbacks.push(callback); return timing.schedule(callback, milliseconds); } });
  return { clock, timing, children, callbacks, get child() { return children.at(-1)?.child; } };
}

test("P10SLEEPAWAREIDLE-01: clock reads are lazy, serialized fresh native samples with no environment or shell", async () => {
  const f = fixture();
  assert.equal(f.children.length, 0);
  const first = f.clock.readNow(), second = f.clock.readNow();
  assert.equal(f.children.length, 1);
  assert.deepEqual(f.child.requests, [{ requestId: 1 }]);
  const launch = f.children[0];
  assert.equal(launch.executable, "fixture-native-reader");
  assert.deepEqual(launch.args, ["--supervise-acp-runtime", "--awake-clock"]);
  assert.deepEqual(launch.options, { cwd: ".", windowsHide: true, shell: false, detached: false, env: {}, stdio: ["pipe", "pipe", "pipe"] });
  f.child.reply(12_000);
  assert.equal(await first, 12_000);
  assert.deepEqual(f.child.requests, [{ requestId: 1 }, { requestId: 2 }]);
  f.child.reply(12_050);
  assert.equal(await second, 12_050, "a later read cannot use the first read's sample");
  assert.equal(f.timing.pendingCount, 0);
  f.clock.close();
  assert.equal(f.child.kills, 1);
});

test("fragmented frames and equal or regressed clock values are passed to the deadline's monotonic policy", async () => {
  const f = fixture();
  const first = f.clock.readNow();
  f.child.stdout.write('{"requestId":1,"awakeMilli');
  f.child.stdout.write('seconds":100}\n');
  assert.equal(await first, 100);
  const equal = f.clock.readNow(); f.child.reply(100); assert.equal(await equal, 100);
  const regression = f.clock.readNow(); f.child.reply(99); assert.equal(await regression, 99);
  f.clock.close();
});

test("invalid frames reject pending readers without exposing native data and retire the helper", async () => {
  for (const invalid of [
    "private native output\n", "\n", '[]\n', '{"requestId":2,"awakeMilliseconds":100}\n',
    '{"requestId":1,"awakeMilliseconds":-1}\n', '{"requestId":1,"awakeMilliseconds":1.2}\n',
    '{"requestId":1,"awakeMilliseconds":"private"}\n', '{"requestId":1,"awakeMilliseconds":9007199254740992}\n',
    '{"requestId":1,"awakeMilliseconds":100,"private":"content"}\n', "x".repeat(257),
  ]) {
    const f = fixture();
    const first = assert.rejects(f.clock.readNow(), error => error.code === "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID" && !error.message.includes("private"));
    const second = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID" });
    f.child.stdout.write(invalid);
    await Promise.all([first, second]);
    assert.equal(f.child.kills, 1);
    assert.equal(f.timing.pendingCount, 0);
    f.clock.close();
  }
});

test("one sample timeout rejects the bounded queue, and a later request gets a new native generation", async () => {
  const f = fixture();
  const first = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
  const second = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
  const old = f.child;
  f.timing.advance(1_000); assert.equal(old.kills, 0, "a cold headless executable gets its bounded startup allowance");
  f.timing.advance(3_999); assert.equal(old.kills, 0);
  f.timing.advance(1);
  await Promise.all([first, second]);
  assert.equal(old.kills, 1);
  const fresh = f.clock.readNow();
  assert.equal(f.children.length, 2);
  assert.deepEqual(f.child.requests, [{ requestId: 3 }]);
  old.emit("error", new Error("private late channel error"));
  f.child.reply(75);
  assert.equal(await fresh, 75);
  f.clock.close();
  assert.equal(f.timing.pendingCount, 0);
});

test("after the first successful native sample, the same helper has a one-second response deadline", async () => {
  const f = fixture();
  const first = f.clock.readNow();
  f.timing.advance(1_000);
  assert.equal(f.child.kills, 0);
  f.child.reply(100); assert.equal(await first, 100);
  const second = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
  f.timing.advance(999); assert.equal(f.child.kills, 0);
  f.timing.advance(1);
  await second;
  assert.equal(f.child.kills, 1);
  assert.equal(f.timing.pendingCount, 0);
  f.clock.close();
});

test("a cleared timeout delivered late cannot fail a later sample on the same channel", async () => {
  const f = fixture();
  const first = f.clock.readNow(), oldTimeout = f.callbacks[0];
  f.child.reply(100); assert.equal(await first, 100);
  const second = f.clock.readNow();
  oldTimeout();
  f.child.reply(200); assert.equal(await second, 200);
  assert.equal(f.child.kills, 0);
  f.clock.close();
});

test("native exit, stdout EOF, pipe failure and old-helper rejection never open a fallback or leak a waiter", async () => {
  for (const stop of [child => child.emit("exit", 70, null), child => child.stdout.end(),
    child => child.stdin.emit("error", new Error("private broken pipe")), child => child.emit("error", new Error("private spawn failure"))]) {
    const f = fixture();
    const rejected = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
    stop(f.child);
    await rejected;
    assert.equal(f.children.length, 1);
    assert.deepEqual(f.children[0].args, ["--supervise-acp-runtime", "--awake-clock"], "the original headless prefix prevents an old helper starting the UI");
    assert.equal(f.timing.pendingCount, 0);
    f.clock.close();
  }
});

test("the queue is bounded and overflow neither starts another helper nor disturbs admitted reads", async () => {
  const f = fixture(), reads = [];
  for (let i = 0; i < 16; i += 1) reads.push(f.clock.readNow());
  await assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_QUEUE_FULL" });
  assert.equal(f.children.length, 1);
  for (let i = 0; i < reads.length; i += 1) { f.child.reply(i); assert.equal(await reads[i], i); }
  assert.equal(f.child.requests.length, 16);
  f.clock.close();
});

test("duplicate or unsolicited responses cannot satisfy the next request", async () => {
  for (const id of [1, 2]) {
    const f = fixture();
    const first = f.clock.readNow();
    const second = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_PROTOCOL_INVALID" });
    f.child.stdout.write(`{"requestId":1,"awakeMilliseconds":10}\n{"requestId":${id},"awakeMilliseconds":10}\n`);
    assert.equal(await first, 10);
    await second;
    assert.equal(f.child.kills, 1);
    f.clock.close();
  }
});

test("close rejects pending readers once, ends stdin, destroys streams and forbids restart", async () => {
  const f = fixture();
  const first = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_CLOSED" });
  const second = assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_CLOSED" });
  f.clock.close(); f.clock.close();
  await Promise.all([first, second]);
  assert.equal(f.child.stdin.writableEnded, true);
  assert.ok([f.child.stdin, f.child.stdout, f.child.stderr].every(pipe => pipe.destroyed));
  assert.equal(f.child.kills, 1);
  assert.equal(f.timing.pendingCount, 0);
  await assert.rejects(f.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_CLOSED" });
  assert.equal(f.children.length, 1);
  const neverStarted = fixture(); neverStarted.clock.close();
  await assert.rejects(neverStarted.clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_CLOSED" });
  assert.equal(neverStarted.children.length, 0);
});

test("a synchronous launch refusal leaves no timer and may be retried on a later clock read", async () => {
  const timing = fakeDeadlineClock();
  let launches = 0;
  const clock = createNativeAwakeClock({ executable: "fixture-reader", ...timing, spawn() { launches += 1; throw new Error("private executable location"); } });
  await assert.rejects(clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
  await assert.rejects(clock.readNow(), { code: "NATIVE_AWAKE_CLOCK_UNAVAILABLE" });
  assert.equal(launches, 2);
  assert.equal(timing.pendingCount, 0);
  clock.close();
});
