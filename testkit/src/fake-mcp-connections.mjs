
/** Scripted MCP observations and failures; no network or clock. */
export class FakeMcpConnections {
  calls = [];
  failure;
  discovery = { name: "Fake MCP", version: "1", tools: 1, resources: 0, resourceTemplates: 0, prompts: 0, capabilities: { tools: true, resources: false, prompts: false }, observedAt: "2026-09-18T00:00:00.000Z" };
  result = { content: [{ type: "text", text: "ok" }] };
  /** Record only the connection ID and return configured discovery metadata or the scripted failure. */
  async discover(connection) {
    this.calls.push({ operation: "discover", connectionId: connection.id });
    if (this.failure) throw this.failure;
    return structuredClone(this.discovery);
  }
  /** Record connection ID and method, omit request context/content, and return the configured result. */
  async request(connection, _context, method) {
    this.calls.push({ operation: "request", connectionId: connection.id, method });
    if (this.failure) throw this.failure;
    return structuredClone(this.result);
  }
  /** Record session cleanup without inspecting session coordinates. */
  async closeSession() { this.calls.push({ operation: "closeSession" }); }
  /** Record transport shutdown without opening or closing a real connection. */
  async close() { this.calls.push({ operation: "close" }); }
}
