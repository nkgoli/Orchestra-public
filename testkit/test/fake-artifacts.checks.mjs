/** Contract cases for in-memory artifact bytes, including bounded pagination. */

import assert from "node:assert/strict";
import { FakeArtifactBlobStore, byteChunks } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks staged blob integrity, corruption detection and blob page limits. */
export async function verifyContract() {
  const boundary = {
    tenantId: "tenant-1",
    projectId: "project-1",
    classification: ["internal"],
    residency: "local-us",
    encryptionKeyRef: "key-1",
    retentionPolicyId: "retention-1",
  };

  await assertContractCase("FR-ART-001: fake blob store preserves stage/finalize/read/reconcile semantics", async () => {
    const blobs = new FakeArtifactBlobStore();
    const staged = await blobs.stage({
      ingestionId: "ingestion-1",
      boundary,
      maxBytes: 100,
      chunks: byteChunks("content"),
      now: "2026-06-01T00:00:00.000Z",
    });
    const finalized = await blobs.finalize({
      staged,
      expectedDigest: staged.digest,
      now: "2026-06-01T00:01:00.000Z",
    });
    assert.equal(Buffer.from(await blobs.read({ blob: finalized })).toString(), "content");
    assert.equal(await blobs.verify(finalized), true);
    blobs.corrupt(finalized.opaqueRef);
    assert.equal(await blobs.verify(finalized), false);
    for (const invalid of [
      { limit: 0 },
      { limit: 1_001 },
      { limit: 1.5 },
      { limit: 1, after: "not-an-opaque-ref" },
    ]) {
      await assert.rejects(
        blobs.listFinalized(invalid),
        /invalid artifact blob page request/,
      );
    }
  });
}
