/** Context receipt fixtures model disclosure lifecycle and deterministic fake signatures without key custody. */

import { createHash } from "node:crypto";

/** Hash text for deterministic fake signature construction. */
const digest = (value) =>
  createHash("sha256").update(value, "utf8").digest("hex");

/** Implement signature metadata and verification with a test hash, not actual Ed25519 signing. */
export class FakeContextSigner {
  algorithm = "Ed25519";
  issuer;
  keyId;

  /** Configure the issuer and key ID used in fake receipt signatures. */
  constructor({ issuer = "orchestra-test", keyId = "context-key-1" } = {}) {
    this.issuer = issuer;
    this.keyId = keyId;
  }

  /** Hash the key ID and preimage into a recognizable deterministic signature token. */
  sign(preimage) {
    return `fake-ed25519:${digest(`${this.keyId}:${preimage}`)}`;
  }

  /** Require matching algorithm, issuer, key identity, and recomputed fake signature. */
  verify({ preimage, algorithm, issuer, keyId, signature }) {
    return algorithm === this.algorithm &&
      issuer === this.issuer &&
      keyId === this.keyId &&
      signature === this.sign(preimage);
  }
}

/** Retain immutable receipt snapshots alongside mutable disclosure state. */
export class FakeContextReceiptStore {
  #receipts = new Map();

  /** Replay JSON-identical receipts, reject ID collisions, and mark new receipts prepared but undisclosed. */
  commit(receipt) {
    const existing = this.#receipts.get(receipt.receiptId);
    if (existing && JSON.stringify(existing.receipt) !== JSON.stringify(receipt)) {
      throw new Error("receipt id collision");
    }
    if (!existing) {
      this.#receipts.set(receipt.receiptId, {
        receipt: structuredClone(receipt),
        state: "preparedNotDisclosed",
      });
    }
    return structuredClone(this.#receipts.get(receipt.receiptId));
  }

  /** Mark a known receipt disclosed unless it was invalidated. */
  disclose(receiptId) {
    const entry = this.#require(receiptId);
    if (entry.state === "invalidated") {
      throw new Error("invalidated receipt cannot be disclosed");
    }
    entry.state = "disclosed";
    return structuredClone(entry);
  }

  /** Invalidate only an undisclosed prepared receipt, leaving disclosed receipts unchanged. */
  invalidatePrepared(receiptId) {
    const entry = this.#require(receiptId);
    if (entry.state === "preparedNotDisclosed") entry.state = "invalidated";
    return structuredClone(entry);
  }

  /** Return a detached receipt/state pair, or undefined. */
  get(receiptId) {
    const entry = this.#receipts.get(receiptId);
    return entry ? structuredClone(entry) : undefined;
  }

  /** Resolve an internal receipt entry or reject an unknown identity. */
  #require(receiptId) {
    const entry = this.#receipts.get(receiptId);
    if (!entry) throw new Error("unknown receipt");
    return entry;
  }
}
