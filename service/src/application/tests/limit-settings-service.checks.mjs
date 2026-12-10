/** ADR-327: Settings limits are one versioned human record over limits.json and the defaults; limits.json is read from the data folder. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LimitSettingsService } from "../../../dist/application/index.js";
import { AdjustableLimitError, limitAmount } from "../../../dist/domain/index.js";
import { readLimitsFile, readLimitsFileSync } from "../../../dist/infrastructure/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

const OWNER = { tenantId: "tenant-limits", subjectId: "user:owner" };
const NO_FILE = { status: "absent", values: {}, rejected: [] };

/** A service over a shared fake event store with deterministic time and IDs. */
function service(events, file = NO_FILE) {
  let id = 0;
  return new LimitSettingsService({ events, clock: { now: () => "2026-10-01T09:00:00.000Z" },
    ids: { nextId: () => `limit-event-${++id}` }, settingsOwner: OWNER, file });
}

/** A human change at the expected version. */
const change = (expectedVersion, values, idempotencyKey = `key-${expectedVersion}`) =>
  ({ subjectId: "user:owner", correlationId: `correlation-${idempotencyKey}`, idempotencyKey, expectedVersion, values });

/** The settings events committed so far. */
const committed = (events) => events.loadAggregate({ tenantId: OWNER.tenantId, aggregateType: "adjustable_limit_settings", aggregateId: OWNER.subjectId });

/** Verify the version fence, idempotent replay, resets, restart and precedence over limits.json. */
export async function verifyContract() {
  await assertContractCase("ADR-327/NFR-REL-001: a human change is one versioned record that survives restart and applies at once", async () => {
    const events = new FakeEventStore();
    const settings = service(events);
    assert.deepEqual(await settings.load(), { version: 0, values: {} });
    assert.equal(settings.limits.value("taskRetries"), 2);
    const saved = await settings.update(change(0, { taskRetries: 5, turnHours: 48 }));
    assert.deepEqual(saved, { version: 1, values: { taskRetries: 5, turnHours: 48 } });
    assert.equal(settings.limits.value("taskRetries"), 5, "the change applies from its next use");
    assert.equal(limitAmount(settings.limits, "turnHours"), 48 * 3_600_000);
    const [event] = await committed(events);
    assert.deepEqual([event.schema, event.actor, event.classification, event.projectFeed],
      ["orchestra.adjustableLimitSettings.event.v1", { kind: "human", id: "user:owner" }, ["internal"], undefined],
      "the record belongs to the human and to no project feed");
    assert.deepEqual(event.payload, { values: { taskRetries: 5, turnHours: 48 } }, "each event carries the whole record");
    const restarted = service(events);
    assert.deepEqual(await restarted.load(), saved);
    assert.equal(restarted.limits.value("turnHours"), 48);
  });

  await assertContractCase("ADR-327: a stale version is refused, a replay saves nothing again and null returns the default", async () => {
    const events = new FakeEventStore();
    const settings = service(events);
    await settings.update(change(0, { parallelSubagents: 3 }, "first"));
    await assert.rejects(settings.update(change(0, { parallelSubagents: 2 }, "stale")),
      (error) => error.message === "LIMIT_SETTINGS_CHANGED" && error.statusCode === 409);
    assert.deepEqual(await settings.update(change(0, { parallelSubagents: 3 }, "first")), { version: 1, values: { parallelSubagents: 3 } },
      "a retried request returns the record without a second event");
    await assert.rejects(settings.update(change(0, { parallelSubagents: 4 }, "first")), /LIMIT_SETTINGS_CHANGED/u,
      "a reused key with another change is refused");
    assert.equal((await committed(events)).length, 1);
    assert.deepEqual(await settings.update(change(1, { parallelSubagents: null, taskTakeovers: 2 }, "reset")), { version: 2, values: {} },
      "null and the default both leave no override");
    assert.equal(settings.limits.value("parallelSubagents"), 6);
  });

  await assertContractCase("ADR-327/NFR-SEC-001: refused values name their reason and save nothing", async () => {
    const events = new FakeEventStore();
    const settings = service(events);
    for (const [values, code] of [[{ taskRetries: 99 }, "LIMIT_VALUE_INVALID"], [{ toolCallSeconds: 300 }, "LIMIT_NOT_IN_SETTINGS"],
      [{ unknownLimit: 1 }, "LIMIT_UNKNOWN"], [[], "LIMIT_VALUE_INVALID"]]) {
      await assert.rejects(settings.update(change(0, values)), (error) => error instanceof AdjustableLimitError && error.code === code, code);
    }
    assert.deepEqual(await committed(events), []);
  });

  await assertContractCase("ADR-327: Settings wins over limits.json, which wins over the default; stale saved values fall back", async () => {
    const events = new FakeEventStore();
    const file = { status: "read", values: { toolCallSeconds: 300, logRetentionDays: 30 }, rejected: [] };
    const settings = service(events, file);
    await settings.load();
    assert.deepEqual([settings.limits.value("toolCallSeconds"), settings.limits.value("logRetentionDays"),
      settings.limits.value("modelOutputTokens")], [300, 30, 32_000]);
    assert.equal(settings.file, file);
    // A record written by another Orchestra version may hold values this one no longer offers in Settings.
    await events.append({ idempotencyKey: "foreign", idempotencyFingerprint: "foreign", expectedVersion: 0, event: {
      id: "foreign-1", schema: "orchestra.adjustableLimitSettings.event.v1", tenantId: OWNER.tenantId,
      aggregateType: "adjustable_limit_settings", aggregateId: OWNER.subjectId, occurredAt: "2026-10-01T09:00:00.000Z",
      actor: { kind: "human", id: "user:owner" }, correlationId: "foreign", classification: ["internal"],
      payload: { values: { taskRetries: 4, toolCallSeconds: 900, turnHours: 500, retired: 3 } } } });
    assert.deepEqual(await settings.load(), { version: 1, values: { taskRetries: 4 } });
    assert.equal(settings.limits.value("toolCallSeconds"), 300, "limits.json stays the source of a file limit");
    assert.equal(settings.limits.value("turnHours"), 24);
  });

  await assertContractCase("ADR-327: limits.json is read from the data folder; missing, oversized or unreadable files say so", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-limits-file-"));
    try {
      assert.deepEqual(await readLimitsFile(root), NO_FILE);
      assert.deepEqual(readLimitsFileSync(join(root, "missing")), NO_FILE);
      await writeFile(join(root, "limits.json"), "﻿{ \"toolCallSeconds\": 300, \"turnHours\": 48 }", "utf8");
      const expected = { status: "read", values: { toolCallSeconds: 300 }, rejected: [{ key: "turnHours", code: "LIMIT_SET_IN_SETTINGS" }] };
      assert.deepEqual(await readLimitsFile(root), expected, "an editor's byte order mark is ignored");
      assert.deepEqual(readLimitsFileSync(root), expected);
      await writeFile(join(root, "limits.json"), `{ "toolCallSeconds": 300, "// note": "${"x".repeat(70_000)}" }`, "utf8");
      assert.deepEqual(await readLimitsFile(root), { status: "invalid", values: {}, rejected: [] }, "an oversized file is skipped whole");
      const directory = join(root, "folder");
      await mkdir(join(directory, "limits.json"), { recursive: true });
      assert.deepEqual(await readLimitsFile(directory), { status: "invalid", values: {}, rejected: [] });
      assert.deepEqual(readLimitsFileSync(directory), { status: "invalid", values: {}, rejected: [] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
