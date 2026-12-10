/** SQLite initialization contention while workers repeatedly open, append and close one database. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { SqliteEventStore } from "../../../../dist/infrastructure/event-store/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify concurrent initialization completes and leaves a gap-free feed containing every append. */
export async function verifyContract() {
  /** Run repeated store construction in a separate worker and surface its completion or error. */
  function runWorker(dbPath, workerId, iterations) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./construct-worker.mjs", import.meta.url), { workerData: { dbPath, workerId, iterations } });
      worker.once("message", resolve);
      worker.once("error", (error) => reject(new Error(error.stack, { cause: error })));
      worker.once("exit", (code) => { if (code !== 0) reject(new Error(`worker ${workerId} exited ${code}`)); });
    });
  }

  await assertContractCase("repeated concurrent construction never throws database-is-locked, and stays consistent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "construct-"));
    const dbPath = join(dir, "events.db");
    const workers = 6;
    const iterations = 30; // 180 concurrent constructions racing the WAL switch + schema init
    const results = await Promise.all(Array.from({ length: workers }, (_, w) => runWorker(dbPath, w, iterations)));
    assert.ok(results.every((r) => r.ok), "every worker completed without a lock error");

    const store = new SqliteEventStore({ dbPath });
    try {
      const page = await store.readProjectFeed({ tenantId: "t1", projectId: "p1", limit: workers * iterations + 10 });
      const positions = page.events.map((e) => Number(e.projectFeed.position)).sort((a, b) => a - b);
      assert.equal(positions.length, workers * iterations, "every append landed exactly once");
      for (let i = 0; i < positions.length; i += 1) assert.equal(positions[i], i + 1, "gap-free after contention");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}
