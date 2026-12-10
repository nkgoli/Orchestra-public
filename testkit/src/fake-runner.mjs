/** Scripted runner results exercise progress, cancellation, crash, and lease/fence failure handling without launching processes. */

import {
  ScriptExhaustedError,
  ScriptedFault,
} from "./errors.mjs";
import {
  assertStep,
  scriptedFault,
  snapshot,
  throwIfCancelled,
} from "./script.mjs";

/**
 * @typedef {{ kind: "emit", event: unknown }} RunnerEmitStep
 * @typedef {{ kind: "duplicate" }} RunnerDuplicateStep
 * @typedef {{ kind: "wait", durationMs: number }} RunnerWaitStep
 * @typedef {{ kind: "result", result: unknown }} RunnerResultStep
 * @typedef {{
 *   kind: "fail";
 *   code: string;
 *   message: string;
 *   retryable?: boolean;
 *   outcomeKnown?: boolean;
 * }} RunnerFailureStep
 * @typedef {{ kind: "crash", message?: string }} RunnerCrashStep
 * @typedef {{ kind: "lease_lost", message?: string }} RunnerLeaseLostStep
 * @typedef {{ kind: "stale_fence", message?: string }} RunnerStaleFenceStep
 * @typedef {
 *   RunnerEmitStep |
 *   RunnerDuplicateStep |
 *   RunnerWaitStep |
 *   RunnerResultStep |
 *   RunnerFailureStep |
 *   RunnerCrashStep |
 *   RunnerLeaseLostStep |
 *   RunnerStaleFenceStep
 * } RunnerStep
 */

/**
 * Scripted runner with deterministic progress, terminal results, and failures.
 */
export class FakeRunner {
  #clock;
  #requests = [];
  #scripts = [];

  /**
   * Require an injected sleep clock and enqueue initial scripts for later runs.
   * @param {{
   *   clock: { sleep(durationMs: number, options?: { signal?: AbortSignal }): Promise<void> };
   *   scripts?: RunnerStep[][];
   * }} options
   */
  constructor({ clock, scripts = [] }) {
    if (typeof clock?.sleep !== "function") {
      throw new TypeError("FakeRunner requires an injected clock");
    }
    this.#clock = clock;
    for (const script of scripts) {
      this.enqueue(script);
    }
  }

  /** Return detached requests from runs that obtained a script. @returns {unknown[]} */
  get requests() {
    return snapshot(this.#requests);
  }

  /** Count runner scripts still waiting to be consumed. @returns {number} */
  get queuedScripts() {
    return this.#scripts.length;
  }

  /** Validate step headers and queue a detached runner script. @param {RunnerStep[]} script */
  enqueue(script) {
    if (!Array.isArray(script)) {
      throw new TypeError("runner script must be an array");
    }
    script.forEach((step, index) => assertStep(step, index, "FakeRunner"));
    this.#scripts.push(snapshot(script));
  }

  /**
   * Play one script with cancellation checks; require an explicit terminal result or fault after progress events.
   * @param {unknown} request
   * @param {{
   *   signal?: AbortSignal;
   *   onEvent?: (event: unknown) => void;
   * }} [options]
   * @returns {Promise<unknown>}
   */
  async run(request, { signal, onEvent = () => {} } = {}) {
    throwIfCancelled(signal);
    const script = this.#scripts.shift();
    if (!script) {
      throw new ScriptExhaustedError("FakeRunner");
    }
    this.#requests.push(snapshot(request));

    let lastEvent;
    let emitted = false;
    for (const step of script) {
      throwIfCancelled(signal);
      switch (step.kind) {
        case "emit":
          lastEvent = snapshot(step.event);
          emitted = true;
          onEvent(snapshot(lastEvent));
          break;
        case "duplicate":
          if (!emitted) {
            throw new TypeError("runner duplicate step requires a prior emitted event");
          }
          onEvent(snapshot(lastEvent));
          break;
        case "wait":
          await this.#clock.sleep(step.durationMs, { signal });
          throwIfCancelled(signal);
          break;
        case "result":
          return snapshot(step.result);
        case "fail":
          throw scriptedFault(step);
        case "crash":
          throw runnerFault(
            "RUNNER_CRASHED",
            step.message ?? "scripted runner crash",
            false,
            false,
          );
        case "lease_lost":
          throw runnerFault(
            "LEASE_LOST",
            step.message ?? "scripted runner lease loss",
            true,
            true,
          );
        case "stale_fence":
          throw runnerFault(
            "STALE_FENCE",
            step.message ?? "scripted stale fence rejection",
            false,
            true,
          );
        default:
          throw new TypeError(`unsupported FakeRunner step kind: ${step.kind}`);
      }
    }
    throw new ScriptExhaustedError("FakeRunner terminal result");
  }
}

/** Construct a runner failure with explicit retryability and certainty about its outcome. */
function runnerFault(code, message, retryable, outcomeKnown) {
  return new ScriptedFault({ code, message, retryable, outcomeKnown });
}
