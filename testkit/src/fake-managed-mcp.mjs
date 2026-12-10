/** Deterministic lifecycle recorder for ManagedMcpPort tests; returns the supplied connection without starting processes. */
/** Capture launch and shutdown requests so tests can assert authority and session ownership. */
export class FakeManagedMcp {
  starts = [];
  closes = [];
  /** Use caller-supplied connection metadata as the result of every recorded launch. */
  constructor(connection) {
    this.connection = connection;
  }
  /** Record a cloned context and the window choice a launch would read (ADR-481); return isolated result data under the requested bundled identity. */
  async start(id, context, launch = {}) {
    const showWindow = launch.showWindow === undefined ? undefined : await launch.showWindow();
    this.starts.push({ id, context: structuredClone(context), ...(showWindow === undefined ? {} : { showWindow }) });
    return { ...structuredClone(this.connection), id };
  }
  /** Record the exact session selected for shutdown. */
  async closeSession(id) {
    this.closes.push(id);
  }
  /** Record whole-supervisor shutdown separately from individual sessions. */
  async close() {
    this.closes.push("all");
  }
}
