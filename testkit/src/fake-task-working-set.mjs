/** Task checkpoint fixtures model lineage, sequencing, and integrity contracts; signatures here are deterministic test hashes. */

import { createHash } from "node:crypto";

/** Detach working-set fixtures and recorded inputs. */
const clone = (value) => structuredClone(value);

/** Join all scope and Task-version coordinates into the fake store key. */
const lineageKey = (lineage) => [
  lineage.tenantId,
  lineage.workspaceId,
  lineage.projectId,
  lineage.iterationId,
  lineage.featureId,
  lineage.taskId,
  lineage.taskVersion,
].join("\u0000");

/** Select the lineage coordinates embedded in a checkpoint for scope comparison. */
const checkpointLineage = (checkpoint) => ({
  tenantId: checkpoint.tenantId,
  workspaceId: checkpoint.workspaceId,
  projectId: checkpoint.projectId,
  iterationId: checkpoint.iterationId,
  featureId: checkpoint.featureId,
  taskId: checkpoint.taskId,
  taskVersion: checkpoint.taskVersion,
});

/** Expose the integrity-provider shape using fake signatures, not real Ed25519 cryptography. */
export class FakeTaskWorkingSetIntegrityProvider {
  issuer;
  keyId;

  /** Configure the issuer and key identity used by deterministic seals. */
  constructor({
    issuer = "orchestra-test",
    keyId = "task-working-set-key-1",
  } = {}) {
    this.issuer = issuer;
    this.keyId = keyId;
  }

  /** Compute the real SHA-256 content digest used by working-set fixtures. */
  digest(preimage) {
    return `sha256:${createHash("sha256").update(preimage, "utf8").digest("hex")}`;
  }

  /** Wrap the deterministic fake signature in the production-shaped integrity metadata. */
  seal(preimage) {
    return {
      method: "signature",
      algorithm: "Ed25519",
      issuer: this.issuer,
      keyId: this.keyId,
      signature: this.#signature(preimage),
    };
  }

  /** Require matching integrity metadata and the expected fake signature. */
  verify({ preimage, integrity }) {
    return integrity.method === "signature" &&
      integrity.algorithm === "Ed25519" &&
      integrity.issuer === this.issuer &&
      integrity.keyId === this.keyId &&
      integrity.signature === this.#signature(preimage);
  }

  /** Hash key identity and preimage with a separator to produce a recognizable fake signature. */
  #signature(preimage) {
    const digest = createHash("sha256")
      .update(`${this.keyId}\u0000${preimage}`, "utf8")
      .digest("hex");
    return `fake-ed25519:${digest}`;
  }
}

/** Apply ordered test-supplied text rejection rules and record inspection inputs. */
export class FakeTaskWorkingSetContentInspector {
  calls = [];
  rejectedPatterns = [];

  /** Append a substring or regular-expression rule with its rejection reason. */
  reject(pattern, reason) {
    this.rejectedPatterns.push({ pattern, reason });
  }

  /** Record detached input and return the first matching rule, defaulting to allowed. */
  inspect(input) {
    this.calls.push(clone(input));
    const rejection = this.rejectedPatterns.find(({ pattern }) =>
      typeof pattern === "string"
        ? input.value.includes(pattern)
        : pattern.test(input.value)
    );
    return rejection === undefined
      ? { status: "allowed" }
      : { status: "rejected", reason: rejection.reason };
  }
}

/** Retain checkpoint histories per Task lineage with sequence and request-identity fences. */
export class FakeTaskWorkingSetCheckpointStore {
  #lineages = new Map();
  #idempotency = new Map();
  calls = [];

  /** Check scope and receipt replay before enforcing the next sequence and predecessor; record only successful appends. */
  append(request) {
    const requestedKey = lineageKey(request.lineage);
    if (requestedKey !== lineageKey(checkpointLineage(request.checkpoint))) {
      return { status: "scopeConflict" };
    }
    const receiptKey = `${requestedKey}\u0000${request.idempotencyKey}`;
    const receipt = this.#idempotency.get(receiptKey);
    if (receipt !== undefined) {
      return receipt.fingerprint === request.idempotencyFingerprint
        ? { status: "duplicate", checkpoint: clone(receipt.checkpoint) }
        : { status: "idempotencyConflict" };
    }
    const sequence = this.#lineages.get(requestedKey) ?? [];
    const actualSequence = sequence.at(-1)?.sequence ?? 0;
    if (
      request.expectedSequence !== actualSequence ||
      request.checkpoint.sequence !== actualSequence + 1 ||
      (actualSequence === 0
        ? request.checkpoint.predecessorCheckpointId !== null
        : request.checkpoint.predecessorCheckpointId !== sequence.at(-1).checkpointId)
    ) {
      return {
        status: "sequenceConflict",
        expectedSequence: request.expectedSequence,
        actualSequence,
      };
    }
    const checkpoint = clone(request.checkpoint);
    sequence.push(checkpoint);
    this.#lineages.set(requestedKey, sequence);
    this.#idempotency.set(receiptKey, {
      fingerprint: request.idempotencyFingerprint,
      checkpoint,
    });
    this.calls.push(clone(request));
    return { status: "appended", checkpoint: clone(checkpoint) };
  }

  /** Return the newest detached checkpoint for the exact lineage, or null. */
  loadLatest(lineage) {
    const sequence = this.#lineages.get(lineageKey(lineage)) ?? [];
    const checkpoint = sequence.at(-1);
    return checkpoint === undefined ? null : clone(checkpoint);
  }

  /** Find a detached checkpoint by ID within the exact lineage. */
  load({ lineage, checkpointId }) {
    const sequence = this.#lineages.get(lineageKey(lineage)) ?? [];
    const checkpoint = sequence.find((value) => value.checkpointId === checkpointId);
    return checkpoint === undefined ? null : clone(checkpoint);
  }

  /** Return the detached checkpoint sequence in append order. */
  list(lineage) {
    return clone(this.#lineages.get(lineageKey(lineage)) ?? []);
  }
}
