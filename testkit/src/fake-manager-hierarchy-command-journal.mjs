/** Deterministic fake for the durable manager hierarchy-command journal. */
export class FakeManagerHierarchyCommandJournal {
  #states = new Map();

  /** Replay matching command identity/content or create a fixed-time accepted journal entry. */
  async accept(input, authority) {
    const existing = this.#states.get(input.commandId);
    if (existing !== undefined) {
      if (
        existing.projectId !== authority.projectId ||
        existing.sourceMessageId !== input.sourceMessageId ||
        existing.commandFingerprint !== input.commandFingerprint ||
        JSON.stringify(existing.command) !== JSON.stringify(input.command)
      ) {
        throw new Error("MANAGER_HIERARCHY_COMMAND_IDEMPOTENCY_CONFLICT");
      }
      return structuredClone(existing);
    }
    const state = {
      commandId: input.commandId,
      projectId: authority.projectId,
      sourceMessageId: input.sourceMessageId,
      commandFingerprint: input.commandFingerprint,
      command: structuredClone(input.command),
      status: "accepted",
      completedStepIds: [],
      version: 1,
      acceptedAt: "1970-01-01T00:00:00.000Z",
    };
    this.#states.set(input.commandId, state);
    return structuredClone(state);
  }

  /** Record a new completed step once and advance the command version. */
  async recordStep(commandId, stepId) {
    const state = this.#required(commandId);
    if (state.completedStepIds.includes(stepId)) return structuredClone(state);
    const next = {
      ...state,
      status: "applying",
      completedStepIds: [...state.completedStepIds, stepId],
      version: state.version + 1,
    };
    this.#states.set(commandId, next);
    return structuredClone(next);
  }

  /** Mark a command completed once with a fixed timestamp and incremented version. */
  async complete(commandId) {
    const state = this.#required(commandId);
    if (state.status === "completed") return structuredClone(state);
    const next = {
      ...state,
      status: "completed",
      version: state.version + 1,
      completedAt: "1970-01-01T00:00:00.000Z",
    };
    this.#states.set(commandId, next);
    return structuredClone(next);
  }

  /** Return detached unfinished commands for the requested project. */
  async pending({ projectId }) {
    return structuredClone(
      [...this.#states.values()].filter(
        (state) => state.projectId === projectId && state.status !== "completed",
      ),
    );
  }

  /** Look up by command ID; this fake does not use its tenant argument. */
  async load(_tenantId, commandId) {
    const state = this.#states.get(commandId);
    return state === undefined ? undefined : structuredClone(state);
  }

  /** Resolve internal command state or reject an unknown command. */
  #required(commandId) {
    const state = this.#states.get(commandId);
    if (state === undefined) throw new Error("MANAGER_HIERARCHY_COMMAND_NOT_FOUND");
    return state;
  }
}
