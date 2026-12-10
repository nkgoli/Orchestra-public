/** Contract cases for Task checkpoint continuity, lineage isolation, and scripted inspection. */

import assert from "node:assert/strict";
import {
  FakeTaskWorkingSetCheckpointStore,
  FakeTaskWorkingSetContentInspector,
  FakeTaskWorkingSetIntegrityProvider,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks append ordering and idempotency, rejects cross-Task checkpoints, and exercises fake integrity seals and content rules. */
export async function verifyContract() {
  const lineage = {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    iterationId: "ITERATION-1",
    featureId: "FEATURE-1",
    taskId: "TASK-1",
    taskVersion: 1,
  };

  /** Builds a checkpoint in the fixed Task lineage, allowing each case to vary identity and sequence. */
  const checkpoint = (overrides = {}) => ({
    ...lineage,
    checkpointId: "checkpoint-1",
    sequence: 1,
    predecessorCheckpointId: null,
    checkpointManifestSha256: "sha256:one",
    ...overrides,
  });

  await assertContractCase("ADR-115: fake Task working-set storage is append-only, idempotent, and sequence checked", async () => {
    const store = new FakeTaskWorkingSetCheckpointStore();
    const request = {
      lineage,
      checkpoint: checkpoint(),
      expectedSequence: 0,
      idempotencyKey: "idempotency-1",
      idempotencyFingerprint: "fingerprint-1",
    };
    assert.equal((await store.append(request)).status, "appended");
    assert.equal((await store.append(request)).status, "duplicate");
    assert.equal(
      (await store.append({ ...request, idempotencyFingerprint: "different" })).status,
      "idempotencyConflict",
    );
    assert.equal(
      (await store.append({
        ...request,
        checkpoint: checkpoint({
          checkpointId: "checkpoint-2",
          sequence: 2,
          predecessorCheckpointId: "checkpoint-1",
        }),
        idempotencyKey: "idempotency-2",
        idempotencyFingerprint: "fingerprint-2",
      })).status,
      "sequenceConflict",
    );
    const nextRequest = {
      ...request,
      checkpoint: checkpoint({
        checkpointId: "checkpoint-2",
        sequence: 2,
        predecessorCheckpointId: "checkpoint-1",
      }),
      expectedSequence: 1,
      idempotencyKey: "idempotency-2",
      idempotencyFingerprint: "fingerprint-2",
    };
    assert.equal((await store.append(nextRequest)).status, "appended");
    assert.equal((await store.loadLatest(lineage)).checkpointId, "checkpoint-2");
    assert.deepEqual(
      (await store.list(lineage)).map(({ checkpointId }) => checkpointId),
      ["checkpoint-1", "checkpoint-2"],
    );
  });

  await assertContractCase("ADR-115/NFR-SEC-001: fake retrieval and append preserve exact Task lineage", async () => {
    const store = new FakeTaskWorkingSetCheckpointStore();
    await store.append({
      lineage,
      checkpoint: checkpoint(),
      expectedSequence: 0,
      idempotencyKey: "idempotency-1",
      idempotencyFingerprint: "fingerprint-1",
    });
    const otherTask = { ...lineage, taskId: "TASK-2" };
    assert.equal(await store.loadLatest(otherTask), null);
    assert.deepEqual(await store.list(otherTask), []);
    assert.equal(
      (await store.append({
        lineage: otherTask,
        checkpoint: checkpoint(),
        expectedSequence: 0,
        idempotencyKey: "idempotency-2",
        idempotencyFingerprint: "fingerprint-2",
      })).status,
      "scopeConflict",
    );
  });

  await assertContractCase("ADR-115: integrity and content-inspection fakes are deterministic and scriptable", () => {
    const first = new FakeTaskWorkingSetIntegrityProvider({ keyId: "key-1" });
    const second = new FakeTaskWorkingSetIntegrityProvider({ keyId: "key-2" });
    assert.equal(first.digest("payload"), first.digest("payload"));
    assert.notDeepEqual(first.seal("payload"), second.seal("payload"));
    assert.equal(first.verify({ preimage: "payload", integrity: first.seal("payload") }), true);
    assert.equal(first.verify({ preimage: "changed", integrity: first.seal("payload") }), false);

    const inspector = new FakeTaskWorkingSetContentInspector();
    inspector.reject(/raw prompt/iu, "raw prompt");
    assert.deepEqual(
      inspector.inspect({ fieldPath: "summary", value: "bounded result", classification: "project" }),
      { status: "allowed" },
    );
    assert.deepEqual(
      inspector.inspect({ fieldPath: "summary", value: "raw prompt", classification: "project" }),
      { status: "rejected", reason: "raw prompt" },
    );
  });
}
