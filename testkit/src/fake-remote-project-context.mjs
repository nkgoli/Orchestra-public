/** Remote context fixture: real digests and recognizable fake signatures, without real signing. */

import { createHash } from "node:crypto";

/** Compute the prefixed SHA-256 value used by fake context cryptography. */
const digest = (value) => `sha256:${createHash("sha256").update(value).digest("hex")}`;

/** Provide real digests and deterministic fake signatures for context-integrity contracts. */
export class FakeRemoteProjectContextCryptography {
  signingKeyId;

  /** Configure the signing-key identity used in fake signatures. */
  constructor({ signingKeyId = "remote-context-key-1" } = {}) {
    this.signingKeyId = signingKeyId;
  }

  /** Return the protocol-prefixed SHA-256 digest. */
  digest(value) {
    return digest(value);
  }

  /** Return a recognizable fake signature bound to key identity and preimage. */
  sign(preimage) {
    return {
      signingKeyId: this.signingKeyId,
      issuerSignature: `fake-ed25519:${digest(`${this.signingKeyId}\u0000${preimage}`)}`,
    };
  }

  /** Compare key identity and recomputed fake signature; no Ed25519 verification occurs. */
  verify({ preimage, signingKeyId, issuerSignature }) {
    return (
      signingKeyId === this.signingKeyId &&
      issuerSignature === `fake-ed25519:${digest(`${signingKeyId}\u0000${preimage}`)}`
    );
  }
}
