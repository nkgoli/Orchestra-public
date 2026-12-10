/** Event-store durability contracts that kill an append worker and replay acknowledged commands. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify acknowledged events survive, outbox rows and positions remain consistent, and replay adds no duplicates. */
export async function verifyContract() {
  /** Allocate a private database and acknowledgment journal location for one kill case. */
  function tmp() {
    const dir = mkdtempSync(join(tmpdir(), "crash-"));
    return { dir, dbPath: join(dir, "events.db"), ackFile: join(dir, "acks.log") };
  }

  /** Read complete nonempty acknowledgment lines, treating an absent file as no progress. */
  const ackedIds = (f) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);

  // Raw invariant checks over the committed DB (no torn writes).
  /** Inspect committed event, outbox, idempotency and project-position state through SQLite. */
  function invariants(dbPath) {
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 15000");

    /** Read one count from the supplied invariant query. */
    const n = (sql) => Number(db.prepare(sql).get().n);
    const result = {
      events: n("SELECT COUNT(*) AS n FROM domain_events"),
      eventsWithoutOutbox: n("SELECT COUNT(*) AS n FROM domain_events e LEFT JOIN outbox o ON o.event_id = e.id WHERE o.event_id IS NULL"),
      idempotencyRows: n("SELECT COUNT(*) AS n FROM idempotency"),
      positions: db.prepare("SELECT project_position AS p FROM domain_events WHERE project_id = 'p1' ORDER BY project_position").all().map((r) => Number(r.p)),
    };
    db.close();
    return result;
  }

  /** Wait for acknowledged progress, terminate the fixture worker and allow its file locks to release. */
  async function killMidLoop(worker, env, dir) {
    const child = spawn(process.execPath, ["--no-warnings", worker], { env: { ...process.env, ...env }, stdio: "ignore" });
    const deadline = Date.now() + 10000;
    while (ackedIds(env.ACK_FILE).length < 20 && Date.now() < deadline) await delay(10);
    assert.ok(ackedIds(env.ACK_FILE).length >= 20, "worker made no progress to kill mid-flight");
    assert.ok(child.kill("SIGKILL"), "SIGKILL sent");
    await delay(150); // let the OS release the file lock
  }

  await assertContractCase("event-store append: no acknowledged command lost across SIGKILL, no torn write", async () => {
    const t = tmp();
    const worker = fileURLToPath(new URL("./append-kill-worker.mjs", import.meta.url));
    try {
      await killMidLoop(worker, { DB_PATH: t.dbPath, ACK_FILE: t.ackFile, AGGREGATE_ID: "wi-1", COUNT: "2000" }, t.dir);
      const acked = ackedIds(t.ackFile);
      assert.ok(acked.length > 0, "expected some acked appends before the kill");

      const store = new SqliteEventStore({ dbPath: t.dbPath });
      const persisted = new Set((await store.loadAggregate({ tenantId: "t1", aggregateType: "work_item", aggregateId: "wi-1" })).map((e) => e.id));
      store.close();

      const lost = acked.filter((id) => !persisted.has(id));
      assert.deepEqual(lost, [], `acknowledged-but-lost events: ${lost.slice(0, 5).join(", ")}`);

      const inv = invariants(t.dbPath);
      assert.equal(inv.eventsWithoutOutbox, 0, "every persisted event has its outbox row");
      for (let i = 0; i < inv.positions.length; i += 1) assert.equal(inv.positions[i], i + 1, "gap-free positions after recovery");
    } finally {
      rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  await assertContractCase("idempotent restart: replaying the same commands after a kill adds no duplicate", async () => {
    const t = tmp();
    const worker = fileURLToPath(new URL("./append-kill-worker.mjs", import.meta.url));
    try {
      await killMidLoop(worker, { DB_PATH: t.dbPath, ACK_FILE: t.ackFile, AGGREGATE_ID: "wi-1", COUNT: "2000" }, t.dir);
      const before = invariants(t.dbPath).events;

      // Replay every acknowledged command with the same idempotency key + expected version.
      const store = new SqliteEventStore({ dbPath: t.dbPath });
      let deduped = 0;
      for (const id of ackedIds(t.ackFile)) {
        const version = Number(id.split("-evt-")[1]);
        const r = await store.append({
          idempotencyKey: id, idempotencyFingerprint: "fp", expectedVersion: version,
          event: { id, schema: "crash.event.v1", tenantId: "t1", aggregateType: "work_item", aggregateId: "wi-1",
            projectId: "p1", occurredAt: "2026-07-24T00:00:00.000Z", actor: { kind: "w", id: "w" }, correlationId: "c", classification: [], payload: { version } },
        });
        if (r.status === "deduplicated") deduped += 1;
      }
      store.close();

      assert.ok(deduped > 0, "replayed commands should be recognized as duplicates");
      assert.equal(invariants(t.dbPath).events, before, "replay added no new event");
    } finally {
      rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}
