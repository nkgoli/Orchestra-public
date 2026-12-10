/** Process-lifecycle port for release-owned MCP servers; all agent-facing protocol traffic remains HTTP through McpConnectionPort. */
import type { McpConnection } from "../domain/index.js";
import type { McpRequestContext, McpTransportConnection } from "./mcp-connection.js";

/** ADR-481: launch choices read only when a process actually starts, never part of the launch's binding. */
export interface ManagedMcpLaunchOptions {
  /** Whether the human shows this server's browser windows; hidden when absent, false or unreadable. */
  readonly showWindow?: () => Promise<boolean>;
}

/** Release-owned launch only. All protocol traffic uses McpConnectionPort over HTTP. */
export interface ManagedMcpPort {
  /** Return a discovered connection for the exact authorized session binding, reusing an in-flight launch. */
  start(id: string, context: McpRequestContext, launch?: ManagedMcpLaunchOptions): Promise<McpTransportConnection>;
  /** Stop the selected session's owned servers, including launches that have not finished. */
  closeSession(runtimeSessionId: string): Promise<void>;
  /** Refuse further starts and stop all servers owned by this supervisor. */
  close(): Promise<void>;
}

/** The last tool inventory a release-owned MCP server reported, kept so agents can list its tools while it starts. */
export interface BundledMcpInventory {
  readonly discovery: McpConnection["discovery"];
  /** The exact single-page `tools/list` result the server last returned. */
  readonly toolsList: Readonly<Record<string, unknown>>;
}

/** ADR-254: content-free tool definitions only; no call arguments or results are ever stored. */
export interface BundledMcpInventoryPort {
  read(id: string): Promise<BundledMcpInventory | undefined>;
  write(id: string, inventory: BundledMcpInventory): Promise<void>;
}
