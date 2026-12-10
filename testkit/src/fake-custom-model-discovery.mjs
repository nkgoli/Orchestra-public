/** Deterministic scripts for ADR-236 connection discovery; never contacts a server. */
export class FakeCustomModelDiscovery {
  calls = [];
  /** Copy the queue while preserving scripted Error instances. */
  constructor(steps = []) { this.steps = [...steps]; }
  /**
   * Record detached input and consume a model array, a `{ models, omittedModels }` result (ADR-411) or an Error,
   * rejecting exhausted/invalid scripts.
   */
  async discover(input) {
    this.calls.push(structuredClone(input));
    const next = this.steps.shift();
    if (next instanceof Error) throw next;
    if (Array.isArray(next)) return { models: structuredClone(next) };
    if (next === null || typeof next !== "object" || !Array.isArray(next.models)) throw new Error("FAKE_CUSTOM_MODEL_SCRIPT_EXHAUSTED");
    return structuredClone(next);
  }
}
