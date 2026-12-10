/** ADR-344: scripted check runner and result lookup. No commands, filesystem, network or wall clock. */
export class FakeProjectCheckRunner {
  calls = [];
  /** Per check name: "passed", "failed", "timedOut" or "error"; unnamed checks pass. */
  outcomes = {};
  /** Throw this typed code instead of running, as a folder that cannot be prepared does. */
  refuse;
  /** Awaited before the commands "run", so a test can hold a run open. */
  beforeRun;
  /** Run the scripted outcomes in order and skip the checks after the first that does not pass. */
  run = async (request) => {
    this.calls.push(structuredClone(request));
    await this.beforeRun?.(request);
    if (this.refuse) throw Object.assign(new Error(this.refuse), { orchestraReasonCode: this.refuse });
    let stopped = false;
    return request.commands.map(({ name, command }) => {
      if (stopped) return { name, command, status: "skipped" };
      const status = this.outcomes[name] ?? "passed";
      stopped = status !== "passed";
      return { name, command, status, durationMs: 5,
        ...(status === "passed" ? { exitCode: 0, output: `${name} ok\n` } : status === "failed" ? { exitCode: 1, output: `${name} failed: expected 2, got 3\n` }
          : status === "error" ? { reasonCode: "PROJECT_CHECKS_COMMAND_UNAVAILABLE" } : { output: `${name} kept running\n` }) };
    });
  };
}

/** Submitted results by candidate, as Git custody reports them. */
export class FakeProjectCheckCandidates {
  constructor(entries = {}) { this.entries = structuredClone(entries); }
  /** The result's commit, repository and Task, or undefined for an unknown result. */
  candidate = async (_projectId, candidateId) => structuredClone(this.entries[candidateId]);
}
