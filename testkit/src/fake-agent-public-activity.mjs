/** In-memory observer for assertions about published agent activity. */

/** Collect detached observations in call order without projecting or filtering them. */
export class FakeAgentPublicActivityObserver {
  observations = [];

  /** Snapshot the observation so later caller mutation cannot change recorded evidence. */
  async observe(observation) {
    this.observations.push(structuredClone(observation));
  }
}
