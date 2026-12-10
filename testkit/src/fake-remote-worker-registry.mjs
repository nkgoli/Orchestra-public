/** In-memory worker and project-pool storage for version-conflict and failure-injection tests. */

/** Detach worker/pool snapshots at the fake storage boundary. */
function clone(value) {
  return structuredClone(value);
}

/**
 * Deterministic optimistic store for remote-worker aggregate tests. Business decisions stay
 * in the production domain; this fake only records exact versions and scripted failures.
 */
export class FakeRemoteWorkerRegistry {
  #workers = new Map();
  #pools = new Map();
  #saveFailures = [];

  calls = [];

  /** Queue a thrown value shared by the next worker or pool save. */
  scriptSaveFailure(error) {
    this.#saveFailures.push(error);
  }

  /** Resolve a worker by node ID from either supported input shape and record the lookup. */
  loadWorker(input) {
    const nodeId = typeof input === "string" ? input : input.nodeId;
    this.calls.push({ kind: "loadWorker", nodeId });
    const worker = this.#workers.get(nodeId);
    return worker === undefined ? null : clone(worker);
  }

  /** Consume any injected failure and compare the worker version before replacement. */
  saveWorker({ worker, expectedVersion }) {
    this.calls.push({ kind: "saveWorker", nodeId: worker.nodeId, expectedVersion });
    this.#throwScriptedFailure();
    const current = this.#workers.get(worker.nodeId);
    const actualVersion = current?.version ?? 0;
    if (actualVersion !== expectedVersion) {
      return { status: "versionConflict", actualVersion };
    }
    this.#workers.set(worker.nodeId, clone(worker));
    return { status: "saved", version: worker.version };
  }

  /** Return a detached project-pool snapshot or null. */
  loadPool(projectId) {
    this.calls.push({ kind: "loadPool", projectId });
    const pool = this.#pools.get(projectId);
    return pool === undefined ? null : clone(pool);
  }

  /** Consume any injected failure and compare the pool version before replacement. */
  savePool({ pool, expectedVersion }) {
    this.calls.push({ kind: "savePool", projectId: pool.projectId, expectedVersion });
    this.#throwScriptedFailure();
    const current = this.#pools.get(pool.projectId);
    const actualVersion = current?.version ?? 0;
    if (actualVersion !== expectedVersion) {
      return { status: "versionConflict", actualVersion };
    }
    this.#pools.set(pool.projectId, clone(pool));
    return { status: "saved", version: pool.version };
  }

  /** Consume and throw the next queued save failure, if present. */
  #throwScriptedFailure() {
    const error = this.#saveFailures.shift();
    if (error !== undefined) throw error;
  }
}
