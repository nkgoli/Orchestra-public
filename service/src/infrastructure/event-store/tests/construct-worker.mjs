/** Repeatedly open the shared SQLite file, append one event and close to contend on initialization. */
import { workerData, parentPort } from "node:worker_threads";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";

const { dbPath, workerId, iterations } = workerData;
for (let i = 0; i < iterations; i += 1) {
  const events = new SqliteEventStore({ dbPath });
  const id = `w${workerId}-i${i}`;
  await events.append({
    idempotencyKey: id, idempotencyFingerprint: "fp", expectedVersion: 0,
    event: { id, schema: "c.v1", tenantId: "t1", aggregateType: "agg", aggregateId: id, projectId: "p1",
      occurredAt: "2026-07-24T00:00:00.000Z", actor: { kind: "w", id: String(workerId) }, correlationId: "c", classification: [], payload: {} },
  });
  events.close();
}
parentPort.postMessage({ ok: true });
