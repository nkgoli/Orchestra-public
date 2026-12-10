/** Deterministic fake for the native remote-pairing keychain boundary. */
export class FakeRemotePairingCredentialStore {
  #nextRef = 0;
  #records = new Map();
  #nextFailure = new Map();

  /** Validate and copy a 32-byte secret under a deterministic version-one credential handle. */
  async create(secret) {
    this.#consumeFailure("create");
    validateSecret(secret);
    this.#nextRef += 1;
    const credentialRef = `00000000-0000-4000-8000-${this.#nextRef
      .toString(16)
      .padStart(12, "0")}`;
    this.#records.set(credentialRef, {
      vaultVersion: 1,
      secret: new Uint8Array(secret),
    });
    return { credentialRef, vaultVersion: 1 };
  }

  /** Validate the handle and return copied secret bytes after any scripted failure. */
  async materialize(handle) {
    this.#consumeFailure("materialize");
    const record = this.#record(handle);
    return new Uint8Array(record.secret);
  }

  /** Zero stored bytes before deletion, treating an absent credential as missing. */
  async delete(handle) {
    this.#consumeFailure("delete");
    let record;
    try {
      record = this.#record(handle);
    } catch (error) {
      if (error instanceof Error && error.message === "CREDENTIAL_UNAVAILABLE") {
        return "missing";
      }
      throw error;
    }
    record.secret.fill(0);
    this.#records.delete(handle.credentialRef);
    return "deleted";
  }

  /** Check handle existence without exposing secret bytes. */
  has(credentialRef) {
    return this.#records.has(credentialRef);
  }

  /** Count stored credential records. */
  size() {
    return this.#records.size;
  }

  /** Configure a one-shot failure for a supported credential operation. */
  failNext(operation, message = "CREDENTIAL_STORE_FAILURE") {
    if (!["create", "materialize", "delete"].includes(operation)) {
      throw new Error("INVALID_CREDENTIAL_STORE_OPERATION");
    }
    this.#nextFailure.set(operation, new Error(message));
  }

  /** Remove and throw the operation-specific failure once. */
  #consumeFailure(operation) {
    const error = this.#nextFailure.get(operation);
    if (error === undefined) return;
    this.#nextFailure.delete(operation);
    throw error;
  }

  /** Validate handle shape, existence, and vault version before exposing an internal record. */
  #record(handle) {
    if (
      typeof handle?.credentialRef !== "string" ||
      !Number.isSafeInteger(handle?.vaultVersion) ||
      handle.vaultVersion < 1
    ) {
      throw new Error("INVALID_CREDENTIAL_REQUEST");
    }
    const record = this.#records.get(handle.credentialRef);
    if (record === undefined) throw new Error("CREDENTIAL_UNAVAILABLE");
    if (record.vaultVersion !== handle.vaultVersion) {
      throw new Error("CREDENTIAL_VERSION_CONFLICT");
    }
    return record;
  }
}

/** Require exactly 32 bytes in a typed array for pairing-secret fixtures. */
function validateSecret(secret) {
  if (!(secret instanceof Uint8Array) || secret.byteLength !== 32) {
    throw new Error("INVALID_CREDENTIAL_REQUEST");
  }
}
