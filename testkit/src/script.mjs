/** Shared cancellation, snapshot, and fault primitives for deterministic scripted fakes. */

import {
  FakeCancellationError,
  ScriptedFault,
} from "./errors.mjs";

/** Reject an already-aborted operation using the fake cancellation contract.
 * @param {AbortSignal | undefined} signal */
export function throwIfCancelled(signal) {
  if (signal?.aborted) {
    throw new FakeCancellationError(signal.reason);
  }
}

/**
 * Detach recorded inputs and scripted outputs to prevent mutation between assertions.
 * @param {unknown} value
 * @returns {unknown}
 */
export function snapshot(value) {
  return structuredClone(value);
}

/**
 * Require an object step with a kind; each fake validates its own step-specific fields.
 * @param {unknown} step
 * @param {number} index
 * @param {string} fakeName
 */
export function assertStep(step, index, fakeName) {
  if (step === null || typeof step !== "object" || Array.isArray(step)) {
    throw new TypeError(`${fakeName} script step ${index} must be an object`);
  }
  if (typeof step.kind !== "string") {
    throw new TypeError(`${fakeName} script step ${index} requires kind`);
  }
}

/** Validate the minimal scripted error descriptor and preserve it as a ScriptedFault.
 * @param {unknown} fault */
export function scriptedFault(fault) {
  if (
    fault === null ||
    typeof fault !== "object" ||
    typeof fault.code !== "string" ||
    typeof fault.message !== "string"
  ) {
    throw new TypeError("fault step requires string code and message");
  }
  return new ScriptedFault(fault);
}
