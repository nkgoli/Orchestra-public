/** Task-context and retained-workspace doubles for coding-runtime contract tests. */

import { snapshot } from "./script.mjs";

/** Return one configured context while recording every requested Task context. */
export class FakeCodingAgentTaskContexts {
  #requests = [];
  #result;

  /** Snapshot a supplied context or use the bounded default implementation fixture. */
  constructor(result = {
    objective: "Implement the accepted Work Item.",
    requirements: ["The requested behavior is present."],
    acceptanceCriteria: ["The required check passes."],
    decisionsAndSources: ["ADR-052"],
  }) {
    this.#result = snapshot(result);
  }

  /** Expose detached context-resolution calls. */
  get requests() {
    return snapshot(this.#requests);
  }

  /** Record the requested coordinates and return a detached copy of the configured context. */
  async resolve(taskContext) {
    this.#requests.push(snapshot(taskContext));
    return snapshot(this.#result);
  }
}
