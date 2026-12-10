/** Deterministic private recovery custody with injectable write-boundary failure. */
export class FakeTaskRuntimeRecoveryStore {
  records = new Map();
  history = [];
  failNextWrite = false;

  /** Return a detached current recovery record by work-item ID. */
  async read(workItemId) { return structuredClone(this.records.get(workItemId)); }

  /** Inject storage failure or enforce attempt/fence/turn progression before recording the new recovery snapshot. */
  async write(record) {
    if (this.failNextWrite) { this.failNextWrite = false; throw new Error("TASK_RECOVERY_STORE_UNAVAILABLE"); }
    const current = this.records.get(record.workItemId);
    const priorTurn = this.history.some(value => value.workItemId === record.workItemId && value.assignment.attemptId === record.assignment.attemptId &&
      value.prepared.clientTurnId === record.prepared.clientTurnId);
    if (current && (current.assignment.fence > record.assignment.fence || current.assignment.fence === record.assignment.fence && (
      current.assignment.attemptId !== record.assignment.attemptId || priorTurn && current.prepared.clientTurnId !== record.prepared.clientTurnId ||
      current.prepared.clientTurnId === record.prepared.clientTurnId && ["waiting", "terminal"].includes(current.phase) && ["executing", "failed"].includes(record.phase)))) {
      throw new Error("TASK_RECOVERY_PREDECESSOR_FENCED");
    }
    this.history.push(structuredClone(record));
    this.records.set(record.workItemId, structuredClone(record));
  }
}
