/** Deterministic native ownership boundary; no fake PID is treated as a stopped tree. */
export class FakeAgentProcessOwnership {
  observations = new Map();
  calls = [];
  unstartedCalls = [];
  operatorCalls = [];

  /** Set the scripted ownership observation for an attempt. */
  set(attemptId, state) { this.observations.set(attemptId, state); }

  /** Only explicitly scripted prehost absence admits recovery without stopped process custody. */
  async reconcileUnstarted(attemptId) {
    this.unstartedCalls.push(attemptId);
    if (this.observations.get(attemptId) === "notStarted") return;
    await this.quiesce(attemptId);
  }

  /** Only the exact scripted operator custody absence avoids native stopped-tree proof; it does not relabel the attempt as unstarted. */
  async reconcileOperatorCustody(attemptId) {
    this.operatorCalls.push(attemptId);
    if (this.observations.get(attemptId) === "absent") return;
    await this.quiesce(attemptId);
  }

  /** Accept stopped ownership or transition scripted orphaned ownership to stopped; reject running or unknown ownership. */
  async quiesce(attemptId) {
    this.calls.push(attemptId);
    const state = this.observations.get(attemptId);
    if (state === "stopped") return;
    if (state === "orphaned") { this.observations.set(attemptId, "stopped"); return; }
    throw new Error(state === "running" ? "ACP_PROCESS_OWNER_STILL_RUNNING" : "ACP_PROCESS_OWNERSHIP_UNAVAILABLE");
  }
}
