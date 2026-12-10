/** In-memory artifact custody, metadata, authorization, and processor doubles for ingestion/recovery tests. */

import { createHash, randomBytes } from "node:crypto";

/** Hold copied key bytes by reference ID; inject explicit entries when deterministic key material matters. */
export class FakeArtifactKeyProvider {
  #keys = new Map();

  /** Copy provided keys, defaulting to one randomly generated test key. */
  constructor(entries = [["key-1", randomBytes(32)]]) {
    for (const [ref, key] of entries) {
      this.#keys.set(ref, Buffer.from(key));
    }
  }

  /** Return copied key bytes or reject an unknown key reference. */
  async resolveKey(keyRef) {
    const key = this.#keys.get(keyRef);
    if (key === undefined) throw new Error("unknown key reference");
    return Buffer.from(key);
  }
}

/** Retain staged and finalized bytes separately to model ingestion and cleanup boundaries. */
export class FakeArtifactBlobStore {
  #staged = new Map();
  #finalized = new Map();
  stageCalls = 0;
  finalizeCalls = 0;
  discardCalls = 0;

  /** Consume chunks within the byte quota and retain a copied staging blob with deterministic identity and real digest. */
  async stage({ ingestionId, boundary, maxBytes, chunks, now }) {
    this.stageCalls += 1;
    const pieces = [];
    let length = 0;
    for await (const chunk of chunks) {
      length += chunk.byteLength;
      if (length > maxBytes) throw new Error("quota exceeded");
      pieces.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(pieces, length);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const opaqueRef = createHash("sha256")
      .update(`stage:${ingestionId}:${JSON.stringify(boundary)}`)
      .digest("hex");
    const staged = {
      ingestionId,
      opaqueRef,
      boundary: structuredClone(boundary),
      digest,
      byteLength: length,
      createdAt: now,
    };
    this.#staged.set(opaqueRef, { blob: staged, bytes });
    return structuredClone(staged);
  }

  /** Require a stored stage matching the expected digest, copy it to finalized storage, and remove the stage. */
  async finalize({ staged, expectedDigest, now }) {
    this.finalizeCalls += 1;
    const stored = this.#staged.get(staged.opaqueRef);
    if (stored === undefined || stored.blob.digest !== expectedDigest) {
      throw new Error("stage missing or mismatched");
    }
    const opaqueRef = createHash("sha256")
      .update(`final:${expectedDigest}:${JSON.stringify(staged.boundary)}`)
      .digest("hex");
    const blob = { ...structuredClone(staged), opaqueRef, finalizedAt: now };
    this.#finalized.set(opaqueRef, { blob, bytes: Buffer.from(stored.bytes) });
    this.#staged.delete(staged.opaqueRef);
    return structuredClone(blob);
  }

  /** Return copied finalized bytes or the requested slice without performing an integrity check. */
  async read({ blob, range }) {
    const stored = this.#finalized.get(blob.opaqueRef);
    if (stored === undefined) throw new Error("missing");
    const bytes = Buffer.from(stored.bytes);
    return range === undefined
      ? bytes
      : bytes.slice(range.start, range.endExclusive);
  }

  /** Compare the finalized record and actual byte digest with the supplied blob reference. */
  async verify(blob) {
    const stored = this.#finalized.get(blob.opaqueRef);
    return (
      stored !== undefined &&
      stored.blob.digest === blob.digest &&
      `sha256:${createHash("sha256").update(stored.bytes).digest("hex")}` ===
        blob.digest
    );
  }

  /** Count cleanup and remove the staged entry if present. */
  async discardStaged(staged) {
    this.discardCalls += 1;
    this.#staged.delete(staged.opaqueRef);
  }

  /** Remove finalized content by opaque reference and report whether it existed. */
  async deleteFinalized(blob) {
    return this.#finalized.delete(blob.opaqueRef);
  }

  /** Return detached metadata for both custody phases without exposing stored bytes. */
  async inventory() {
    return {
      staged: [...this.#staged.values()].map(({ blob }) =>
        structuredClone(blob),
      ),
      finalized: [...this.#finalized.values()].map(({ blob }) =>
        structuredClone(blob),
      ),
    };
  }

  /** Validate page bounds and list staged metadata in opaque-reference order. */
  async listStaged({ after, limit }) {
    validateBlobPageRequest({ after, limit });
    return pageBlobs(this.#staged, after, limit);
  }

  /** Validate page bounds and list finalized metadata in opaque-reference order. */
  async listFinalized({ after, limit }) {
    validateBlobPageRequest({ after, limit });
    return pageBlobs(this.#finalized, after, limit);
  }

  /** Flip the first byte of nonempty finalized content without updating its digest. */
  corrupt(opaqueRef) {
    const stored = this.#finalized.get(opaqueRef);
    if (stored !== undefined) stored.bytes[0] = (stored.bytes[0] ?? 0) ^ 0xff;
  }
}

/** Page sorted opaque references strictly after the cursor, exposing a next cursor only when records remain. */
function pageBlobs(records, after, limit) {
  const opaqueRefs = [...records.keys()]
    .filter((opaqueRef) => after === undefined || opaqueRef > after)
    .sort();
  const selected = opaqueRefs.slice(0, limit);
  const blobs = selected.map((opaqueRef) =>
    structuredClone(records.get(opaqueRef).blob),
  );
  const last = opaqueRefs.length > selected.length ? selected.at(-1) : undefined;
  return {
    blobs,
    ...(last === undefined ? {} : { nextAfter: last }),
  };
}

/** Require a bounded positive page size and an optional lowercase digest-shaped cursor. */
function validateBlobPageRequest({ after, limit }) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1_000 ||
    (after !== undefined && !/^[a-f0-9]{64}$/.test(after))
  ) {
    throw new TypeError("invalid artifact blob page request");
  }
}
