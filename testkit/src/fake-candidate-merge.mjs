/** Scripted direct-Git boundary. No model, filesystem, network, or wall clock. */
export class FakeCandidateMergeGit {
  calls = [];
  beforeMerge;
  fail;
  /** Snapshot the configured repository context used by direct-merge tests. */
  constructor(context) { this.snapshot = structuredClone(context); }
  /** Return detached repository context without observing Git. */
  context = async () => structuredClone(this.snapshot);
  /** Await the pre-merge hook and authority guard before applying a scripted synthetic target revision. */
  merge = async (operation, validate) => {
    this.calls.push(structuredClone(operation));
    await this.beforeMerge?.();
    await validate();
    if (this.fail) throw new Error(this.fail);
    this.snapshot = { ...this.snapshot, containsCandidate: true, targetCommit: "c".repeat(40) };
    return { status: "applied", projectId: operation.projectId, candidateId: operation.candidateId,
      targetRef: operation.targetRef, previousCommit: operation.expectedTargetCommit, commitSha: this.snapshot.targetCommit };
  };
}
