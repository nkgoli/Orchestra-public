/** Process observations stay numeric, bounded and independent of service/runtime lifetime. */
import assert from "node:assert/strict";
import { observeSidecarProcessHealth, readSidecarProcessHealth, SIDECAR_PROCESS_HEALTH_INTERVAL_MS } from "../../../../dist/composition/sidecar/process-health.js";
import { buildDiagnosticRecord } from "../../../../dist/infrastructure/diagnostics/diagnostic-record.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const settle = async () => { for (let step = 0; step < 12; step++) await Promise.resolve(); };
const source = () => ({ memoryUsage: () => ({ rss: 1_000, heapUsed: 200, heapTotal: 500, external: 30, arrayBuffers: 20 }),
  heapSizeLimit: () => 2_000, uptime: () => 1.25 });

/** Inject every timing and measurement edge; a fixture never starts a sidecar or waits for real time. */
function fixture(record, overrides = {}) {
  const scheduled = [], cleared = [], timer = { refs: 1, unref() { this.refs--; } };
  const observer = observeSidecarProcessHealth({ source: source(), processId: 42, diagnostics: { record },
    schedule(run, intervalMs) { scheduled.push({ run, intervalMs }); return timer; }, unschedule(handle) { cleared.push(handle); }, ...overrides });
  return { observer, scheduled, cleared, timer, tick: () => scheduled[0]?.run() };
}

export async function verifyContract() {
  await assertContractCase("NFR-SUP-001/NFR-SEC-001: process snapshot retains only seven known numeric gauges", () => {
    let secretRead = false;
    const memory = { rss: 1_000, heapUsed: 200.9, heapTotal: 500, external: 30, arrayBuffers: 20,
      get privatePrompt() { secretRead = true; throw new Error("secret path or prompt"); } };
    const counters = readSidecarProcessHealth({ ...source(), memoryUsage: () => memory });
    assert.deepEqual(counters, { rssBytes: 1_000, heapUsedBytes: 200, heapTotalBytes: 500, externalBytes: 30,
      arrayBufferBytes: 20, heapLimitBytes: 2_000, uptimeMs: 1_250 });
    assert.equal(secretRead, false);
    const admitted = buildDiagnosticRecord({ severity: "info", component: "sidecar", diagnosticId: "diagnostic-health",
      observedAt: "2026-10-27T00:00:00.000Z", code: "SIDECAR_PROCESS_HEALTH", counters });
    assert.equal(admitted.ok, true);
  });
  await assertContractCase("NFR-REL-001/NFR-SEC-001: malformed or unavailable process readings never invent values or throw", () => {
    const counters = readSidecarProcessHealth({ memoryUsage: () => ({ rss: Number.NaN, heapUsed: Number.POSITIVE_INFINITY,
      heapTotal: -1, external: Number.MAX_SAFE_INTEGER + 1, get arrayBuffers() { throw new Error("sensitive accessor"); } }),
      heapSizeLimit: () => 2_000, uptime: () => Number.NaN });
    assert.deepEqual(counters, { heapLimitBytes: 2_000 });
    assert.deepEqual(readSidecarProcessHealth({ memoryUsage() { throw new Error("sensitive native failure"); },
      heapSizeLimit() { throw new Error("sensitive native failure"); }, uptime: () => 3 }), { uptimeMs: 3_000 });
  });
  await assertContractCase("NFR-REL-001/NFR-PERF-001: one unreferenced diagnostic timer and one pending sample never accumulate a backlog", async () => {
    const records = []; let release;
    const test = fixture(event => { records.push(event); return new Promise(resolve => { release = resolve; }); });
    assert.equal(test.scheduled.length, 1); assert.equal(test.scheduled[0].intervalMs, SIDECAR_PROCESS_HEALTH_INTERVAL_MS);
    assert.equal(SIDECAR_PROCESS_HEALTH_INTERVAL_MS, 30_000); assert.equal(test.timer.refs, 0);
    await settle();
    for (let step = 0; step < 10_000; step++) test.tick();
    await settle(); assert.equal(records.length, 1);
    release({ diagnosticId: "diagnostic-health" }); await settle(); test.tick(); await settle();
    assert.equal(records.length, 2); assert.equal(records[0].processId, 42); assert.equal(records[0].code, "SIDECAR_PROCESS_HEALTH");
    test.observer.dispose(); assert.deepEqual(test.cleared, [test.timer]);
    release({ diagnosticId: "diagnostic-health-2" }); await settle();
  });
  await assertContractCase("NFR-REL-001: failed health writes are contained and retry only on the next diagnostic tick", async () => {
    const records = [], test = fixture(event => { records.push(event); throw new Error("private sink failure"); });
    await settle(); assert.equal(records.length, 1);
    await settle(); assert.equal(records.length, 1);
    test.tick(); await settle(); assert.equal(records.length, 2);
    test.observer.dispose(); test.tick(); await settle(); assert.equal(records.length, 2);
  });
  await assertContractCase("NFR-REL-001: disposal is immediate and idempotent even when the writer never finishes", async () => {
    const records = [], test = fixture(event => { records.push(event); return new Promise(() => {}); });
    await settle(); assert.equal(records.length, 1);
    assert.equal(test.observer.dispose(), undefined); test.observer.dispose();
    assert.deepEqual(test.cleared, [test.timer]);
    for (let step = 0; step < 100; step++) test.tick();
    await settle(); assert.equal(records.length, 1);
  });
  await assertContractCase("NFR-REL-001: a failed scheduler, unref or timer cleanup cannot become a service failure", async () => {
    let records = 0, cleared = 0;
    const absent = fixture(async () => { records++; }, { schedule() { throw new Error("secret timer failure"); } });
    absent.observer.dispose(); await settle(); assert.equal(records, 0);
    const failedUnref = fixture(async () => { records++; }, { schedule() { return { unref() { throw new Error("private timer failure"); } }; },
      unschedule() { cleared++; throw new Error("private timer cleanup"); } });
    failedUnref.observer.dispose(); await settle(); assert.equal(records, 0); assert.equal(cleared, 1);
  });
  await assertContractCase("NFR-REL-001/NFR-SEC-001: stop records retain one closed signal and stop sampling without waiting for logging", async () => {
    for (const signal of ["SIGINT", "SIGTERM", "authenticatedShutdown"]) {
      const records = [], test = fixture(event => { records.push(event); return new Promise(() => {}); });
      await settle();
      assert.equal(test.observer.stopRequested(signal), undefined);
      test.observer.stopRequested(signal === "SIGINT" ? "SIGTERM" : "SIGINT");
      test.tick(); await settle();
      assert.equal(records.length, 2); assert.equal(records[1].code, "SIDECAR_PROCESS_STOP_REQUESTED");
      assert.equal(records[1].reasonCode, signal === "authenticatedShutdown" ? "AUTHENTICATED_SHUTDOWN" : `SIGNAL_${signal}`);
      assert.equal(Object.keys(records[1].counters).length, 7);
      assert.deepEqual(test.cleared, [test.timer]);
    }
  });
}
