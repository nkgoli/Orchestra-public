/** ADR-346/P10TOOLCALLS-01: which of the agents' own MCP servers a project blocks. Orchestra's own servers are never on it. */

/** Bounds of the blocked list and of the servers a project remembers seeing. */
export const PROJECT_AGENT_TOOL_LIMITS = Object.freeze({ blocked: 64, servers: 256, name: 128 });

/** An MCP server name as Claude and Codex spell it in tool names. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,128}$/u;

/** Orchestra's own server; blocking it would cut a Task off from Orchestra. */
export const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set(["orchestra"]);

/** A project's blocked servers. */
export interface ProjectAgentToolSettings {
  readonly blocked: readonly string[];
}

/** A refused blocked list names its reason. */
export class ProjectAgentToolsError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ProjectAgentToolsError";
  }
}

/** Nothing blocked: the agents use every server their own configuration names. */
export const EMPTY_PROJECT_AGENT_TOOLS: ProjectAgentToolSettings = Object.freeze({ blocked: Object.freeze([]) as readonly string[] });

/** Validate a blocked list and return it without repeats, in the order given. */
export function parseProjectAgentToolSettings(value: unknown): ProjectAgentToolSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "blocked")) {
    throw new ProjectAgentToolsError("AGENT_TOOLS_INVALID");
  }
  const blocked = (value as { readonly blocked?: unknown }).blocked;
  if (!Array.isArray(blocked)) throw new ProjectAgentToolsError("AGENT_TOOLS_INVALID");
  if (blocked.some(name => typeof name !== "string" || !MCP_SERVER_NAME.test(name))) throw new ProjectAgentToolsError("AGENT_TOOLS_NAME_INVALID");
  const names = [...new Set(blocked as readonly string[])];
  if (names.some(name => RESERVED_MCP_SERVER_NAMES.has(name))) throw new ProjectAgentToolsError("AGENT_TOOLS_NAME_RESERVED");
  if (names.length > PROJECT_AGENT_TOOL_LIMITS.blocked) throw new ProjectAgentToolsError("AGENT_TOOLS_TOO_MANY");
  return { blocked: names };
}
