/** FR-GIT-006: deterministic remote CAS/uncertainty fake; no usable credentials. */
export class FakeProjectGitHubPublicationGateway {

  /** Initialize an absent remote ref, normal outcome, and no pending operation barrier. */
  constructor() { this.calls = []; this.remote = null; this.outcome = "normal"; this.pending = undefined; }

  /** Wait for any test barrier, enforce expected remote commit, and model uncertainty before or after updating the fake ref. */
  async execute(input) {
    this.calls.push(structuredClone(input));
    if (this.pending !== undefined) await this.pending;
    const base = { operationId: input.operationId, commitSha: input.commitSha, branch: input.branch, actualRemoteCommit: this.remote };
    if (this.remote === input.commitSha) return { ...base, status: "alreadyApplied" };
    if (this.remote !== input.expectedRemoteCommit) return { ...base, status: "conflict", reasonCode: "GITHUB_REMOTE_REF_CONFLICT" };
    if (input.action === "observe") return { ...base, status: "notApplied" };
    if (this.outcome === "unknownBeforeApply") throw new Error("INJECTED_TRANSPORT_UNCERTAINTY");
    this.remote = input.commitSha;
    if (this.outcome === "unknownAfterApply") throw new Error("INJECTED_LOST_ACKNOWLEDGEMENT");
    return { ...base, status: "applied", actualRemoteCommit: this.remote };
  }
}
