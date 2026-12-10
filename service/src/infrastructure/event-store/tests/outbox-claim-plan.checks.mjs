/** SQLite query-plan and load contracts for the pending outbox index. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify partial-index lookup, index ordering and bounded claims with large dispatched or pending histories. */
export async function verifyContract() {
  // The exact predicate SqliteEventStore.claim() issues.
  const CLAIM_SQL = `SELECT d.*, o.delivery_attempt AS outbox_delivery_attempt
       FROM outbox o
       JOIN domain_events d ON d.id = o.event_id
      WHERE o.tenant_id = ? AND o.dispatched_at IS NULL
        AND (o.lease_expires_at IS NULL OR o.lease_expires_at <= ?)
      ORDER BY o.global_seq LIMIT ?`;

  /** Initialize the production schema, reopen it for plan inspection and expose owned cleanup. */
  function freshDatabase() {
    const dir = mkdtempSync(join(tmpdir(), "outbox-plan-"));
    const dbPath = join(dir, "events.db");
    // Construct through the store so the schema under test is the real one, not a copy.
    const store = new SqliteEventStore({ dbPath });
    store.close();
    const db = new DatabaseSync(dbPath);
    return {
      db,
      dbPath,
      cleanup: () => {
        db.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      },
    };
  }

  /** Explain the claim predicate with fixed tenant, lease time and page size. */
  function claimPlan(db) {
    return db
      .prepare(`EXPLAIN QUERY PLAN ${CLAIM_SQL}`)
      .all("ten_1", "2026-07-26T00:00:00.000Z", 50)
      .map((row) => String(row.detail))
      .join(" | ");
  }

  // Reject names with the same prefix; the guard targets the exact pending index.
  const USES_PENDING_INDEX = /USING INDEX outbox_pending(?!\w)/;

  await assertContractCase("P4-52: the outbox claim uses an index, not a full scan", () => {
    const { db, cleanup } = freshDatabase();
    try {
      const plan = claimPlan(db);
      assert.ok(
        USES_PENDING_INDEX.test(plan),
        `claim must use outbox_pending; plan was: ${plan}`,
      );
      assert.equal(
        plan.includes("SCAN o"),
        false,
        `claim must not scan the outbox; plan was: ${plan}`,
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("P4-52: the claim is satisfied in index order, with no temp sort", () => {
    // A temporary sort would process the filtered set before applying LIMIT.
    const { db, cleanup } = freshDatabase();
    try {
      const plan = claimPlan(db);
      assert.equal(
        plan.includes("USE TEMP B-TREE FOR ORDER BY"),
        false,
        `ORDER BY global_seq must be served by the index; plan was: ${plan}`,
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("P4-52: the index is PARTIAL, so it cannot grow with dispatched history", () => {
    // Dispatched rows must leave the partial index even while remaining in the table.
    const { db, cleanup } = freshDatabase();
    try {
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'outbox_pending'")
        .get();
      assert.ok(row, "outbox_pending index must exist");
      assert.match(String(row.sql), /WHERE\s+dispatched_at\s+IS\s+NULL/i);
    } finally {
      cleanup();
    }
  });

  await assertContractCase("P4-52: the plan holds once dispatched history dwarfs the pending set", () => {
    // The regression only appears at scale, so prove the plan survives it rather than trusting
    // that an empty table and a large one are planned alike.
    const { db, cleanup } = freshDatabase();
    try {
      const insert = db.prepare(
        "INSERT INTO outbox (event_id, global_seq, tenant_id, created_at, dispatched_at) VALUES (?, ?, ?, ?, ?)",
      );
      const insertEvent = db.prepare(
        `INSERT INTO domain_events
         (id, global_seq, tenant_id, aggregate_type, aggregate_id, aggregate_sequence,
          project_id, project_position, run_id, run_position, schema, occurred_at,
          recorded_at, actor, correlation_id, causation_id, trace_id, classification, payload)
         VALUES (?, ?, 'ten_1', 'test', ?, 1, NULL, NULL, NULL, NULL,
                 'orchestra.test.v1', ?, ?, '{"kind":"system","id":"test"}',
                 ?, NULL, NULL, '[]', '{}')`,
      );
      const NOW = "2026-07-26T00:00:00.000Z";
      // outbox.event_id REFERENCES domain_events(id), and the store enables foreign keys. This
      // test exercises the query planner, not referential integrity, so the rows are seeded
      // without the parent events rather than appending 20k real events to set up a plan check.
      db.exec("PRAGMA foreign_keys = OFF");
      db.exec("BEGIN");
      for (let i = 0; i < 20_000; i += 1) insert.run(`e${i}`, i, "ten_1", NOW, NOW);
      for (let i = 0; i < 25; i += 1) {
        insertEvent.run(`p${i}`, 1_000_000 + i, `aggregate-${i}`, NOW, NOW, `correlation-${i}`);
        insert.run(`p${i}`, 1_000_000 + i, "ten_1", NOW, null);
      }
      db.exec("COMMIT");
      db.exec("ANALYZE");

      const plan = claimPlan(db);
      assert.ok(USES_PENDING_INDEX.test(plan), `plan was: ${plan}`);
      assert.equal(plan.includes("SCAN o"), false, `plan was: ${plan}`);

      // And the claim still returns the pending rows in global_seq order.
      const rows = db.prepare(CLAIM_SQL).all("ten_1", NOW, 10);
      assert.equal(rows.length, 10);
      assert.deepEqual(
        rows.map((r) => String(r.id)),
        Array.from({ length: 10 }, (_, i) => `p${i}`),
      );
    } finally {
      cleanup();
    }
  });

  await assertContractCase("NFR-PERF-001: one claim returns a 10k pending stream without gaps or duplicates", async () => {
    const { db, dbPath, cleanup } = freshDatabase();
    const NOW = "2026-07-26T00:00:00.000Z";
    let claimSequence = 0;
    const store = new SqliteEventStore({
      dbPath,
      idGenerator: { nextId: () => `claim-${++claimSequence}` },
    });
    try {
      const insertEvent = db.prepare(
        `INSERT INTO domain_events
         (id, global_seq, tenant_id, aggregate_type, aggregate_id, aggregate_sequence,
          project_id, project_position, run_id, run_position, schema, occurred_at,
          recorded_at, actor, correlation_id, causation_id, trace_id, classification, payload)
         VALUES (?, ?, 'ten_1', 'test', ?, 1, NULL, NULL, NULL, NULL,
                 'orchestra.test.v1', ?, ?, '{"kind":"system","id":"load-test"}',
                 ?, NULL, NULL, '[]', '{}')`,
      );
      const insertOutbox = db.prepare(
        "INSERT INTO outbox (event_id, global_seq, tenant_id, created_at, dispatched_at) VALUES (?, ?, 'ten_1', ?, NULL)",
      );
      db.exec("BEGIN");
      for (let index = 0; index < 10_000; index += 1) {
        insertEvent.run(
          `load-event-${index}`,
          index + 1,
          `load-aggregate-${index}`,
          NOW,
          NOW,
          `load-correlation-${index}`,
        );
        insertOutbox.run(`load-event-${index}`, index + 1, NOW);
      }
      db.exec("COMMIT");

      const claimed = await store.claim({
        tenantId: "ten_1",
        consumerId: "load-consumer",
        limit: 10_000,
        now: NOW,
        leaseDurationMs: 1_000,
      });
      assert.equal(claimed.length, 10_000);
      assert.equal(claimed[0].event.id, "load-event-0");
      assert.equal(claimed.at(-1).event.id, "load-event-9999");
      assert.equal(new Set(claimed.map(({ event }) => event.id)).size, 10_000);
      assert.equal(new Set(claimed.map(({ claimId }) => claimId)).size, 10_000);
      assert.equal(claimed.every(({ deliveryAttempt }) => deliveryAttempt === 1), true);
    } finally {
      store.close();
      cleanup();
    }
  });
}
