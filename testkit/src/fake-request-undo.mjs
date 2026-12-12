/** ADR-343: scripted request context and Git undo boundary. No model, filesystem, network, or wall clock. */
export class FakeRequestUndoGit {
  calls = [];
  beforeRevert;
  fail;
  conflict;
  /** Snapshot the request's Tasks, results and project branch used by undo tests. */
  constructor(context) { this.snapshot = structuredClone(context); }
  /** Return the detached request context without observing Git. */
  context = async () => structuredClone(this.snapshot);
  /** ADR-497: the Task contexts asked for, as [workItemId, keepCandidateId]. */
  taskCalls = [];
  /** ADR-497: a Task's context; the scripted `taskSnapshot` when set, else the request's snapshot. */
  taskContext = async (_projectId, workItemId, keepCandidateId) => {
    this.taskCalls.push([workItemId, keepCandidateId]);
    return structuredClone(this.taskSnapshot ?? this.snapshot);
  };
  /** Await the pre-revert hook and the authority guard, then apply a scripted undo commit or refusal. */
  revert = async (operation, validate) => {
    this.calls.push(structuredClone(operation));
    await this.beforeRevert?.();
    await validate();
    if (this.fail) throw Object.assign(new Error(this.fail), { orchestraReasonCode: this.fail });
    if (this.conflict) {
      return { status: "conflict", projectId: operation.projectId, targetRef: operation.targetRef,
        expectedTargetCommit: operation.expectedTargetCommit, actualTargetCommit: this.conflict };
    }
    const commitSha = "e".repeat(40);
    this.snapshot = { ...this.snapshot, targetCommit: commitSha };
    return { status: "applied", projectId: operation.projectId, targetRef: operation.targetRef,
      previousCommit: operation.expectedTargetCommit, commitSha, revertedCommits: operation.candidates.map(({ commitSha: sha }) => sha) };
  };
}
