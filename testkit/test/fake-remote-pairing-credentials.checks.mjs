/** Contract case for independent pairing-secret handles in the in-memory vault. */

import assert from "node:assert/strict";
import { FakeRemotePairingCredentialStore } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks copied input bytes and exact-handle deletion without affecting another credential. */
export async function verifyContract() {
  await assertContractCase("FR-REMOTE-008: fake remote pairing credentials are handle-bound and delete exactly", async () => {
    const store = new FakeRemotePairingCredentialStore();
    const firstSecret = new Uint8Array(32).fill(1);
    const secondSecret = new Uint8Array(32).fill(2);
    const first = await store.create(firstSecret);
    const second = await store.create(secondSecret);

    firstSecret.fill(9);
    assert.deepEqual(await store.materialize(first), new Uint8Array(32).fill(1));
    assert.deepEqual(await store.materialize(second), new Uint8Array(32).fill(2));
    assert.equal(await store.delete(first), "deleted");
    assert.equal(await store.delete(first), "missing");
    await assert.rejects(store.materialize(first), /CREDENTIAL_UNAVAILABLE/u);
    assert.deepEqual(await store.materialize(second), new Uint8Array(32).fill(2));
  });
}
