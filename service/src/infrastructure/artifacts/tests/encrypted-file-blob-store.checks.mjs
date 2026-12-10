/** Encrypted artifact storage contracts, including worker termination at durable write boundaries. */

import assert from "node:assert/strict";
import {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { EncryptedFileArtifactBlobStore } from "../../../../dist/infrastructure/artifacts/index.js";
import {
  FakeArtifactBlobStore,
  FakeArtifactKeyProvider,
  byteChunks,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify encrypted staging, immutable scoped blobs, bounded reads, corruption detection and crash cleanup. */
export async function verifyContract() {
  const boundary = {
    tenantId: "tenant-1",
    projectId: "project-1",
    classification: ["internal"],
    residency: "local-us",
    encryptionKeyRef: "key-1",
    retentionPolicyId: "retention-1",
  };

  /** Create a temporary encrypted store with fake keys and register directory cleanup. */
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-artifacts-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const keys = new FakeArtifactKeyProvider();
    return {
      root,
      keys,
      store: new EncryptedFileArtifactBlobStore({
        dataRoot: root,
        keys,
      }),
    };
  }

  await assertContractCase("NFR-SEC-001: every durable staging byte is encrypted and contains no plaintext canary", async (t) => {
    const { root, store } = await fixture(t);
    const canary = "ORCHESTRA_SECRET_CANARY";
    const staged = await store.stage({
      ingestionId: "ingestion-1",
      boundary,
      maxBytes: 1024,
      chunks: byteChunks(canary),
      now: "2026-06-01T00:00:00.000Z",
    });
    const names = await readdir(join(root, "staging"));
    for (const name of names) {
      const bytes = await readFile(join(root, "staging", name));
      assert.equal(bytes.includes(Buffer.from(canary)), false);
    }
    assert.equal(staged.byteLength, Buffer.byteLength(canary));
    assert.equal(staged.opaqueRef.includes("tenant-1"), false);
  });

  await assertContractCase("NFR-REL-001: blob inventory pages are stable and read only their bounded descriptors", async (t) => {
    const { store } = await fixture(t);
    const staged = [];
    for (let index = 0; index < 4; index += 1) {
      staged.push(
        await store.stage({
          ingestionId: `ingestion-${index}`,
          boundary,
          maxBytes: 1024,
          chunks: byteChunks(`content-${index}`),
          now: "2026-06-01T00:00:00.000Z",
        }),
      );
    }
    for (const candidate of staged.slice(0, 3)) {
      await store.finalize({
        staged: candidate,
        expectedDigest: candidate.digest,
        now: "2026-06-01T00:01:00.000Z",
      });
    }

    const first = await store.listFinalized({ limit: 2 });
    assert.equal(first.blobs.length, 2);
    assert.ok(first.nextAfter);
    const second = await store.listFinalized({
      after: first.nextAfter,
      limit: 2,
    });
    assert.equal(second.blobs.length, 1);
    assert.equal(second.nextAfter, undefined);
    assert.deepEqual(
      [...first.blobs, ...second.blobs].map((blob) => blob.opaqueRef),
      [...first.blobs, ...second.blobs]
        .map((blob) => blob.opaqueRef)
        .sort(),
    );
    assert.equal((await store.listStaged({ limit: 2 })).blobs.length, 1);
    for (const invalid of [
      { limit: 0 },
      { limit: 1_001 },
      { limit: 1.5 },
      { limit: 1, after: "not-an-opaque-ref" },
    ]) {
      await assert.rejects(
        store.listFinalized(invalid),
        /invalid artifact blob page request/,
      );
    }
  });

  await assertContractCase("FR-ART-001: finalize is immutable, restart-readable, range-bounded, and scoped dedup does not cross boundaries", async (t) => {
    const { root, store, keys } = await fixture(t);
    const staged = await store.stage({
      ingestionId: "ingestion-1",
      boundary,
      maxBytes: 1024,
      chunks: byteChunks("immutable", " bytes"),
      now: "2026-06-01T00:00:00.000Z",
    });
    const finalized = await store.finalize({
      staged,
      expectedDigest: staged.digest,
      now: "2026-06-01T00:01:00.000Z",
    });
    assert.equal(
      Buffer.from(
        await store.read({
          blob: finalized,
          range: { start: 0, endExclusive: 9 },
        }),
      ).toString("utf8"),
      "immutable",
    );

    const restarted = new EncryptedFileArtifactBlobStore({
      dataRoot: root,
      keys,
    });
    assert.equal((await restarted.inventory()).finalized.length, 1);
    assert.equal(await restarted.verify(finalized), true);

    const otherStage = await store.stage({
      ingestionId: "ingestion-2",
      boundary: { ...boundary, tenantId: "tenant-2" },
      maxBytes: 1024,
      chunks: byteChunks("immutable bytes"),
      now: "2026-06-01T00:02:00.000Z",
    });
    const otherFinal = await store.finalize({
      staged: otherStage,
      expectedDigest: otherStage.digest,
      now: "2026-06-01T00:03:00.000Z",
    });
    assert.notEqual(otherFinal.opaqueRef, finalized.opaqueRef);
  });

  await assertContractCase("NFR-REL-001: ciphertext corruption is detected and never returned as content", async (t) => {
    const { root, store } = await fixture(t);
    const staged = await store.stage({
      ingestionId: "ingestion-1",
      boundary,
      maxBytes: 1024,
      chunks: byteChunks("content"),
      now: "2026-06-01T00:00:00.000Z",
    });
    const finalized = await store.finalize({
      staged,
      expectedDigest: staged.digest,
      now: "2026-06-01T00:01:00.000Z",
    });
    const path = join(root, "blobs", `${finalized.opaqueRef}.blob`);
    const payload = await readFile(path);
    payload[payload.length - 1] ^= 0xff;
    await writeFile(path, payload);
    assert.equal(await store.verify(finalized), false);
    await assert.rejects(store.read({ blob: finalized }));
  });

  await assertContractCase("NFR-SEC-001: descriptor length bounds are checked before ciphertext allocation", async (t) => {
    const { root, store } = await fixture(t);
    const staged = await store.stage({
      ingestionId: "ingestion-sized",
      boundary,
      maxBytes: 1024,
      chunks: byteChunks("bounded"),
      now: "2026-06-01T00:00:00.000Z",
    });
    const finalized = await store.finalize({
      staged,
      expectedDigest: staged.digest,
      now: "2026-06-01T00:01:00.000Z",
    });
    await appendFile(
      join(root, "blobs", `${finalized.opaqueRef}.blob`),
      Buffer.alloc(1024),
    );
    assert.equal(await store.verify(finalized), false);
    await assert.rejects(
      store.read({ blob: finalized }),
      /size does not match/,
    );
  });

  await assertContractCase("NFR-REL-001/SEC-001: hard kill at every durable blob boundary leaves only discoverable ciphertext", async (t) => {
    for (const boundaryName of [
      "stage_descriptor_durable",
      "stage_ciphertext_durable",
      "final_descriptor_durable",
      "final_ciphertext_promoted",
    ]) {
      const root = await mkdtemp(join(tmpdir(), "orchestra-blob-kill-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
      const key = Buffer.alloc(32, 7);
      const worker = new Worker(
        new URL("./blob-kill-worker.mjs", import.meta.url),
        {
          workerData: {
            root,
            boundary: boundaryName,
            keyHex: key.toString("hex"),
          },
        },
      );
      await new Promise((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
      });
      await worker.terminate();

      for (const directory of ["staging", "blobs"]) {
        const path = join(root, directory);
        for (const name of await readdir(path)) {
          const bytes = await readFile(join(path, name));
          assert.equal(
            bytes.includes(Buffer.from("ORCHESTRA_SECRET_CANARY")),
            false,
            `${boundaryName} leaked plaintext in ${name}`,
          );
        }
      }
      const recovered = new EncryptedFileArtifactBlobStore({
        dataRoot: root,
        keys: {

          /** Return the same synthetic key used by the terminated writer so recovery can inspect its blobs. */
          async resolveKey() {
            return Buffer.from(key);
          },
        },
      });
      const inventory = await recovered.inventory();
      for (const staged of inventory.staged) {
        await recovered.discardStaged(staged);
      }
      for (const finalized of inventory.finalized) {
        await recovered.deleteFinalized(finalized);
      }
      assert.deepEqual(await recovered.inventory(), {
        staged: [],
        finalized: [],
      });
    }
  });

  await assertContractCase("ADR-016 §1: Mode A and the Mode B conformance fake obey the identical blob contract", async (t) => {
    const { store: modeA } = await fixture(t);
    for (const store of [modeA, new FakeArtifactBlobStore()]) {
      const staged = await store.stage({
        ingestionId: `conformance-${store.constructor.name}`,
        boundary,
        maxBytes: 64,
        chunks: byteChunks("contract"),
        now: "2026-06-01T00:00:00.000Z",
      });
      const finalized = await store.finalize({
        staged,
        expectedDigest: staged.digest,
        now: "2026-06-01T00:01:00.000Z",
      });
      assert.equal(await store.verify(finalized), true);
      assert.equal(
        Buffer.from(await store.read({ blob: finalized })).toString(),
        "contract",
      );
      assert.equal((await store.inventory()).finalized.length, 1);
      assert.equal(await store.deleteFinalized(finalized), true);
      assert.equal((await store.inventory()).finalized.length, 0);
    }
  });
}
