/** ADR-173: deterministic, explicitly scripted immutable output custody. */
export class FakeProjectOutputCustody {
  #legacy = new Map();
  #revisions = new Map();
  #failures = new Map();
  observations = [];

  /** Snapshot an output revision under its project-scoped key. */
  stage(projectId, output) { this.#revisions.set(`${projectId}:${output.revision}`, structuredClone(output)); }

  /** Configure the earlier-format revision token returned for a project. */
  stageLegacy(projectId, revision) { this.#legacy.set(projectId, revision); }

  /** Arm one operation-specific custody failure. */
  failNext(operation, reason) { this.#failures.set(operation, reason); }

  /** Record the lookup and return the configured token or null. */
  async legacyRevision(projectId) {
    this.#observe("legacyRevision", { projectId });
    return this.#legacy.get(projectId) ?? null;
  }

  /** Require a valid digest prefix resolving to exactly one project output, then return it detached. */
  async revision(projectId, revision, purpose = "files") {
    this.#observe("revision", { projectId, revision, purpose });
    if (typeof revision !== "string" || !/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/u.test(revision)) throw new Error("PROJECT_OUTPUT_REVIEW_REVISION_UNAVAILABLE");
    const matches = [...this.#revisions.entries()].filter(([key]) => key.startsWith(`${projectId}:${revision}`));
    if (matches.length !== 1) throw new Error("PROJECT_OUTPUT_REVIEW_REVISION_UNAVAILABLE");
    return structuredClone(matches[0][1]);
  }
  /** Return revision and file names for one matching stored prefix, or undefined for absent/ambiguous matches. */
  async recordedRevision(projectId, revision) {
    this.#observe("recordedRevision", { projectId, revision });
    const matches = [...this.#revisions.entries()].filter(([key]) => key.startsWith(`${projectId}:${revision}`));
    if (matches.length !== 1) return undefined;
    const output = matches[0][1];
    return { revision: output.revision, files: [...output.files] };
  }
  /** Record custody coordinates before consuming an operation-specific failure. */
  #observe(operation, input) {
    this.observations.push({ operation, ...input });
    const failure = this.#failures.get(operation);
    if (failure !== undefined) { this.#failures.delete(operation); throw new Error(failure); }
  }
}
