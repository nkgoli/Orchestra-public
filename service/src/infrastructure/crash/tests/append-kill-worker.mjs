// Crash-battery child: append events through the productionized TS event store and, AFTER
// each append() promise resolves (post-commit), record the id to an ack file. The parent
// SIGKILLs mid-loop. Invariant: acked ⊆ persisted — no acknowledged command lost (NFR-REL-001).
import { appendFileSync } from "node:fs";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";

const dbPath = process.env.DB_PATH;
const ackFile = process.env.ACK_FILE;
const aggregateId = process.env.AGGREGATE_ID ?? "wi-1";
const count = Number(process.env.COUNT ?? "1000");
const store = new SqliteEventStore({ dbPath });

for (let version = 0; version < count; version += 1) {
  const id = `${aggregateId}-evt-${version}`;
  const r = await store.append({
    idempotencyKey: id,
    idempotencyFingerprint: "fp",
    expectedVersion: version,
    event: {
      id, schema: "crash.event.v1", tenantId: "t1", aggregateType: "work_item", aggregateId,
      projectId: "p1", occurredAt: "2026-07-24T00:00:00.000Z", actor: { kind: "w", id: "w" },
      correlationId: "c", classification: [], payload: { version },
    },
  });
  if (r.status !== "appended") throw new Error(`unexpected ${r.status}`);
  appendFileSync(ackFile, id + "\n"); // post-commit ack
}
store.close();
