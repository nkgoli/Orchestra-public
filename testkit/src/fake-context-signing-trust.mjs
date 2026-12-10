/** ADR-043/353: issuer trust records in memory: one key signs, imported keys only verify, and a key's ID is its own. */
import { createHash, createPublicKey } from "node:crypto";

export class FakeContextSigningTrust {
  #current;
  #trusted = new Map();

  /** `current` is this installation's public key and its ID. */
  constructor(current) {
    this.#current = current;
  }

  currentKey() {
    return { keyId: this.#current.keyId, publicKey: this.#current.publicKey.export({ format: "der", type: "spki" }).toString("base64url") };
  }

  verificationKey(keyId) {
    return keyId === this.#current.keyId ? this.#current.publicKey : this.#trusted.get(keyId);
  }

  /** The imported keys, for assertions. */
  get trusted() {
    return [...this.#trusted.keys()];
  }

  async trust(input) {
    let key;
    try { key = createPublicKey({ key: Buffer.from(input.publicKey, "base64url"), format: "der", type: "spki" }); } catch {
      throw Object.assign(new Error("PROJECT_ARCHIVE_KEY_INVALID"), { reasonCode: "PROJECT_ARCHIVE_KEY_INVALID" });
    }
    const keyId = `context-key:${createHash("sha256").update(key.export({ format: "der", type: "spki" })).digest("hex").slice(0, 24)}`;
    if (key.asymmetricKeyType !== "ed25519" || keyId !== input.keyId) {
      throw Object.assign(new Error("PROJECT_ARCHIVE_KEY_INVALID"), { reasonCode: "PROJECT_ARCHIVE_KEY_INVALID" });
    }
    if (keyId !== this.#current.keyId) this.#trusted.set(keyId, key);
  }
}
