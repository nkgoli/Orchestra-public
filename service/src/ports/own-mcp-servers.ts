/** Names the MCP servers the installed agents bring from their own user settings. Commands, addresses, headers and environment values never cross this port. */

/** Agents whose own user-level MCP settings can be read. OpenCode runs Ollama and API models. */
export type OwnMcpServerAgent = "claude-code-cli" | "codex-cli" | "github-copilot-cli" | "opencode";

/** One enabled server, by the name its agent's settings give it. */
export interface OwnMcpServer {
  readonly agent: OwnMcpServerAgent;
  readonly name: string;
}

/** What one read found. Unreadable agents have settings that exist but could not be understood. */
export interface OwnMcpServerInventory {
  readonly servers: readonly OwnMcpServer[];
  readonly unreadable: readonly OwnMcpServerAgent[];
}

/** Reads the agents' own settings on request; it starts no server and contacts nothing. */
export interface OwnMcpServersPort {
  list(): Promise<OwnMcpServerInventory>;
}
