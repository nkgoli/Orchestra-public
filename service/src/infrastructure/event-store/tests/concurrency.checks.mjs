/** Cross-connection SQLite append contention using four independent worker threads. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify concurrent appends allocate every project position exactly once. */
export async function verifyContract() {
  /** Start an append worker and resolve its completion message or propagate its failure. */
  function runWorker(dbPath, workerId, count) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./concurrency-worker.mjs", import.meta.url), {
        workerData: { dbPath, workerId, count },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`worker ${workerId} exited ${code}`));
      });
    });
  }

  await assertContractCase("concurrent writers get gap-free project positions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "es-conc-"));
    const dbPath = join(dir, "events.db");
    // Create the schema up front so workers only append.
    new SqliteEventStore({ dbPath }).close();

    const workers = 4;
    const per = 25;
    await Promise.all(Array.from({ length: workers }, (_, w) => runWorker(dbPath, w, per)));

    const store = new SqliteEventStore({ dbPath });
    try {
      const page = await store.readProjectFeed({ tenantId: "ten_1", projectId: "prj_1", limit: workers * per + 10 });
      const positions = page.events.map((e) => Number(e.projectFeed.position)).sort((a, b) => a - b);
      assert.equal(positions.length, workers * per, "every append landed");
      for (let i = 0; i < positions.length; i += 1) {
        assert.equal(positions[i], i + 1, `position ${i + 1} is present and unique (gap-free)`);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}
