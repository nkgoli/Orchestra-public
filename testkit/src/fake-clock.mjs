/** Deterministic time and cancellable sleep for tests; callers explicitly advance every deadline. */
import { FakeCancellationError } from "./errors.mjs";

/**
 * A manually advanced clock. It never reads wall-clock time or creates real timers.
 */
export class FakeClock {
  #nowMs;
  #nextSequence = 0;
  #sleeps = new Map();

  /** Seed the synthetic clock without reading wall time. @param {number} [startMs] */
  constructor(startMs = 0) {
    assertTimestamp(startMs, "startMs");
    this.#nowMs = startMs;
  }

  /** Read the current synthetic timestamp in milliseconds. @returns {number} */
  nowMs() {
    return this.#nowMs;
  }

  /** Return a fresh Date so callers cannot mutate the stored time. @returns {Date} */
  now() {
    return new Date(this.#nowMs);
  }

  /** Count outstanding waits for leak assertions. @returns {number} */
  get pendingSleeps() {
    return this.#sleeps.size;
  }

  /**
   * Wait for explicit clock advancement; cancellation removes the pending entry.
   * @param {number} durationMs
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<void>}
   */
  sleep(durationMs, { signal } = {}) {
    assertDuration(durationMs);
    if (signal?.aborted) {
      return Promise.reject(cancellationError(signal.reason));
    }
    if (durationMs === 0) {
      return Promise.resolve();
    }

    const sequence = this.#nextSequence;
    this.#nextSequence += 1;

    return new Promise((resolve, reject) => {

      /** Remove the pending sleep before rejecting so future advances cannot resolve a cancelled wait. */
      const onAbort = () => {
        this.#sleeps.delete(sequence);
        reject(cancellationError(signal?.reason));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#sleeps.set(sequence, {
        dueAt: this.#nowMs + durationMs,
        onAbort,
        reject,
        resolve,
        signal,
      });
    });
  }

  /** Advance by a nonnegative duration and resolve due sleeps. @param {number} durationMs */
  advanceBy(durationMs) {
    assertDuration(durationMs);
    this.advanceTo(this.#nowMs + durationMs);
  }

  /** Resolve due waits by deadline then registration order; time never moves backwards. @param {number} targetMs */
  advanceTo(targetMs) {
    assertTimestamp(targetMs, "targetMs");
    if (targetMs < this.#nowMs) {
      throw new RangeError("FakeClock cannot move backwards");
    }

    const due = [...this.#sleeps.entries()]
      .filter(([, sleep]) => sleep.dueAt <= targetMs)
      .sort(
        ([leftSequence, left], [rightSequence, right]) =>
          left.dueAt - right.dueAt || leftSequence - rightSequence,
      );

    for (const [sequence, sleep] of due) {
      if (!this.#sleeps.delete(sequence)) {
        continue;
      }
      this.#nowMs = sleep.dueAt;
      sleep.signal?.removeEventListener("abort", sleep.onAbort);
      sleep.resolve();
    }
    this.#nowMs = targetMs;
  }
}

/** Accept only integer milliseconds that JavaScript can represent exactly. */
function assertTimestamp(value, name) {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be a safe integer`);
  }
}

/** Reject fractional, negative and unsafe durations before scheduling or advancing time. */
function assertDuration(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("durationMs must be a non-negative safe integer");
  }
}

/** Preserve the abort reason in the testkit cancellation type. */
function cancellationError(reason) {
  return new FakeCancellationError(reason);
}
