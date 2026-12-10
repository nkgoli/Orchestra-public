/** Context-signature and disclosure checks for the project-context scenario. */

import assert from "node:assert/strict";
import {
  FakeContextReceiptStore,
  FakeContextSigner,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Verify key-bound fake signatures, immutable receipt identity, and disclosure/invalidation transitions. */
export async function verifyContract() {
  const receipt = {
    receiptId: "receipt-1",
    receiptHash: "hash-1",
    state: "preparedNotDisclosed",
  };

  await assertContractCase("fake context signer is stable and key-bound", () => {
    const signer = new FakeContextSigner({ keyId: "key-1" });
    assert.equal(signer.sign("payload"), signer.sign("payload"));
    assert.notEqual(
      signer.sign("payload"),
      new FakeContextSigner({ keyId: "key-2" }).sign("payload"),
    );
    assert.equal(signer.verify({
      preimage: "payload",
      algorithm: signer.algorithm,
      issuer: signer.issuer,
      keyId: signer.keyId,
      signature: signer.sign("payload"),
    }), true);
    assert.equal(signer.verify({
      preimage: "changed",
      algorithm: signer.algorithm,
      issuer: signer.issuer,
      keyId: signer.keyId,
      signature: signer.sign("payload"),
    }), false);
  });

  await assertContractCase("fake receipt store commits idempotently and models disclosure", () => {
    const store = new FakeContextReceiptStore();
    assert.deepEqual(store.commit(receipt), store.commit(receipt));
    assert.equal(store.disclose(receipt.receiptId).state, "disclosed");
    assert.equal(store.invalidatePrepared(receipt.receiptId).state, "disclosed");
  });

  await assertContractCase("fake receipt store rejects collisions and disclosure after invalidation", () => {
    const store = new FakeContextReceiptStore();
    store.commit(receipt);
    assert.throws(
      () => store.commit({ ...receipt, receiptHash: "different" }),
      /collision/,
    );
    store.invalidatePrepared(receipt.receiptId);
    assert.throws(() => store.disclose(receipt.receiptId), /invalidated/);
  });
}
