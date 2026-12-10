/** Artifact writer that pauses at a selected durable boundary for termination by the storage contract. */

import { parentPort, workerData } from "node:worker_threads";

import { EncryptedFileArtifactBlobStore } from "../../../../dist/infrastructure/artifacts/index.js";

const key = Buffer.from(workerData.keyHex, "hex");
const store = new EncryptedFileArtifactBlobStore({
  dataRoot: workerData.root,
  keys: {

    /** Copy the supplied synthetic encryption key for each lookup. */
    async resolveKey() {
      return Buffer.from(key);
    },
  },

  /** Notify the parent at the selected boundary and block until the worker is terminated. */
  checkpoint(boundary) {
    if (boundary !== workerData.boundary) return;
    parentPort.postMessage({ boundary });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  },
});

/** Yield a plaintext canary used to detect accidental unencrypted persistence. */
async function* chunks() {
  yield Buffer.from("ORCHESTRA_SECRET_CANARY");
}

const staged = await store.stage({
  ingestionId: "kill-ingestion",
  boundary: {
    tenantId: "tenant-1",
    projectId: "project-1",
    classification: ["restricted"],
    residency: "local-us",
    encryptionKeyRef: "key-1",
    retentionPolicyId: "retention-1",
  },
  maxBytes: 1024,
  chunks: chunks(),
  now: "2026-06-01T00:00:00.000Z",
});
await store.finalize({
  staged,
  expectedDigest: staged.digest,
  now: "2026-06-01T00:01:00.000Z",
});
