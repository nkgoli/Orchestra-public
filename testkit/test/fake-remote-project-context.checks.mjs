/** Contract case for the remote context cryptography fake. */

import assert from "node:assert/strict";
import { FakeRemoteProjectContextCryptography } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks prefixed digests and that a signature verifies only for its own preimage and key identity. */
export async function verifyContract() {
  await assertContractCase("remote context cryptography fake digests, signs and verifies by key identity", () => {
    const cryptography = new FakeRemoteProjectContextCryptography();
    assert.match(cryptography.digest(new Uint8Array([1, 2, 3])), /^sha256:[0-9a-f]{64}$/);
    assert.equal(cryptography.digest("grant-1"), cryptography.digest("grant-1"));

    const signed = cryptography.sign("grant-1");
    assert.equal(signed.signingKeyId, "remote-context-key-1");
    assert.equal(cryptography.verify({ preimage: "grant-1", ...signed }), true);
    assert.equal(cryptography.verify({ preimage: "grant-2", ...signed }), false);
    assert.equal(new FakeRemoteProjectContextCryptography({ signingKeyId: "other" }).verify({ preimage: "grant-1", ...signed }), false);
  });
}
