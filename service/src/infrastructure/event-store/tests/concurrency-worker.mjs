/** Append independent aggregates on one shared project using a private SQLite connection. */
import { workerData, parentPort } from "node:worker_threads";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";

const { dbPath, workerId, count } = workerData;
const store = new SqliteEventStore({ dbPath });

for (let i = 0; i < count; i += 1) {
  const id = `evt_${workerId}_${i}`;
  await store.append({
    idempotencyKey: id,
    idempotencyFingerprint: "fp",
    expectedVersion: 0, // unique aggregate per event → never a version conflict
    event: {
      id,
      schema: "orchestra.test.event.v1",
      tenantId: "ten_1",
      aggregateType: "agg",
      aggregateId: id,
      projectId: "prj_1",
      occurredAt: "2026-07-24T00:00:00.000Z",
      actor: { kind: "worker", id: String(workerId) },
      correlationId: "corr",
      classification: [],
      payload: {},
    },
  });
}

store.close();
parentPort.postMessage("done");
