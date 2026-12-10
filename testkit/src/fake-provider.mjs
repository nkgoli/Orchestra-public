/** Deterministic provider streams support duplicate delivery, controlled waits, and uncertain disconnects. */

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
 * @typedef {{ kind: "emit", event: unknown }} ProviderEmitStep
 * @typedef {{ kind: "duplicate" }} ProviderDuplicateStep
 * @typedef {{ kind: "wait", durationMs: number }} ProviderWaitStep
 * @typedef {{
 *   kind: "fail";
 *   code: string;
 *   message: string;
 *   retryable?: boolean;
 *   outcomeKnown?: boolean;
 * }} ProviderFailureStep
 * @typedef {{ kind: "disconnect", message?: string }} ProviderDisconnectStep
 * @typedef {
 *   ProviderEmitStep |
 *   ProviderDuplicateStep |
 *   ProviderWaitStep |
 *   ProviderFailureStep |
 *   ProviderDisconnectStep
 * } ProviderStep
 */

/**
 * Scripted provider stream with no network, random values, or wall-clock access.
 */
export class FakeProvider {
  #clock;
  #requests = [];
  #scripts = [];

  /**
   * Require an injected sleep clock and enqueue initial scripts without consuming them.
   * @param {{
   *   clock: { sleep(durationMs: number, options?: { signal?: AbortSignal }): Promise<void> };
   *   scripts?: ProviderStep[][];
   * }} options
   */
  constructor({ clock, scripts = [] }) {
    if (typeof clock?.sleep !== "function") {
      throw new TypeError("FakeProvider requires an injected clock");
    }
    this.#clock = clock;
    for (const script of scripts) {
      this.enqueue(script);
    }
  }

  /** Return detached requests recorded by started scripted streams. @returns {unknown[]} */
  get requests() {
    return snapshot(this.#requests);
  }

  /** Count queued, unconsumed provider scripts. @returns {number} */
  get queuedScripts() {
    return this.#scripts.length;
  }

  /** Validate step headers and queue a detached script; variant fields are checked during playback. @param {ProviderStep[]} script */
  enqueue(script) {
    if (!Array.isArray(script)) {
      throw new TypeError("provider script must be an array");
    }
    script.forEach((step, index) => assertStep(step, index, "FakeProvider"));
    this.#scripts.push(snapshot(script));
  }

  /**
   * Consume one script on iteration, checking cancellation around waits and preserving scripted duplicate events.
   * @param {unknown} request
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {AsyncGenerator<unknown, void, void>}
   */
  async *stream(request, { signal } = {}) {
    throwIfCancelled(signal);
    const script = this.#scripts.shift();
    if (!script) {
      throw new ScriptExhaustedError("FakeProvider");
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
          yield snapshot(lastEvent);
          break;
        case "duplicate":
          if (!emitted) {
            throw new TypeError("provider duplicate step requires a prior emitted event");
          }
          yield snapshot(lastEvent);
          break;
        case "wait":
          await this.#clock.sleep(step.durationMs, { signal });
          throwIfCancelled(signal);
          break;
        case "fail":
          throw scriptedFault(step);
        case "disconnect":
          throw new ScriptedFault({
            code: "PROVIDER_DISCONNECTED",
            message: step.message ?? "scripted provider disconnect",
            retryable: true,
            outcomeKnown: false,
          });
        default:
          throw new TypeError(`unsupported FakeProvider step kind: ${step.kind}`);
      }
    }
  }
}
