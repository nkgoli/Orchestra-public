/** Fatal diagnostics retain categories, never sensitive error prose, and never suppress exit. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { recordSidecarProcessFailures } from "../../../../dist/composition/sidecar/process-failures.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

function fixture(record, health) {
  const source = new EventEmitter(), exits = [], timers = new Set();
  source.pid = 42; source.exit = value => { exits.push(value); };
  const dispose = recordSidecarProcessFailures({ source, diagnostics: { record }, ...(health === undefined ? {} : { health }),
    schedule: run => { timers.add(run); return run; }, unschedule: run => timers.delete(run) });
  return { source, exits, timers, dispose };
}
const settle = async () => { for (let step = 0; step < 8; step++) await Promise.resolve(); };

export async function verifyContract() {
  await assertContractCase("NFR-REL-001/NFR-SEC-001: fatal records retain safe memory gauges without changing exit1 or exception categories", async () => {
    const records = [], test = fixture(async event => records.push(event), {
      memoryUsage: () => ({ rss: 1_000, heapUsed: 200, heapTotal: 500, external: 30, arrayBuffers: 20, prompt: "private output" }),
      heapSizeLimit: () => 2_000, uptime: () => 3,
    });
    test.source.emit("uncaughtException", Object.assign(new Error("private paths and output"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
    await settle();
    assert.equal(records[0].reasonCode, "ERR_WORKER_OUT_OF_MEMORY");
    assert.deepEqual(records[0].counters, { rssBytes: 1_000, heapUsedBytes: 200, heapTotalBytes: 500, externalBytes: 30,
      arrayBufferBytes: 20, heapLimitBytes: 2_000, uptimeMs: 3_000 });
    assert.equal(JSON.stringify(records).includes("private"), false); assert.deepEqual(test.exits, [1]);
  });
  await assertContractCase("NFR-REL-001: unavailable fatal measurements cannot prevent bounded supervised exit", async () => {
    const test = fixture(async () => new Promise(() => {}), {
      memoryUsage() { throw new Error("secret measurement failure"); }, heapSizeLimit() { throw new Error("secret measurement failure"); }, uptime: () => Number.NaN,
    });
    test.source.emit("unhandledRejection", new RangeError("sensitive allocation"));
    for (const timeout of [...test.timers]) timeout(); await settle();
    assert.deepEqual(test.exits, [1]);
  });
  await assertContractCase("NFR-REL-001/NFR-SEC-001: uncaught exception retains only fixed process/category fields before exit1", async () => {
    const records = [], test = fixture(async event => { records.push(event); return { diagnosticId: "diagnostic-fatal" }; });
    const error = Object.assign(new TypeError("private prompt C:\\private\\source token-value"), { code: "PRIVATE_CONTENT" });
    test.source.emit("uncaughtException", error); await settle();
    assert.equal(records.length, 1); assert.equal(records[0].code, "SIDECAR_UNCAUGHT_EXCEPTION");
    assert.equal(records[0].reasonCode, "JS_TYPE_ERROR"); assert.equal(records[0].processId, 42);
    assert.equal(JSON.stringify(records).includes("private"), false); assert.deepEqual(test.exits, [1]); assert.equal(test.timers.size, 0);
  });
  await assertContractCase("NFR-REL-001: unhandled rejection records its closed reason and exits exactly once", async () => {
    const records = [], test = fixture(async event => { records.push(event); });
    test.source.emit("unhandledRejection", Object.assign(new Error("sensitive output"), { code: "SQLITE_BUSY" }));
    test.source.emit("uncaughtException", new Error("second failure")); await settle();
    assert.equal(records[0].code, "SIDECAR_UNHANDLED_REJECTION"); assert.equal(records[0].reasonCode, "SQLITE_BUSY");
    assert.equal(records.length, 1); assert.deepEqual(test.exits, [1]);
  });
  await assertContractCase("NFR-REL-001: rejected or stalled fatal logging cannot suppress supervised replacement", async () => {
    for (const record of [async () => { throw new Error("sink failed"); }, async () => new Promise(() => {})]) {
      const test = fixture(record); test.source.emit("unhandledRejection", null);
      for (const timeout of [...test.timers]) timeout(); await settle();
      assert.deepEqual(test.exits, [1]);
    }
  });
  await assertContractCase("NFR-SEC-001: malformed error objects and observer disposal remain content-free and inert", async () => {
    const records = [], test = fixture(async event => records.push(event));
    const error = Object.create(null, { code: { get() { throw new Error("secret accessor"); } } });
    test.source.emit("unhandledRejection", error); await settle(); assert.equal(records[0].reasonCode, "JS_UNCLASSIFIED_FATAL");
    test.dispose(); assert.equal(test.source.listenerCount("uncaughtException"), 0); assert.equal(test.source.listenerCount("unhandledRejection"), 0);
  });
}
