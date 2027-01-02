/** Simulated host samples exercise active admission and release without using
 * real projects, waiting on a polling interval or querying a graphics driver. */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { SubagentTurnSlots } from "../../../../dist/application/index.js";
import { adjustableLimits } from "../../../../dist/domain/index.js";
import { observeNativeGpuPressure } from "../../../../dist/infrastructure/index.js";
import { WorkPressure } from "../../../../dist/composition/sidecar/work-pressure.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const MiB = 1024 ** 2;
const normal = { memory: 8192 * MiB, disk: 16384 * MiB, gpu: 20 };

function fixture(now) {
  const host = { ...normal }, events = [], timers = [], signals = [];
  const limits = adjustableLimits(() => ({ hostSampleSeconds: 5, hostGpuBusyPercent: 85 }));
  const source = {
    memory: () => host.memory, disk: async () => host.disk, gpu: async signal => {
      signals.push(signal);
      return host.gpu;
    },
  };
  const pressure = new WorkPressure(source, limits,
    { record(event) { events.push(event); throw new Error("diagnostic storage unavailable"); } },
    (tick, interval) => {
      assert.equal(interval, 5000);
      const timer = { tick, unref() {} };
      timers.push(timer);
      return timer;
    }, now);
  const slots = new SubagentTurnSlots({ limit: 3, hostPressure: () => pressure.throttled,
    keyCapacity: key => key === "host-work:gpu" ? 1 : 2,
    changed: () => pressure.watch(slots.busy, () => slots.admitQueued()) });
  const poll = async values => {
    Object.assign(host, values);
    timers.at(-1).tick();
    await setImmediate();
  };
  return { host, source, events, timers, signals, pressure, slots, poll };
}

/** The questions below concern admissions only. A running process keeps its
 * slot until the real turn returns, even if the simulated pressure has cleared. */
export async function verifyContract() {
  await assertContractCase("only fresh, complete, healthy samples allow overlapping browser checks", async () => {
    let ms = 0;
    const { pressure, poll } = fixture(() => ms);
    try {
      pressure.watch(true, () => {});
      assert.equal(pressure.canPairBrowserTrials, false);
      await setImmediate();
      assert.equal(pressure.canPairBrowserTrials, true);
      ms = 10_000;
      assert.equal(pressure.canPairBrowserTrials, false, "stale sample");
      for (const reading of [{ disk: undefined }, { memory: Number.NaN }, { gpu: undefined },
        { memory: 2100 * MiB }, { disk: 4200 * MiB }, { gpu: 86 }]) {
        await poll(normal);
        assert.equal(pressure.canPairBrowserTrials, true);
        await poll(reading);
        assert.equal(pressure.canPairBrowserTrials, false);
      }
      await poll(normal);
      assert.equal(pressure.canPairBrowserTrials, true);
      pressure.watch(false, () => {});
      assert.equal(pressure.canPairBrowserTrials, false, "drop readings at idle");
    } finally { pressure.close(); }
  });

  await assertContractCase("Sustained disk pressure serializes cross-project heavy work, then reopens only spare capacity", async () => {
    const { slots, events, timers, signals, pressure, poll } = fixture();
    const owner = Promise.withResolvers(), started = [];
    const cpu = slots.run("one", "encode", "start", () => owner.promise, "host-work:cpu");
    const gpu = slots.run("two", "render", "start", () => owner.promise, "host-work:gpu");
    await setImmediate();
    assert.equal(timers.length, 1);
    await poll({ disk: 2000 * MiB });
    assert.equal(pressure.throttled, false, "transient disk spike");
    await poll({ disk: 1000 * MiB });
    assert.equal(pressure.throttled, true);
    assert.equal(pressure.softwareRendering, false);
    assert.equal(slots.tryHelper("one", "reader", "host-work:memory", async () => {}), undefined);
    const render = slots.run("three", "another", "start", async () => started.push("render"), "host-work:gpu");
    const build = slots.run("three", "compile", "start", async () => started.push("compile"), "host-work:cpu");
    const light = await slots.run("three", "inspect", "start", async () => "independent");
    assert.equal(light.value, "independent");
    assert.equal(slots.progress("three").get("compile").kind, "resource");
    assert.equal(slots.observe("one").running + slots.observe("two").running, 2);
    assert.deepEqual(started, []);
    await poll({ disk: 4100 * MiB });
    await poll({});
    assert.equal(pressure.throttled, true, "indecisive recovery stays throttled");
    await poll(normal);
    assert.deepEqual(started, []);
    await poll(normal);
    assert.deepEqual(started, ["compile"], "auto-readmission before either owner ends, preserving GPU limit");
    owner.resolve();
    await Promise.all([cpu, gpu, render, build]);
    assert.deepEqual(started, ["compile", "render"]);
    assert.equal(slots.busy, false);
    assert.equal(signals[0].aborted, true, "timer and helper stop when idle");
    assert.deepEqual(events.map(event => event.code), ["HOST_HEAVY_WORK_THROTTLED", "HOST_HEAVY_WORK_RELEASED"]);
    assert.equal(events[0].counters.lowDisk, 1);
    assert.equal(events[0].counters.freeDiskBytes, 1000 * MiB);
    for (const event of events) {
      assert.equal(buildDiagnosticRecord({ ...event, component: "sidecar", diagnosticId: "diagnostic-pressure",
        observedAt: "2026-10-27T00:00:00.000Z" }).ok, true);
    }
  });

  await assertContractCase("Memory and GPU pressure resolve independently, unknown GPU never pretends to be idle", async () => {
    const { pressure, poll, events, source } = fixture();
    pressure.watch(true, () => {});
    await setImmediate();
    assert.equal(pressure.softwareRendering, false);
    await poll({ gpu: 87, memory: 1000 * MiB });
    await poll({});
    assert.equal(pressure.throttled, true);
    assert.equal(pressure.softwareRendering, true, "uses the configured 85 percent threshold");
    await poll({ memory: normal.memory, gpu: 79 });
    await poll({});
    assert.equal(events.at(-1).counters.lowMemory, 0);
    assert.equal(events.at(-1).counters.busyGpu, 1);
    await poll(normal);
    assert.equal(pressure.softwareRendering, true);
    await poll(normal);
    assert.equal(pressure.softwareRendering, false);
    source.gpu = async () => { throw new Error("private error"); };
    source.disk = async () => Number.NaN;
    await poll({ memory: 1 });
    await poll({});
    assert.equal(pressure.softwareRendering, true);
    assert.equal(pressure.throttled, true);
    assert.equal(events.at(-1).counters.lowMemory, 1);
    assert.equal("gpuPercent" in events.at(-1).counters, false);
    assert.equal("freeDiskBytes" in events.at(-1).counters, false);
    assert.equal(JSON.stringify(events).includes("private"), false);
    await poll(normal);
    await poll(normal);
    assert.equal(pressure.throttled, false, "no GPU reading does not hold unrelated work");
    pressure.close();
  });

  await assertContractCase("Persistent pressure allows serial progress and a mid-queue pause never replays a turn", async () => {
    const { slots, pressure, host, poll } = fixture();
    host.gpu = 100;
    const gate = Promise.withResolvers(), done = Promise.withResolvers();
    const first = slots.run("one", "first", "start", () => gate.promise, "host-work:gpu");
    await setImmediate();
    await poll({});
    const second = slots.run("two", "second", "resume", () => done.promise, "host-work:cpu");
    const cancelled = slots.run("three", "cancelled", "start", () => assert.fail("paused work"), "host-work:memory");
    assert.equal(slots.observe("two").running, 0);
    slots.pause("three", new Set(["cancelled"]));
    assert.equal((await cancelled).status, "closed");
    gate.resolve();
    await first;
    assert.equal(slots.observe("two").running, 1, "release admits a first heavy turn under sustained pressure");
    const helper = slots.tryHelper("two", "inspect", undefined, async () => "ok");
    assert.equal(await helper, "ok");
    assert.equal(pressure.throttled, true);
    await poll({ gpu: undefined });
    assert.equal(pressure.throttled, true);
    await poll({});
    assert.equal(pressure.throttled, false, "two unavailable readings expire the stale hold");
    assert.equal(pressure.softwareRendering, true);
    done.resolve();
    await second;
    assert.equal(slots.busy, false);
  });

  await assertContractCase("A delayed observation cannot start work on shutdown or create concurrent polls", async () => {
    const { pressure, timers, signals, host, events } = fixture();
    const pending = Promise.withResolvers();
    let starts = 0;
    host.gpu = pending.promise;
    pressure.watch(true, () => { starts++; });
    await setImmediate();
    timers[0].tick();
    await setImmediate();
    assert.equal(signals.length, 1);
    pressure.close();
    assert.equal(signals[0].aborted, true);
    pending.resolve(99);
    timers[0].tick();
    pressure.watch(true, () => { starts++; });
    await setImmediate();
    assert.equal(starts, 0);
    assert.equal(timers.length, 1);
    assert.equal(events.length, 0);
  });

  await assertContractCase("Only a bounded scalar from the fixed native helper counts as a GPU reading", async () => {
    const signal = new AbortController().signal;
    for (const [reply, expected] of [["0\n", 0], ["100\n", 100], ["101", undefined], ["99\nextra", undefined], ["null", undefined]]) {
      const calls = [];
      const actual = await observeNativeGpuPressure(process.execPath, signal, (...args) => {
        calls.push(args);
        args[3](null, reply);
      });
      assert.equal(actual, expected);
      assert.deepEqual(calls[0][1], ["--supervise-acp-runtime", "--gpu-pressure"]);
      assert.equal(calls[0][2].maxBuffer, 32);
      assert.equal(calls[0][2].signal, signal);
    }
    assert.equal(await observeNativeGpuPressure(undefined, signal), undefined);
    assert.equal(await observeNativeGpuPressure(process.execPath, signal, (...args) => args[3](new Error("timeout"), "12")), undefined);
  });
}
