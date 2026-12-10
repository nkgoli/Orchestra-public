/** ADR-327: the adjustable-limit fakes read scripted values live, fail on script and fence Settings changes by version. */

import assert from "node:assert/strict";
import { FakeAdjustableLimits, FakeLimitSettings } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Check scripted reads, fallbacks, scripted failures, the version fence and idempotent replay. */
export async function verifyContract() {
  await assertContractCase("ADR-327: FakeAdjustableLimits reads scripted values live and never invents a default", () => {
    const fallback = { value: (key) => (key === "taskRetries" ? 2 : 6) };
    const limits = new FakeAdjustableLimits({ values: { parallelSubagents: 3 }, fallback });
    assert.equal(limits.value("parallelSubagents"), 3);
    limits.set("parallelSubagents", 1);
    assert.equal(limits.value("parallelSubagents"), 1, "a changed value is read at once");
    limits.set("parallelSubagents", undefined);
    assert.equal(limits.value("parallelSubagents"), 6, "a removed value reads from the fallback");
    assert.equal(limits.value("taskRetries"), 2);
    limits.failOn("taskRetries");
    assert.throws(() => limits.value("taskRetries"), /FAKE_LIMIT_READ_FAILED:taskRetries/u);
    limits.restore("taskRetries");
    assert.equal(limits.value("taskRetries"), 2);
    assert.deepEqual(limits.reads, ["parallelSubagents", "parallelSubagents", "parallelSubagents", "taskRetries", "taskRetries", "taskRetries"]);
    assert.throws(() => new FakeAdjustableLimits().value("turnHours"), /FAKE_LIMIT_UNSET:turnHours/u);
  });

  await assertContractCase("ADR-327: FakeLimitSettings fences changes by version, replays a key and fails on script", async () => {
    const settings = new FakeLimitSettings({ fallback: { value: () => 24 },
      file: { status: "read", values: { toolCallSeconds: 300 }, rejected: [] } });
    assert.deepEqual(await settings.settings(), { version: 0, values: {} });
    assert.equal(settings.limits.value("toolCallSeconds"), 300, "a limits.json value applies when Settings has none");
    assert.equal(settings.limits.value("turnHours"), 24);
    const saved = await settings.update({ subjectId: "human", correlationId: "c-1", idempotencyKey: "k-1", expectedVersion: 0,
      values: { turnHours: 48 } });
    assert.deepEqual(saved, { version: 1, values: { turnHours: 48 } });
    assert.equal(settings.limits.value("turnHours"), 48);
    assert.deepEqual(await settings.update({ subjectId: "human", correlationId: "c-1", idempotencyKey: "k-1", expectedVersion: 0,
      values: { turnHours: 48 } }), saved, "a replayed key saves nothing again");
    await assert.rejects(settings.update({ subjectId: "human", correlationId: "c-2", idempotencyKey: "k-1", expectedVersion: 0,
      values: { turnHours: 12 } }), /LIMIT_SETTINGS_CHANGED/u, "a reused key with another change is refused");
    await assert.rejects(settings.update({ subjectId: "human", correlationId: "c-3", idempotencyKey: "k-2", expectedVersion: 0,
      values: { turnHours: 12 } }), /LIMIT_SETTINGS_CHANGED/u, "a stale version is refused");
    assert.deepEqual(await settings.update({ subjectId: "human", correlationId: "c-4", idempotencyKey: "k-3", expectedVersion: 1,
      values: { turnHours: null } }), { version: 2, values: {} }, "null returns a limit to its fallback");
    settings.failNextUpdate(new Error("scripted"));
    await assert.rejects(settings.update({ subjectId: "human", correlationId: "c-5", idempotencyKey: "k-4", expectedVersion: 2,
      values: { turnHours: 6 } }), /scripted/u);
    assert.deepEqual(await settings.settings(), { version: 2, values: {} }, "a failed update saves nothing");
    assert.equal(settings.updates.length, 6);
  });
}
