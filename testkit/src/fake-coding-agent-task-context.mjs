/** Scripted context port: no source-selection or authorization business logic. */
export class FakeCodingAgentTaskContext {
  observations = [];

  /** Copy the context-result queue while preserving scripted Error instances. */
  constructor(steps = []) { this.steps = [...steps]; }

  /** Record all context inputs and replace requirements from the next scripted result. */
  async resolve(taskContext, planVersion, context) {
    this.observations.push(structuredClone({ taskContext, planVersion, context }));
    const next = this.steps.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error("FAKE_TASK_CONTEXT_SCRIPT_EXHAUSTED");
    return { ...structuredClone(context), requirements: structuredClone(next) };
  }
}
