/** ADR-346: a project's blocked MCP servers as an agent runtime reads them at start. No event store, network or wall clock. */
export class FakeAgentToolPolicy {
  /** Every project asked about, in order. */
  reads = [];
  /** Throw this instead of answering, as an unreadable record does. */
  refuse;
  constructor(entries = {}) { this.entries = structuredClone(entries); }
  /** Replace one project's blocked list. */
  set(projectId, names) { this.entries[projectId] = [...names]; }
  /** The project's blocked servers; nothing for a project without a list. */
  blocked = async (projectId) => {
    this.reads.push(projectId);
    if (this.refuse) throw Object.assign(new Error(this.refuse), { orchestraReasonCode: this.refuse });
    return [...(this.entries[projectId] ?? [])];
  };
}
