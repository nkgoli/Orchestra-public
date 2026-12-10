/** Delivery Preview supervisor fixture projects scripted state without opening browser or runtime resources. */

/** Hold per-project Preview projections, and each Task attempt's own (ADR-482), and record explicit commands. */
export class FakeDeliveryPreviewSupervisor {
  calls = [];
  #projections = new Map();

  /** Snapshot initial project projections. */
  constructor(projections = []) {
    for (const projection of projections) {
      this.#projections.set(projection.projectId, structuredClone(projection));
    }
  }

  /** Record the read and return current or absent Preview state of the project, or of a Task attempt when named. */
  observe(projectId, task) {
    this.calls.push(task === undefined ? ["observe", projectId] : ["observe", projectId, structuredClone(task)]);
    return structuredClone(
      this.#projections.get(scopeKey(projectId, task)) ?? absentProjection(projectId),
    );
  }

  /** Record start and project ready state using the current or minimum session generation. */
  async start(projectId) {
    return this.#command("start", projectId, "ready");
  }

  /** Record the descriptor and synthesize ready output/isolation metadata; no sandbox is created. */
  async publishNodeWeb(projectId, descriptor, _sourceRoot, task) {
    this.calls.push(["publishNodeWeb", projectId, structuredClone(descriptor), ...(task === undefined ? [] : [structuredClone(task)])]);
    const current = this.#projections.get(scopeKey(projectId, task)) ?? absentProjection(projectId);
    const projection = {
      ...structuredClone(current),
      state: "ready",
      sessionGeneration: Math.max(1, current.sessionGeneration),
      descriptor: {
        ...structuredClone(descriptor),
        outputRevision: "a".repeat(64),
        effectiveIsolationProfile: "containerStrong",
        isolationMechanism: "testStrongSandbox",
      },
    };
    this.#projections.set(scopeKey(projectId, task), projection);
    return structuredClone(projection);
  }

  /** Record the descriptor and synthesize a ready static output revision. */
  async publishStaticWeb(projectId, descriptor, _sourceRoot, task) {
    this.calls.push(["publishStaticWeb", projectId, structuredClone(descriptor), ...(task === undefined ? [] : [structuredClone(task)])]);
    const current = this.#projections.get(scopeKey(projectId, task)) ?? absentProjection(projectId);
    const projection = {
      ...structuredClone(current),
      state: "ready",
      sessionGeneration: Math.max(1, current.sessionGeneration),
      descriptor: {
        kind: "staticWeb",
        entryPoint: descriptor.entryPoint,
        outputRevision: "a".repeat(64),
      },
    };
    this.#projections.set(scopeKey(projectId, task), projection);
    return structuredClone(projection);
  }

  /** Record restart and project ready state without incrementing an existing generation. */
  async restart(projectId) {
    return this.#command("restart", projectId, "ready");
  }

  /** Record stop and clear the projected URL. */
  async stop(projectId) {
    return this.#command("stop", projectId, "stopped");
  }

  /** ADR-482: record the ended attempt and forget its Task Previews. */
  async stopAttempt(attemptId) {
    this.calls.push(["stopAttempt", attemptId]);
    for (const key of [...this.#projections.keys()]) if (key.startsWith("[") && JSON.parse(key)[2] === attemptId) this.#projections.delete(key);
  }

  /** ADR-482: record the deleted project and forget its Task Previews. */
  async stopProjectTasks(projectId) {
    this.calls.push(["stopProjectTasks", projectId]);
    for (const key of [...this.#projections.keys()]) if (key.startsWith("[") && JSON.parse(key)[0] === projectId) this.#projections.delete(key);
  }

  /** Record supervisor closure without mutating stored projections. */
  async close() {
    this.calls.push(["close"]);
  }

  /** Replace one project projection with a detached test fixture. */
  setProjection(projection) {
    this.#projections.set(projection.projectId, structuredClone(projection));
  }

  /** Record the operation, update state, and preserve at least generation one. */
  #command(operation, projectId, state) {
    this.calls.push([operation, projectId]);
    const current = this.#projections.get(projectId) ?? absentProjection(projectId);
    const projection = {
      ...structuredClone(current),
      state,
      sessionGeneration: Math.max(1, current.sessionGeneration),
      ...(state === "stopped" ? { url: undefined } : {}),
    };
    this.#projections.set(projectId, projection);
    return structuredClone(projection);
  }
}

/** A project Preview is stored under its project id; a Task's own under its project, Task and attempt (ADR-482). */
function scopeKey(projectId, task) {
  return task === undefined ? projectId : JSON.stringify([projectId, task.workItemId, task.attemptId]);
}

/** Build an empty Preview projection with no session generation. */
function absentProjection(projectId) {
  return {
    projectId,
    state: "absent",
    sessionGeneration: 0,
    files: [],
    logs: [],
  };
}
