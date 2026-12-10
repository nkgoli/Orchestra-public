/** SQLite event and outbox contracts for atomic appends, guarded replay, feeds and delivery leases. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { runWithBusyRetry } from "../../../../dist/infrastructure/event-store/append.js";
import { FakeEventStore } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Exercise bounded head predicates and authority checks before commit and receipt replay, including a competing connection. */
async function verifyAppendPreconditions(store, appendCompeting) {
  // ADR-166 / NFR-SEC-001 / NFR-REL-001: the same bounded atomic contract as the fake.
  const event = {
    id: "guard-target", schema: "orchestra.test.event.v1", tenantId: "guard-tenant",
    aggregateType: "refresh", aggregateId: "guard-refresh", projectId: "guard-project",
    runId: "guard-run", occurredAt: "2026-07-24T00:00:00.000Z",
    actor: { kind: "user", id: "guard-user" }, correlationId: "guard-correlation",
    classification: ["internal"], payload: { value: 1 },
  };
  const pending = {
    event, expectedVersion: 0, idempotencyKey: "guard-key", idempotencyFingerprint: "guard-fp",
  };
  const source = {
    ...pending, idempotencyKey: "source-key", idempotencyFingerprint: "source-fp",
    event: { ...event, id: "source-event", aggregateType: "task", aggregateId: "guard-task",
      projectId: undefined, runId: undefined },
  };
  assert.equal((await store.append(source)).status, "appended");
  const heads = [
    { aggregateType: "task", aggregateId: "guard-task", expectedVersion: 1 },
    { aggregateType: "assignment", aggregateId: "absent-assignment", expectedVersion: 0 },
  ];
  const receiptRequest = {
    tenantId: event.tenantId, aggregateType: event.aggregateType, aggregateId: event.aggregateId,
    idempotencyKey: pending.idempotencyKey, idempotencyFingerprint: pending.idempotencyFingerprint,
  };
  let guardCalls = 0;

  /** Count authority checks without revoking the fixture grant. */
  const current = () => { guardCalls += 1; };

  /** Assert rejected appends leave no target aggregate, receipt or feed entry. */
  const assertNoTarget = async () => {
    assert.deepEqual(await store.loadAggregate({
      tenantId: event.tenantId, aggregateType: event.aggregateType, aggregateId: event.aggregateId,
    }), []);
    assert.deepEqual(await store.readIdempotencyReceipt(receiptRequest), { status: "absent" });
    assert.equal((await store.readProjectFeed({
      tenantId: event.tenantId, projectId: event.projectId, limit: 10,
    })).events.length, 0);
    assert.equal((await store.readRunFeed({
      tenantId: event.tenantId, runId: event.runId, limit: 10,
    })).events.length, 0);
  };
  for (const invalid of [
    undefined, null, {}, [], Array.from({ length: 9 }, (_, index) => ({
      aggregateType: "task", aggregateId: `absent-${index}`, expectedVersion: 0,
    })), [null], [undefined], [heads[0], heads[0]],
    [heads[0], { ...heads[0], expectedVersion: 2 }],
    ...["", " ", "x".repeat(257), 7].map((aggregateType) => [{ ...heads[0], aggregateType }]),
    ...["", "\t", "x".repeat(257), null].map((aggregateId) => [{ ...heads[0], aggregateId }]),
    ...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"].map((expectedVersion) =>
      [{ ...heads[0], expectedVersion }]),
  ]) {
    await assert.rejects(store.appendWithPreconditions(pending, invalid, current),
      /invalid aggregate version preconditions/u);
  }
  assert.equal(guardCalls, 0, "invalid bounds are refused before authority or event work");
  await assertNoTarget();

  for (const mismatch of [
    [{ ...heads[0], expectedVersion: 0 }],
    [{ ...heads[0], expectedVersion: Number.MAX_SAFE_INTEGER }],
    [{ ...heads[0], aggregateType: "other-type" }],
    [{ ...heads[0], aggregateId: "other-id" }],
  ]) {
    assert.deepEqual(await store.appendWithPreconditions(pending, mismatch, current),
      { status: "preconditionConflict" });
    await assertNoTarget();
  }
  // Another tenant's exact type/id cannot satisfy the request's version predicate.
  assert.deepEqual(await store.appendWithPreconditions({
    ...pending, event: { ...event, tenantId: "other-tenant" },
  }, heads, current), { status: "preconditionConflict" });
  await assertNoTarget();

  for (const boundary of [1, 2]) {
    let calls = 0;
    const revoked = new Error(`revoked-at-${boundary}`);
    await assert.rejects(store.appendWithPreconditions(pending, heads, () => {
      calls += 1;
      if (calls === boundary) throw revoked;
    }), (error) => error === revoked);
    assert.equal(calls, boundary);
    await assertNoTarget();
  }

  guardCalls = 0;
  const first = await store.appendWithPreconditions(pending, heads, current);
  assert.equal(first.status, "appended");
  assert.equal(guardCalls, 2);
  assert.equal(first.event.aggregate.sequence, 1);
  assert.equal(first.event.projectFeed.position, "1");
  assert.equal(first.event.runFeed.position, "1");
  assert.equal((await store.readIdempotencyReceipt(receiptRequest)).status, "deduplicated");

  guardCalls = 0;
  const replay = await store.appendWithPreconditions(pending, heads, current);
  assert.equal(replay.status, "deduplicated");
  assert.deepEqual(replay.event, first.event);
  assert.equal(guardCalls, 2, "even an exact receipt replay is guarded at both boundaries");
  for (const boundary of [1, 2]) {
    let calls = 0;
    const revoked = new Error("replay authority revoked");
    await assert.rejects(store.appendWithPreconditions(pending, heads, () => {
      calls += 1;
      if (calls === boundary) throw revoked;
    }), (error) => error === revoked);
  }
  for (const changed of [{ aggregateType: "other-type" }, { aggregateId: "other-id" }]) {
    assert.deepEqual(await store.appendWithPreconditions({
      ...pending, event: { ...event, ...changed },
    }, heads, current), { status: "idempotencyConflict", idempotencyKey: pending.idempotencyKey });
  }
  assert.deepEqual(await store.appendWithPreconditions({
    ...pending, idempotencyFingerprint: "changed-fp",
  }, heads, current), { status: "idempotencyConflict", idempotencyKey: pending.idempotencyKey });

  // A competing committed revision after the caller read the head invalidates both
  // a new append and an otherwise-exact old receipt replay.
  assert.equal((await appendCompeting({
    ...source, expectedVersion: 1, idempotencyKey: "source-key-2",
    idempotencyFingerprint: "source-fp-2", event: { ...source.event, id: "source-event-2" },
  })).status, "appended");
  const next = {
    ...pending, expectedVersion: 1, idempotencyKey: "guard-key-2",
    idempotencyFingerprint: "guard-fp-2", event: { ...event, id: "guard-target-2" },
  };
  assert.deepEqual(await store.appendWithPreconditions(next, heads, current),
    { status: "preconditionConflict" });
  assert.deepEqual(await store.appendWithPreconditions(pending, heads, current),
    { status: "preconditionConflict" });
  assert.deepEqual(await store.readIdempotencyReceipt({
    ...receiptRequest, idempotencyKey: next.idempotencyKey,
    idempotencyFingerprint: next.idempotencyFingerprint,
  }), { status: "absent" });
  const maximumHeads = [
    { ...heads[0], expectedVersion: 2 },
    ...Array.from({ length: 7 }, (_, index) => ({
      aggregateType: "t".repeat(256), aggregateId: `${index}`.padEnd(256, "x"), expectedVersion: 0,
    })),
  ];
  const second = await store.appendWithPreconditions(next, maximumHeads, current);
  assert.equal(second.status, "appended");
  assert.equal(second.event.aggregate.sequence, 2);
  assert.equal(second.event.projectFeed.position, "2");
  assert.equal(second.event.runFeed.position, "2");
  assert.equal((await store.loadAggregate({
    tenantId: event.tenantId, aggregateType: event.aggregateType, aggregateId: event.aggregateId,
  })).length, 2);
}

/** Verify append isolation, idempotency, sequence allocation, rollback and tenant-scoped outbox delivery. */
export async function verifyContract() {
  await verifyFilteredProjectFeedContract();
  /** Create a private SQLite database with optional fault hooks and a close-and-remove cleanup. */
  function freshStore(opts = {}) {
    const dir = mkdtempSync(join(tmpdir(), "es-"));
    const dbPath = join(dir, "events.db");
    const store = new SqliteEventStore({ dbPath, ...opts });
    return { store, dbPath, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } };
  }

  let seq = 0;

  /** Build a valid event with a unique default ID and case-specific scope or payload. */
  function makeEvent(extra = {}) {
    seq += 1;
    return {
      id: extra.id ?? `evt_${seq}`,
      schema: "orchestra.test.event.v1",
      tenantId: "ten_1",
      aggregateType: "run",
      aggregateId: "run_1",
      projectId: "prj_1",
      occurredAt: "2026-07-24T00:00:00.000Z",
      actor: { kind: "user", id: "usr_1" },
      correlationId: "corr_1",
      classification: ["internal"],
      payload: { n: seq },
      ...extra,
    };
  }

  /** Pair an event with its expected version and idempotency identity. */
  const request = (event, key, fingerprint, expectedVersion) => ({
    idempotencyKey: key,
    idempotencyFingerprint: fingerprint,
    expectedVersion,
    event,
  });

  await assertContractCase("NFR-PERF-001: SQLite busy retries obey one elapsed-time budget", () => {
    let attempts = 0;
    assert.throws(() => runWithBusyRetry(() => {
      attempts += 1;
      throw new Error("database is busy");
    }, 0), /busy/u);
    assert.equal(attempts, 1);
  });

  await assertContractCase("append returns the committed event with gap-free aggregate + project positions", async () => {
    const { store, dbPath, cleanup } = freshStore();
    const competingStore = new SqliteEventStore({ dbPath });
    try {
      const r1 = await store.append(request(makeEvent({ id: "e1" }), "k1", "f1", 0));
      assert.equal(r1.status, "appended");
      assert.equal(r1.event.aggregate.sequence, 1);
      assert.equal(r1.event.projectFeed.position, "1");
      assert.equal(r1.event.recordedAt.length > 0, true);

      const r2 = await store.append(request(makeEvent({ id: "e2" }), "k2", "f2", 1));
      assert.equal(r2.status, "appended");
      assert.equal(r2.event.aggregate.sequence, 2);
      assert.equal(r2.event.projectFeed.position, "2");
      await verifyAppendPreconditions(store, (request) => competingStore.append(request));
      const pending = await store.claim({
        tenantId: "guard-tenant", consumerId: "guard-consumer", limit: 10,
        now: "2026-07-24T00:00:00.000Z", leaseDurationMs: 1_000,
      });
      assert.deepEqual(pending.map((entry) => entry.event.id),
        ["source-event", "guard-target", "source-event-2", "guard-target-2"]);
    } finally {
      competingStore.close();
      cleanup();
    }
  });

  await assertContractCase("the event append returns is exactly what reading it back returns", async () => {
    // append() builds the committed row in memory rather than re-selecting the row it just
    // inserted. That is only sound while the returned event stays identical to a genuine
    // read — including the JSON round-trip, which drops undefined and normalises numbers.
    const { store, cleanup } = freshStore();
    try {
      const appended = await store.append(
        request(
          makeEvent({
            id: "roundtrip",
            aggregateId: "rt_1",
            projectId: "prj_rt",
            runId: "run_rt",
            causationId: "cause_1",
            traceId: "trace_1",
            classification: ["internal", "restricted"],
            actor: { kind: "user", id: "usr_\u00e9" },
            payload: {
              nested: { deep: [1, 2, { three: true }] },
              unicode: "\u00e9\u4e2d\ud83d\ude80",
              nothing: null,
              empty: [],
              zero: 0,
              negative: -1.5,
              dropped: undefined,
            },
          }),
          "rt-key",
          "rt-fp",
          0,
        ),
      );
      assert.equal(appended.status, "appended");

      const [read] = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "rt_1",
      });
      assert.deepEqual(appended.event, read);
      // The JSON round-trip is still applied, not bypassed: an undefined value is gone.
      assert.ok(!Object.hasOwn(appended.event.payload, "dropped"));

      // The same must hold for an event carrying no optional field at all.
      const sparse = await store.append(
        request(
          makeEvent({ id: "sparse", aggregateId: "rt_2", projectId: undefined, runId: undefined }),
          "sparse-key",
          "sparse-fp",
          0,
        ),
      );
      const [sparseRead] = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "rt_2",
      });
      assert.deepEqual(sparse.event, sparseRead);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("expected-version mismatch returns versionConflict, not a throw, and appends nothing", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.append(request(makeEvent({ id: "a" }), "k1", "f1", 0));
      const conflict = await store.append(request(makeEvent({ id: "b" }), "k2", "f2", 0));
      assert.equal(conflict.status, "versionConflict");
      assert.equal(conflict.expectedVersion, 0);
      assert.equal(conflict.actualVersion, 1);
      const events = await store.loadAggregate({ tenantId: "ten_1", aggregateType: "run", aggregateId: "run_1" });
      assert.equal(events.length, 1);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("loadAggregate's limit tail-truncates in ascending order, still empty for an unknown aggregate", async () => {
    const { store, cleanup } = freshStore();
    try {
      assert.deepEqual(
        await store.loadAggregate({
          tenantId: "ten_1",
          aggregateType: "run",
          aggregateId: "run_1",
          limit: 1,
        }),
        [],
      );
      await store.append(request(makeEvent({ id: "e1" }), "k1", "f1", 0));
      await store.append(request(makeEvent({ id: "e2" }), "k2", "f2", 1));
      await store.append(request(makeEvent({ id: "e3" }), "k3", "f3", 2));

      const all = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "run_1",
      });
      const lastOne = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "run_1",
        limit: 1,
      });
      const lastTwo = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "run_1",
        limit: 2,
      });
      assert.equal(all.length, 3);
      assert.deepEqual(lastOne, [all.at(-1)]);
      assert.deepEqual(
        lastTwo.map((event) => event.id),
        ["e2", "e3"],
      );

      // A different aggregate under the same tenant must not leak in.
      await store.append(
        request(
          makeEvent({ id: "other", aggregateId: "run_2" }),
          "k4",
          "f4",
          0,
        ),
      );
      const stillLastOne = await store.loadAggregate({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "run_1",
        limit: 1,
      });
      assert.deepEqual(
        stillLastOne.map((event) => event.id),
        ["e3"],
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: aggregate tail bounds reject invalid limits and cursors", async () => {
    const { store, cleanup } = freshStore();
    try {
      for (const invalid of [
        { limit: 0 },
        { limit: -1 },
        { limit: 1.5 },
        { limit: 10_001 },
        { afterSequence: -1 },
        { afterSequence: 1.5 },
      ]) {
        await assert.rejects(
          store.loadAggregate({
            tenantId: "ten_1",
            aggregateType: "run",
            aggregateId: "run_1",
            ...invalid,
          }),
          /invalid aggregate load request/,
        );
      }
    } finally {
      cleanup();
    }
  });

  await assertContractCase("same idempotency key + same fingerprint deduplicates (one effect, first result returned)", async () => {
    const { store, cleanup } = freshStore();
    try {
      const first = await store.append(request(makeEvent({ id: "e1" }), "k1", "fp", 0));
      const again = await store.append(request(makeEvent({ id: "e1-retry" }), "k1", "fp", 0));
      assert.equal(again.status, "deduplicated");
      assert.equal(again.event.id, first.event.id); // the ORIGINAL event, not the retry payload
      const events = await store.loadAggregate({ tenantId: "ten_1", aggregateType: "run", aggregateId: "run_1" });
      assert.equal(events.length, 1);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("same idempotency key + different fingerprint is a conflict, never a silent overwrite", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.append(request(makeEvent({ id: "e1" }), "k1", "fp-A", 0));
      const conflict = await store.append(request(makeEvent({ id: "e2" }), "k1", "fp-B", 1));
      assert.equal(conflict.status, "idempotencyConflict");
      assert.equal(conflict.idempotencyKey, "k1");
      const events = await store.loadAggregate({ tenantId: "ten_1", aggregateType: "run", aggregateId: "run_1" });
      assert.equal(events.length, 1);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("baseline 14.2: receipt reads recover only the exact tenant, aggregate, key, and fingerprint", async () => {
    const { store, cleanup } = freshStore();
    try {
      const first = await store.append(
        request(makeEvent({ id: "receipt-event" }), "receipt-key", "receipt-fp", 0),
      );
      const exact = await store.readIdempotencyReceipt({
        tenantId: "ten_1",
        aggregateType: "run",
        aggregateId: "run_1",
        idempotencyKey: "receipt-key",
        idempotencyFingerprint: "receipt-fp",
      });
      assert.equal(exact.status, "deduplicated");
      assert.equal(exact.event.id, first.event.id);

      for (const changed of [
        { aggregateId: "run-other" },
        { aggregateType: "approval" },
        { tenantId: "ten_other" },
        { idempotencyFingerprint: "receipt-fp-changed" },
      ]) {
        const conflict = await store.readIdempotencyReceipt({
          tenantId: "ten_1",
          aggregateType: "run",
          aggregateId: "run_1",
          idempotencyKey: "receipt-key",
          idempotencyFingerprint: "receipt-fp",
          ...changed,
        });
        assert.deepEqual(conflict, {
          status: "idempotencyConflict",
          idempotencyKey: "receipt-key",
        });
      }
      assert.deepEqual(
        await store.readIdempotencyReceipt({
          tenantId: "ten_1",
          aggregateType: "run",
          aggregateId: "run_1",
          idempotencyKey: "absent-key",
          idempotencyFingerprint: "receipt-fp",
        }),
        { status: "absent" },
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("project and run feeds are independent and each gap-free", async () => {
    const { store, cleanup } = freshStore();
    try {
      // two runs, same project; each event carries both a projectId and a runId
      await store.append(request(makeEvent({ id: "e1", aggregateId: "a1", runId: "run_A" }), "k1", "f1", 0));
      await store.append(request(makeEvent({ id: "e2", aggregateId: "a2", runId: "run_B" }), "k2", "f2", 0));
      await store.append(request(makeEvent({ id: "e3", aggregateId: "a3", runId: "run_A" }), "k3", "f3", 0));

      const proj = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", limit: 10 });
      assert.deepEqual(proj.events.map((e) => e.projectFeed.position), ["1", "2", "3"]);

      const runA = await store.readRunFeed({ tenantId: "ten_1", runId: "run_A", limit: 10 });
      assert.deepEqual(runA.events.map((e) => e.runFeed.position), ["1", "2"]);
      const runB = await store.readRunFeed({ tenantId: "ten_1", runId: "run_B", limit: 10 });
      assert.deepEqual(runB.events.map((e) => e.runFeed.position), ["1"]);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("an event without a projectId/runId carries no feed position", async () => {
    const { store, cleanup } = freshStore();
    try {
      const r = await store.append(request(makeEvent({ id: "e1", projectId: undefined }), "k1", "f1", 0));
      assert.equal(r.event.projectFeed, undefined);
      assert.equal(r.event.runFeed, undefined);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("readProjectFeed pages by exclusive decimal-string cursor", async () => {
    const { store, cleanup } = freshStore();
    try {
      for (let i = 1; i <= 3; i += 1) {
        await store.append(request(makeEvent({ id: `e${i}`, aggregateId: `a${i}` }), `k${i}`, `f${i}`, 0));
      }
      const page1 = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", limit: 2 });
      assert.deepEqual(page1.events.map((e) => e.id), ["e1", "e2"]);
      assert.equal(page1.nextAfter, "2");

      const page2 = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", after: page1.nextAfter, limit: 2 });
      assert.deepEqual(page2.events.map((e) => e.id), ["e3"]);
      assert.equal(page2.nextAfter, "3");

      const page3 = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", after: page2.nextAfter, limit: 2 });
      assert.equal(page3.events.length, 0);
      assert.equal(page3.nextAfter, undefined);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: readProjectFeedTail returns the newest events ascending and pages backwards", async () => {
    const { store, cleanup } = freshStore();
    try {
      for (let i = 1; i <= 5; i += 1) {
        await store.append(request(makeEvent({ id: `e${i}`, aggregateId: `a${i}` }), `k${i}`, `f${i}`, 0));
      }
      // Newest first by selection, still ascending by order -- the same contract as
      // loadAggregate's tail truncation.
      const newest = await store.readProjectFeedTail({ tenantId: "ten_1", projectId: "prj_1", limit: 2 });
      assert.deepEqual(newest.events.map((e) => e.id), ["e4", "e5"]);

      const older = await store.readProjectFeedTail({
        tenantId: "ten_1", projectId: "prj_1", before: "4", limit: 2,
      });
      assert.deepEqual(older.events.map((e) => e.id), ["e2", "e3"]);

      const oldest = await store.readProjectFeedTail({
        tenantId: "ten_1", projectId: "prj_1", before: "2", limit: 10,
      });
      assert.deepEqual(oldest.events.map((e) => e.id), ["e1"]);

      assert.equal(
        (await store.readProjectFeedTail({ tenantId: "ten_1", projectId: "prj_1", before: "1", limit: 10 }))
          .events.length,
        0,
      );
      // A limit above the history returns all of it, and tenancy is enforced like every read.
      assert.equal(
        (await store.readProjectFeedTail({ tenantId: "ten_1", projectId: "prj_1", limit: 10 })).events.length,
        5,
      );
      assert.equal(
        (await store.readProjectFeedTail({ tenantId: "ten_other", projectId: "prj_1", limit: 10 })).events.length,
        0,
      );
      for (const invalid of [
        { limit: 0 }, { limit: 10_001 }, { limit: 10, before: "-1" }, { limit: 10, before: "1.5" },
      ]) {
        await assert.rejects(
          store.readProjectFeedTail({ tenantId: "ten_1", projectId: "prj_1", ...invalid }),
          /invalid feed tail read request/u,
          JSON.stringify(invalid),
        );
      }
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: project and run feed reads reject unbounded or malformed ranges", async () => {
    const { store, cleanup } = freshStore();
    try {
      for (const invalid of [
        { limit: 0 },
        { limit: -1 },
        { limit: 1.5 },
        { limit: 10_001 },
        { limit: 10, after: "-1" },
        { limit: 10, after: "1.5" },
        { limit: 10, after: "9007199254740992" },
      ]) {
        await assert.rejects(
          store.readProjectFeed({
            tenantId: "ten_1",
            projectId: "prj_1",
            ...invalid,
          }),
          /invalid feed read request/,
        );
        await assert.rejects(
          store.readRunFeed({ tenantId: "ten_1", runId: "run_1", ...invalid }),
          /invalid feed read request/,
        );
      }
    } finally {
      cleanup();
    }
  });

  await assertContractCase("append is atomic: a failure before commit persists nothing (event, outbox, positions)", async () => {
    let armed = true;
    let revokeBeforeCommit = false;
    let authorityCurrent = true;
    const { store, cleanup } = freshStore({ beforeCommit: () => {
      if (armed) throw new Error("boom");
      if (revokeBeforeCommit) authorityCurrent = false;
    } });
    try {
      await assert.rejects(() => store.append(request(makeEvent({ id: "e1" }), "k1", "f1", 0)), /boom/);
      // nothing leaked
      const events = await store.loadAggregate({ tenantId: "ten_1", aggregateType: "run", aggregateId: "run_1" });
      assert.equal(events.length, 0);
      const feed = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", limit: 10 });
      assert.equal(feed.events.length, 0);
      const claimed = await store.claim({ tenantId: "ten_1", consumerId: "c", limit: 10, now: "2026-07-24T00:00:00.000Z", leaseDurationMs: 1000 });
      assert.equal(claimed.length, 0);
      // the next append (rollback released everything) still gets sequence 1 / position 1
      armed = false;
      const ok = await store.append(request(makeEvent({ id: "e1" }), "k1", "f1", 0));
      assert.equal(ok.status, "appended");
      assert.equal(ok.event.aggregate.sequence, 1);
      assert.equal(ok.event.projectFeed.position, "1");
      // ADR-166: revocation in the existing seam happens after the event/outbox/counters
      // were tentatively written; the immediately pre-COMMIT guard rolls all of them back.
      const guarded = request(makeEvent({
        id: "guard-seam", aggregateId: "guard-seam-aggregate",
        projectId: "guard-seam-project", runId: "guard-seam-run",
      }), "guard-seam-key", "guard-seam-fp", 0);
      const heads = [{ aggregateType: "run", aggregateId: "run_1", expectedVersion: 1 }];
      let calls = 0;

      /** Recheck the revocable fixture grant at each transactional authority boundary. */
      const assertCurrent = () => {
        calls += 1;
        if (!authorityCurrent) throw new Error("guard-seam-revoked");
      };
      revokeBeforeCommit = true;
      await assert.rejects(store.appendWithPreconditions(guarded, heads, assertCurrent), /guard-seam-revoked/u);
      assert.equal(calls, 2);
      assert.deepEqual(await store.loadAggregate({
        tenantId: "ten_1", aggregateType: "run", aggregateId: "guard-seam-aggregate",
      }), []);
      assert.deepEqual(await store.readIdempotencyReceipt({
        tenantId: "ten_1", aggregateType: "run", aggregateId: "guard-seam-aggregate",
        idempotencyKey: "guard-seam-key", idempotencyFingerprint: "guard-seam-fp",
      }), { status: "absent" });
      const remaining = await store.claim({
        tenantId: "ten_1", consumerId: "guard-seam-consumer", limit: 10,
        now: "2026-07-24T00:00:00.000Z", leaseDurationMs: 1_000,
      });
      assert.deepEqual(remaining.map((entry) => entry.event.id), ["e1"]);
      revokeBeforeCommit = false;
      authorityCurrent = true;
      const accepted = await store.appendWithPreconditions(guarded, heads, assertCurrent);
      assert.equal(accepted.status, "appended");
      assert.equal(accepted.event.aggregate.sequence, 1);
      assert.equal(accepted.event.projectFeed.position, "1");
      assert.equal(accepted.event.runFeed.position, "1");
    } finally {
      cleanup();
    }
  });

  await assertContractCase("outbox: claim leases in order, acknowledge transitions once (stale/duplicate/missing distinguished)", async () => {
    const { store, cleanup } = freshStore();
    const now = "2026-07-24T00:00:00.000Z";
    try {
      await store.append(request(makeEvent({ id: "e1", aggregateId: "a1" }), "k1", "f1", 0));
      await store.append(request(makeEvent({ id: "e2", aggregateId: "a2" }), "k2", "f2", 0));

      const claimed = await store.claim({ tenantId: "ten_1", consumerId: "disp", limit: 10, now, leaseDurationMs: 60000 });
      assert.deepEqual(claimed.map((c) => c.event.id), ["e1", "e2"]);
      assert.equal(claimed[0].deliveryAttempt, 1);

      // a second claim before the lease expires sees nothing
      const none = await store.claim({ tenantId: "ten_1", consumerId: "disp", limit: 10, now, leaseDurationMs: 60000 });
      assert.equal(none.length, 0);

      // acknowledge e1 with the right claim → acknowledged; again → alreadyAcknowledged
      const ack = await store.acknowledge({ tenantId: "ten_1", eventId: "e1", claimId: claimed[0].claimId, consumerId: "disp", dispatchedAt: now });
      assert.equal(ack.status, "acknowledged");
      const ackAgain = await store.acknowledge({ tenantId: "ten_1", eventId: "e1", claimId: claimed[0].claimId, consumerId: "disp", dispatchedAt: now });
      assert.equal(ackAgain.status, "alreadyAcknowledged");

      // stale claim id on e2 → staleClaim; unknown event → missing
      const stale = await store.acknowledge({ tenantId: "ten_1", eventId: "e2", claimId: "wrong", consumerId: "disp", dispatchedAt: now });
      assert.equal(stale.status, "staleClaim");
      const missing = await store.acknowledge({ tenantId: "ten_1", eventId: "nope", claimId: "x", consumerId: "disp", dispatchedAt: now });
      assert.equal(missing.status, "missing");
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-SEC-001: outbox claim and acknowledge are scoped to one tenant end to end", async () => {
    // Plan §1 principle 4: the tenancy column is enforced in every query while its value is
    // still constant, so Mode B cannot turn a mis-scoped event_id into a cross-tenant write.
    // Both outbox writes carry tenant_id, not just the reads that precede them.
    const { store, cleanup } = freshStore();
    const now = "2026-07-24T00:00:00.000Z";
    const lease = { limit: 10, now, leaseDurationMs: 60_000 };
    try {
      await store.append(
        request(makeEvent({ id: "e_one", aggregateId: "a1", tenantId: "ten_1" }), "k1", "f1", 0),
      );
      await store.append(
        request(makeEvent({ id: "e_two", aggregateId: "a2", tenantId: "ten_2" }), "k2", "f2", 0),
      );

      // A claim sees only its own tenant's pending work.
      const one = await store.claim({ tenantId: "ten_1", consumerId: "disp", ...lease });
      assert.deepEqual(one.map((c) => c.event.id), ["e_one"]);
      const two = await store.claim({ tenantId: "ten_2", consumerId: "disp", ...lease });
      assert.deepEqual(two.map((c) => c.event.id), ["e_two"]);

      // The other tenant's id, with an otherwise perfectly valid claim, resolves nothing.
      assert.deepEqual(
        await store.acknowledge({
          tenantId: "ten_2",
          eventId: "e_one",
          claimId: one[0].claimId,
          consumerId: "disp",
          dispatchedAt: now,
        }),
        { status: "missing" },
      );

      // ...and left the row it named untouched: the rightful tenant can still acknowledge it.
      assert.equal(
        (await store.acknowledge({
          tenantId: "ten_1",
          eventId: "e_one",
          claimId: one[0].claimId,
          consumerId: "disp",
          dispatchedAt: now,
        })).status,
        "acknowledged",
      );

      // The cross-tenant attempt also did not dispatch ten_2's own row.
      assert.equal(
        (await store.acknowledge({
          tenantId: "ten_2",
          eventId: "e_two",
          claimId: two[0].claimId,
          consumerId: "disp",
          dispatchedAt: now,
        })).status,
        "acknowledged",
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("outbox: an expired lease is reclaimable with an incremented delivery attempt", async () => {
    const { store, cleanup } = freshStore();
    try {
      await store.append(request(makeEvent({ id: "e1", aggregateId: "a1" }), "k1", "f1", 0));
      const first = await store.claim({ tenantId: "ten_1", consumerId: "disp", limit: 10, now: "2026-07-24T00:00:00.000Z", leaseDurationMs: 1000 });
      assert.equal(first[0].deliveryAttempt, 1);
      // 5s later the lease has expired → reclaimable, attempt 2
      const second = await store.claim({ tenantId: "ten_1", consumerId: "disp", limit: 10, now: "2026-07-24T00:00:05.000Z", leaseDurationMs: 1000 });
      assert.equal(second.length, 1);
      assert.equal(second[0].deliveryAttempt, 2);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: outbox claims reject invalid bounds instead of becoming unbounded", async () => {
    const { store, cleanup } = freshStore();
    try {
      for (const invalid of [
        { limit: 0 },
        { limit: -1 },
        { limit: 1.5 },
        { limit: 10_001 },
        { leaseDurationMs: 0 },
        { leaseDurationMs: 1.5 },
        { now: "not-an-instant" },
        { tenantId: "" },
        { consumerId: "" },
      ]) {
        await assert.rejects(
          store.claim({
            tenantId: "ten_1",
            consumerId: "disp",
            limit: 10,
            now: "2026-07-24T00:00:00.000Z",
            leaseDurationMs: 1_000,
            ...invalid,
          }),
          /invalid outbox claim request/,
        );
      }
    } finally {
      cleanup();
    }
  });
}

/** Filtered feeds retain exact positions while avoiding hydration of omitted history. */
export async function verifyFilteredProjectFeedContract() {
  const fixture = async body => {
    for (const kind of ["sqlite", "fake"]) {
      const directory = mkdtempSync(join(tmpdir(), "es-filtered-")), dbPath = join(directory, "events.db");
      const store = kind === "sqlite" ? new SqliteEventStore({ dbPath }) : new FakeEventStore(); let sequence = 0;
      const append = async (aggregateType, extra = {}, expectedVersion = 0) => {
        const id = `filtered-${kind}-${++sequence}`;
        return store.append({ expectedVersion, idempotencyKey: id, idempotencyFingerprint: id,
          event: { id, schema: "orchestra.test.event.v1", tenantId: "tenant:filtered", aggregateType, aggregateId: id,
            projectId: "project:filtered", occurredAt: "2026-10-25T00:00:00.000Z", actor: { kind: "user", id: "user:filtered" },
            correlationId: "correlation:filtered", classification: ["internal"], payload: { fixture: sequence }, ...extra } });
      };
      const scope = { tenantId: "tenant:filtered", projectId: "project:filtered" };
      try { await body({ kind, store, dbPath, append, scope }); }
      finally { store.close?.(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
    }
  };
  await assertContractCase("NFR-PERF-001/NFR-SEC-001: filtered forward pages skip activity, advance through excluded tails and preserve tenant/project bounds", () => fixture(async ({ store, append, scope }) => {
    for (const type of ["state", "activity", "state", "activity", "activity"]) await append(type);
    const first = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", limit: 1 });
    assert.deepEqual(first.events.map(event => event.projectFeed.position), ["1"]); assert.equal(first.nextAfter, "1");
    const second = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", after: first.nextAfter, limit: 1 });
    assert.deepEqual(second.events.map(event => event.projectFeed.position), ["3"]); assert.equal(second.nextAfter, "3");
    const caughtUp = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", after: second.nextAfter, limit: 2 });
    assert.deepEqual(caughtUp.events, []); assert.equal(caughtUp.nextAfter, "5", "excluded trailing events advance the highwater");
    const missingType = await store.readProjectFeed({ ...scope, aggregateType: "missing", limit: 2 });
    assert.deepEqual(missingType.events, []); assert.equal(missingType.nextAfter, "5");
    const included = await store.readProjectFeed({ ...scope, aggregateType: "activity", limit: 2 });
    assert.deepEqual(included.events.map(event => event.projectFeed.position), ["2", "4"]); assert.equal(included.nextAfter, "4");
    const includedTail = await store.readProjectFeed({ ...scope, aggregateType: "activity", after: "4", limit: 2 });
    assert.deepEqual(includedTail.events.map(event => event.projectFeed.position), ["5"]); assert.equal(includedTail.nextAfter, "5");
    await append("activity");
    const excludedAppend = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", after: "5", limit: 2 });
    assert.deepEqual(excludedAppend.events, []); assert.equal(excludedAppend.nextAfter, "6");
    await append("state");
    const laterState = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", after: "6", limit: 2 });
    assert.deepEqual(laterState.events.map(event => event.projectFeed.position), ["7"]); assert.equal(laterState.nextAfter, "7");
    await append("state", { tenantId: "tenant:other" });
    await append("state", { projectId: "project:other" });
    const scoped = await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", limit: 20 });
    assert.deepEqual(scoped.events.map(event => event.projectFeed.position), ["1", "3", "7"]); assert.equal(scoped.nextAfter, "7");
    assert.deepEqual(await store.readProjectFeed({ ...scope, projectId: "missing", aggregateType: "state", limit: 2 }), { events: [] });
    assert.deepEqual(await store.readProjectFeed({ ...scope, excludeAggregateType: "activity", after: "99", limit: 2 }), { events: [], nextAfter: "99" });
    const ordinary = await store.readProjectFeed({ ...scope, limit: 20 });
    assert.equal(ordinary.events.length, 7); assert.equal(ordinary.nextAfter, "7", "unfiltered paging retains its existing contract");
    await append("quote' OR 1=1 --");
    const literal = await store.readProjectFeed({ ...scope, aggregateType: "quote' OR 1=1 --", limit: 20 });
    assert.equal(literal.events.length, 1); assert.equal(literal.events[0].aggregate.type, "quote' OR 1=1 --");
  }));
  await assertContractCase("P10CRASHMEMORY-02/NFR-PERF-001: full-snapshot feed pages hydrate only current aggregate heads with scoped advancing cursors", () => fixture(async ({ store, append, scope }) => {
    const a1 = await append("snapshot", { aggregateId: "snapshot-a", payload: { version: "old-a" } });
    const b1 = await append("snapshot", { aggregateId: "snapshot-b", payload: { version: "current-b" } });
    const a2 = await append("snapshot", { aggregateId: "snapshot-a", payload: { version: "current-a" } }, 1);
    const tail = await append("activity");
    // A later sequence of the same aggregate in another project must not hide
    // this project's latest in-scope snapshot. Another tenant remains isolated.
    await append("snapshot", { aggregateId: "snapshot-a", projectId: "other-project", payload: { version: "other-project-a" } }, 2);
    await append("snapshot", { aggregateId: "other-tenant-a", tenantId: "other-tenant", payload: { version: "other-tenant-a" } });
    const request = { ...scope, aggregateType: "snapshot", latestPerAggregate: true, limit: 1 };
    const first = await store.readProjectFeed(request);
    assert.deepEqual(first.events.map(event => event.id), [b1.event.id]);
    const second = await store.readProjectFeed({ ...request, after: first.nextAfter });
    assert.deepEqual(second.events.map(event => event.id), [a2.event.id]);
    const caughtUp = await store.readProjectFeed({ ...request, after: second.nextAfter, limit: 2 });
    assert.deepEqual(caughtUp.events, []);
    assert.equal(caughtUp.nextAfter, tail.event.projectFeed.position);
    const b2 = await append("snapshot", { aggregateId: "snapshot-b", payload: { version: "new-current-b" } }, 1);
    const incremental = await store.readProjectFeed({ ...request, after: caughtUp.nextAfter, limit: 2 });
    assert.deepEqual(incremental.events.map(event => event.id), [b2.event.id]);
    assert.equal(incremental.nextAfter, b2.event.projectFeed.position);
    assert.deepEqual((await store.readProjectFeed({ ...scope, aggregateType: "snapshot", limit: 20 })).events.map(event => event.id),
      [a1.event.id, b1.event.id, a2.event.id, b2.event.id], "ordinary history remains complete");
    for (const latestPerAggregate of [false, null, "true", 1]) {
      await assert.rejects(store.readProjectFeed({ ...request, latestPerAggregate }), /invalid project feed filter/u);
    }
    await assert.rejects(store.readProjectFeed({ ...scope, latestPerAggregate: true, limit: 1 }), /invalid project feed filter/u);
    await assert.rejects(store.readProjectFeedTail(request), /invalid project feed filter/u);
    assert.deepEqual(await store.readProjectFeed({ ...request, projectId: "missing" }), { events: [] });
    assert.deepEqual(await store.readProjectFeed({ ...request, after: "999" }), { events: [], nextAfter: "999" });
  }));
  await assertContractCase("P10CRASHMEMORY-02/NFR-PERF-001: superseded SQLite payloads never enter the parser of a current-snapshot read", async () => {
    const directory = mkdtempSync(join(tmpdir(), "es-current-json-")), dbPath = join(directory, "events.db");
    const store = new SqliteEventStore({ dbPath });
    try {
      for (const version of [1, 2]) await store.append({ expectedVersion: version - 1,
        idempotencyKey: `current-${version}`, idempotencyFingerprint: `current-${version}`,
        event: { id: `current-${version}`, schema: "orchestra.test.event.v1", tenantId: "tenant", projectId: "project",
          aggregateType: "snapshot", aggregateId: "aggregate", occurredAt: "2026-10-27T00:00:00.000Z",
          actor: { kind: "user", id: "user" }, correlationId: "correlation", classification: ["internal"], payload: { version } } });
      const corrupt = new DatabaseSync(dbPath);
      try { corrupt.prepare("UPDATE domain_events SET payload=? WHERE id=?").run("{", "current-1"); } finally { corrupt.close(); }
      const selected = await store.readProjectFeed({ tenantId: "tenant", projectId: "project", aggregateType: "snapshot", latestPerAggregate: true, limit: 10 });
      assert.deepEqual(selected.events.map(event => event.id), ["current-2"]);
      await assert.rejects(store.readProjectFeed({ tenantId: "tenant", projectId: "project", aggregateType: "snapshot", limit: 10 }), SyntaxError);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
  });
  await assertContractCase("P10CRASHMEMORY-02/NFR-REL-001: a newer command racing the captured head cannot suppress its earlier current snapshot", async () => {
    const directory = mkdtempSync(join(tmpdir(), "es-current-head-race-")), dbPath = join(directory, "events.db");
    const writer = new SqliteEventStore({ dbPath });
    let reader, injected;
    const originalPrepare = DatabaseSync.prototype.prepare;
    try {
      const append = version => writer.append({ expectedVersion: version - 1,
        idempotencyKey: `head-${version}`, idempotencyFingerprint: `head-${version}`,
        event: { id: `head-${version}`, schema: "orchestra.test.event.v1", tenantId: "tenant", projectId: "project",
          aggregateType: "snapshot", aggregateId: "aggregate", occurredAt: "2026-10-27T00:00:00.000Z",
          actor: { kind: "user", id: "user" }, correlationId: "correlation", classification: ["internal"], payload: { version } } });
      await append(1);
      // Interpose only the fixture reader's captured-head statement. Its actual
      // SQLite selection runs after the second connection commits version two.
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = Reflect.apply(originalPrepare, this, [sql]);
        if (!sql.includes("SELECT project_position FROM domain_events")) return statement;
        return { get(...args) {
          const head = statement.get(...args);
          if (injected === undefined) injected = append(2);
          return head;
        } };
      };
      reader = new SqliteEventStore({ dbPath });
      DatabaseSync.prototype.prepare = originalPrepare;
      const scope = { tenantId: "tenant", projectId: "project", aggregateType: "snapshot", latestPerAggregate: true, limit: 10 };
      const first = await reader.readProjectFeed(scope);
      await injected;
      assert.deepEqual(first.events.map(event => event.id), ["head-1"]);
      assert.equal(first.nextAfter, "1");
      const next = await reader.readProjectFeed({ ...scope, after: first.nextAfter });
      assert.deepEqual(next.events.map(event => event.id), ["head-2"]);
      assert.equal(next.nextAfter, "2");
    } finally {
      DatabaseSync.prototype.prepare = originalPrepare;
      reader?.close(); writer.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  await assertContractCase("NFR-PERF-001: filtered tail pages retain reverse selection, ascending order and the existing returned cursor", () => fixture(async ({ store, append, scope }) => {
    for (const type of ["state", "activity", "state", "activity", "activity"]) await append(type);
    const newest = await store.readProjectFeedTail({ ...scope, aggregateType: "activity", limit: 2 });
    assert.deepEqual(newest.events.map(event => event.projectFeed.position), ["4", "5"]); assert.equal(newest.nextAfter, "5");
    const older = await store.readProjectFeedTail({ ...scope, aggregateType: "activity", before: "4", limit: 2 });
    assert.deepEqual(older.events.map(event => event.projectFeed.position), ["2"]); assert.equal(older.nextAfter, "2");
    const canonical = await store.readProjectFeedTail({ ...scope, excludeAggregateType: "activity", limit: 2 });
    assert.deepEqual(canonical.events.map(event => event.projectFeed.position), ["1", "3"]); assert.equal(canonical.nextAfter, "3");
    assert.deepEqual(await store.readProjectFeedTail({ ...scope, aggregateType: "missing", limit: 2 }), { events: [] });
    assert.deepEqual(await store.readProjectFeedTail({ ...scope, tenantId: "tenant:other", aggregateType: "activity", limit: 2 }), { events: [] });
    assert.deepEqual(await store.readProjectFeedTail({ ...scope, aggregateType: "activity", before: "2", limit: 2 }), { events: [] });
  }));
  await assertContractCase("NFR-SEC-001: feed aggregate filters reject invalid identities and ambiguous combinations", () => fixture(async ({ store, scope }) => {
    for (const invalid of [{ aggregateType: "" }, { aggregateType: " " }, { aggregateType: 4 }, { aggregateType: "x".repeat(257) },
      { excludeAggregateType: "" }, { excludeAggregateType: null }, { excludeAggregateType: "x\u0000" },
      { aggregateType: "state", excludeAggregateType: "activity" }]) {
      await assert.rejects(store.readProjectFeed({ ...scope, limit: 2, ...invalid }), /invalid project feed filter/u);
      await assert.rejects(store.readProjectFeedTail({ ...scope, limit: 2, ...invalid }), /invalid project feed filter/u);
    }
  }));
  await assertContractCase("NFR-PERF-001: excluded SQLite payloads are not loaded or parsed while filtered positions still advance", async () => {
    const directory = mkdtempSync(join(tmpdir(), "es-filter-json-")), dbPath = join(directory, "events.db");
    const store = new SqliteEventStore({ dbPath });
    try {
      const event = type => ({ id: type, schema: "orchestra.test.event.v1", tenantId: "tenant", aggregateType: type, aggregateId: type,
        projectId: "project", occurredAt: "2026-10-25T00:00:00.000Z", actor: { kind: "user", id: "user" }, correlationId: "correlation",
        classification: ["internal"], payload: { test: true } });
      for (const type of ["state", "activity"]) await store.append({ event: event(type), expectedVersion: 0, idempotencyKey: type, idempotencyFingerprint: type });
      const corrupt = new DatabaseSync(dbPath);
      try { corrupt.prepare("UPDATE domain_events SET payload=? WHERE id=?").run("{", "activity"); } finally { corrupt.close(); }
      const filtered = await store.readProjectFeed({ tenantId: "tenant", projectId: "project", excludeAggregateType: "activity", limit: 2 });
      assert.deepEqual(filtered.events.map(item => item.id), ["state"]); assert.equal(filtered.nextAfter, "2");
      assert.equal((await store.readProjectFeedTail({ tenantId: "tenant", projectId: "project", aggregateType: "state", limit: 2 })).events.length, 1);
      await assert.rejects(store.readProjectFeed({ tenantId: "tenant", projectId: "project", limit: 2 }), SyntaxError);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
  });
}
