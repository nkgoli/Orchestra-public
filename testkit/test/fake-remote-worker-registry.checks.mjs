/** Contract cases for worker records and project-pool storage faults. */

import assert from "node:assert/strict";
import { FakeRemoteWorkerRegistry } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks copied worker state, stale version rejection, and a one-shot pool-save failure that leaves no record. */
export async function verifyContract() {
  await assertContractCase("remote worker fake stores clones with optimistic versions", () => {
    const registry = new FakeRemoteWorkerRegistry();
    const worker = { nodeId: "node-1", version: 1, nested: { ready: false } };

    assert.deepEqual(registry.saveWorker({ worker, expectedVersion: 0 }), {
      status: "saved",
      version: 1,
    });
    worker.nested.ready = true;
    assert.equal(registry.loadWorker("node-1").nested.ready, false);
    assert.deepEqual(registry.saveWorker({ worker: { ...worker, version: 2 }, expectedVersion: 0 }), {
      status: "versionConflict",
      actualVersion: 1,
    });
  });

  await assertContractCase("remote worker fake isolates project pools and scripts storage failures", () => {
    const registry = new FakeRemoteWorkerRegistry();
    const failure = new Error("storage unavailable");
    registry.scriptSaveFailure(failure);

    assert.throws(
      () =>
        registry.savePool({
          pool: { projectId: "project-1", version: 1, entries: [] },
          expectedVersion: 0,
        }),
      failure,
    );
    assert.equal(registry.loadPool("project-1"), null);
    assert.deepEqual(
      registry.savePool({
        pool: { projectId: "project-1", version: 1, entries: [] },
        expectedVersion: 0,
      }),
      { status: "saved", version: 1 },
    );
  });
}
