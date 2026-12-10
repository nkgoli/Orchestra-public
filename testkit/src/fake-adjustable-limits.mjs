/**
 * ADR-327 fakes for adjustable limits: a scripted limits port and an in-memory Settings record.
 * Neither holds the registry or its rules; tests choose every value they depend on.
 */

/**
 * A scripted `AdjustableLimitsPort`. A key without a value reads from the fallback port, or throws when there
 * is none, so a test never depends on a default it did not choose. Values can change mid-test to check that a
 * use site reads them live, and every read is recorded.
 */
export class FakeAdjustableLimits {
  #values;
  #fallback;
  #failures = new Map();
  #reads = [];

  /** `values` maps limit keys to numbers in each limit's own unit; `fallback` is any port, such as the service's defaults. */
  constructor({ values = {}, fallback } = {}) {
    this.#values = new Map(Object.entries(values));
    this.#fallback = fallback;
  }

  /** The scripted value, else the fallback's, else a typed failure. */
  value(key) {
    this.#reads.push(key);
    const failure = this.#failures.get(key);
    if (failure !== undefined) throw failure;
    if (this.#values.has(key)) return this.#values.get(key);
    if (this.#fallback !== undefined) return this.#fallback.value(key);
    throw new Error(`FAKE_LIMIT_UNSET:${key}`);
  }

  /** Set one value; `undefined` removes it so the fallback applies again. */
  set(key, value) {
    if (value === undefined) this.#values.delete(key);
    else this.#values.set(key, value);
  }

  /** Misbehave on script: reading this key throws until `restore`. */
  failOn(key, error = new Error(`FAKE_LIMIT_READ_FAILED:${key}`)) {
    this.#failures.set(key, error);
  }

  /** Stop failing reads of this key. */
  restore(key) {
    this.#failures.delete(key);
  }

  /** The keys read so far, in order. */
  get reads() {
    return [...this.#reads];
  }
}

/**
 * An in-memory Settings record with the service's version fence and idempotent replay. It stores whatever
 * values it is given; validating them is the domain's job, not the fake's. `limits` reads the saved values
 * over the fallback port, and `file` is the limits.json reading the test supplies.
 */
export class FakeLimitSettings {
  #version = 0;
  #values = {};
  #receipts = new Map();
  #nextFailure;
  #fallback;
  #updates = [];

  constructor({ fallback, file = { status: "absent", values: {}, rejected: [] } } = {}) {
    this.#fallback = fallback;
    this.file = file;
    this.limits = { value: (key) => this.#read(key) };
  }

  /** The saved values with their version. */
  async settings() {
    return { version: this.#version, values: { ...this.#values } };
  }

  /** Apply a change at the expected version: null removes a value. A replayed key saves nothing and returns the current record, as the service does. */
  async update(command) {
    this.#updates.push(structuredClone(command));
    if (this.#nextFailure !== undefined) {
      const failure = this.#nextFailure;
      this.#nextFailure = undefined;
      throw failure;
    }
    const fingerprint = JSON.stringify({ expectedVersion: command.expectedVersion, values: command.values });
    const receipt = this.#receipts.get(command.idempotencyKey);
    if (receipt !== undefined) {
      if (receipt !== fingerprint) throw changedError();
      return this.settings();
    }
    if (command.expectedVersion !== this.#version) throw changedError();
    const values = { ...this.#values };
    for (const [key, value] of Object.entries(command.values ?? {})) {
      if (value === null) delete values[key];
      else values[key] = value;
    }
    this.#values = values;
    this.#version += 1;
    this.#receipts.set(command.idempotencyKey, fingerprint);
    return this.settings();
  }

  /** Misbehave on script: the next update throws this error without saving. */
  failNextUpdate(error) {
    this.#nextFailure = error;
  }

  /** Every update command received, in order. */
  get updates() {
    return structuredClone(this.#updates);
  }

  /** A saved value, else the limits.json value, else the fallback's. */
  #read(key) {
    if (Object.hasOwn(this.#values, key)) return this.#values[key];
    if (Object.hasOwn(this.file.values ?? {}, key)) return this.file.values[key];
    if (this.#fallback !== undefined) return this.#fallback.value(key);
    throw new Error(`FAKE_LIMIT_UNSET:${key}`);
  }
}

/** The service's refusal of a stale or conflicting change. */
function changedError() {
  return Object.assign(new Error("LIMIT_SETTINGS_CHANGED"), { statusCode: 409, orchestraReasonCode: "LIMIT_SETTINGS_CHANGED" });
}
