/** Contract cases for the in-memory event store, including atomic authority and aggregate-version guards. */

import assert from "node:assert/strict";
import { FakeEventStore } from "../src/fake-event-store.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Exercises both authority-check boundaries and proves failed preconditions leave no target event, receipt, or feed entry. */
async function verifyAppendPreconditions(store) {
  // ADR-166 / NFR-SEC-001 / NFR-REL-001: the same bounded atomic contract as SQLite.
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

  /** Counts authority rechecks without rejecting the append. */
  const current = () => { guardCalls += 1; };

  /** Checks all target projections and the idempotency receipt remain absent after a rejected append. */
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
  assert.equal((await store.append({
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

/** Checks idempotency, receipt recovery, bounded aggregate/feed reads, tenant positions, and guarded append behavior. */
export async function verifyContract() {
  const draft = {
    id: "event-1",
    schema: "test.event.v1",
    tenantId: "tenant-1",
    aggregateType: "run",
    aggregateId: "run-1",
    projectId: "project-1",
    runId: "run-1",
    occurredAt: "2026-01-01T00:00:00.000Z",
    actor: { kind: "user", id: "user-1" },
    correlationId: "corr-1",
    classification: ["internal"],
    payload: { value: 1 },
  };

  await assertContractCase("AC-LIFE-002: fake event store deduplicates identical delivery", async () => {
    const store = new FakeEventStore();
    const request = {
      idempotencyKey: "idem-1",
      idempotencyFingerprint: "fingerprint-1",
      expectedVersion: 0,
      event: draft,
    };
    assert.equal((await store.append(request)).status, "appended");
    assert.equal((await store.append(request)).status, "deduplicated");
    assert.equal(store.events.length, 1);
    await verifyAppendPreconditions(store);
  });

  await assertContractCase("AC-LIFE-002: fake event store rejects changed idempotent payload", async () => {
    const store = new FakeEventStore();
    await store.append({
      idempotencyKey: "idem-1",
      idempotencyFingerprint: "fingerprint-1",
      expectedVersion: 0,
      event: draft,
    });
    const conflict = await store.append({
      idempotencyKey: "idem-1",
      idempotencyFingerprint: "different",
      expectedVersion: 0,
      event: { ...draft, id: "event-2" },
    });
    assert.deepEqual(conflict, {
      status: "idempotencyConflict",
      idempotencyKey: "idem-1",
    });
    assert.equal(store.events.length, 1);
  });

  await assertContractCase("baseline 14.2: fake exposes exact receipt recovery before state guards", async () => {
    const store = new FakeEventStore();
    const appended = await store.append({
      idempotencyKey: "receipt-1",
      idempotencyFingerprint: "fingerprint-1",
      expectedVersion: 0,
      event: draft,
    });
    const recovered = await store.readIdempotencyReceipt({
      tenantId: "tenant-1",
      aggregateType: "run",
      aggregateId: "run-1",
      idempotencyKey: "receipt-1",
      idempotencyFingerprint: "fingerprint-1",
    });
    assert.equal(recovered.status, "deduplicated");
    assert.equal(recovered.event.id, appended.event.id);
    assert.deepEqual(
      await store.readIdempotencyReceipt({
        tenantId: "tenant-1",
        aggregateType: "run",
        aggregateId: "run-other",
        idempotencyKey: "receipt-1",
        idempotencyFingerprint: "fingerprint-1",
      }),
      { status: "idempotencyConflict", idempotencyKey: "receipt-1" },
    );
  });

  await assertContractCase("NFR-PERF-001: fake aggregate tail matches production bounds and ordering", async () => {
    const store = new FakeEventStore();
    for (let index = 1; index <= 3; index += 1) {
      await store.append({
        idempotencyKey: `idem-${index}`,
        idempotencyFingerprint: `fingerprint-${index}`,
        expectedVersion: index - 1,
        event: { ...draft, id: `event-${index}` },
      });
    }
    assert.deepEqual(
      (
        await store.loadAggregate({
          tenantId: "tenant-1",
          aggregateType: "run",
          aggregateId: "run-1",
          limit: 2,
        })
      ).map((event) => event.id),
      ["event-2", "event-3"],
    );
    for (const invalid of [
      { limit: 0 },
      { limit: 10_001 },
      { limit: 1.5 },
      { afterSequence: -1 },
      { afterSequence: 1.5 },
    ]) {
      await assert.rejects(
        store.loadAggregate({
          tenantId: "tenant-1",
          aggregateType: "run",
          aggregateId: "run-1",
          ...invalid,
        }),
        /invalid aggregate load request/,
      );
    }
  });

  await assertContractCase("NFR-SEC-001: fake feed positions are tenant scoped", async () => {
    const store = new FakeEventStore();
    for (const tenantId of ["tenant-1", "tenant-2"]) {
      const result = await store.append({
        idempotencyKey: "same-key",
        idempotencyFingerprint: "same-fingerprint",
        expectedVersion: 0,
        event: {
          ...draft,
          id: `event-${tenantId}`,
          tenantId,
        },
      });
      assert.equal(result.status, "appended");
      assert.equal(result.event.projectFeed.position, "1");
      assert.equal(result.event.runFeed.position, "1");
    }
  });

  await assertContractCase("NFR-PERF-001: fake feed bounds match the production adapter", async () => {
    const store = new FakeEventStore();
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
          tenantId: "tenant-1",
          projectId: "project-1",
          ...invalid,
        }),
        /invalid feed read request/,
      );
      await assert.rejects(
        store.readRunFeed({ tenantId: "tenant-1", runId: "run-1", ...invalid }),
        /invalid feed read request/,
      );
    }
  });
}
