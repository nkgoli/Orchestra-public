/** Resolve explicit component bindings against the same catalog used to dispatch the call. */
import { BUNDLED_MCP_CREATION_SERVERS, MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import { isMcpComponentProvider, mcpError, type McpConfiguration, type McpConnection } from "../domain/index.js";

/** Use current Settings for both native discovery and cached calls, even when the project snapshot predates an opt-out. */
export function bundledComponentRefusal(configuration: McpConfiguration, id: string) {
  if (MCP_COMPONENTS.some(component => component.bundledId === id && configuration.componentProviders?.[component.id] !== undefined))
    return "MCP_COMPONENT_PROVIDER_CHANGED";
  // Creation tools can download dependencies. Recheck the current switch before launch and again before dispatch.
  if (BUNDLED_MCP_CREATION_SERVERS.includes(id) && !configuration.bundledServers?.some(server => server.id === id && server.enabled))
    return "MCP_COMPONENT_PROVIDER_UNAVAILABLE";
  return undefined;
}

/** Reject a cached native tool after the human opts out or selects another provider. */
export function requireBuiltinComponent(configuration: McpConfiguration, id: string): void {
  const refusal = bundledComponentRefusal(configuration, id);
  if (refusal) throw mcpError(refusal, 409);
}

/** Only a selected and enabled release-owned server may be addressed through its component. */
export function requireLiveBuiltin(configuration: McpConfiguration, id: string, component: unknown): void {
  const slot = MCP_COMPONENTS.find(candidate => candidate.id === component);
  if (!slot) throw mcpError("MCP_REQUEST_INVALID", 400);
  if (slot.bundledId !== id || configuration.componentProviders?.[slot.id] !== undefined)
    throw mcpError("MCP_COMPONENT_PROVIDER_CHANGED", 409);
  if (!configuration.bundledServers?.some(server => server.id === id && server.enabled))
    throw mcpError("MCP_COMPONENT_PROVIDER_UNAVAILABLE", 409);
}

export function externalComponentConnection(configuration: McpConfiguration, id: string, revision?: number, component?: unknown): McpConnection {
  if (component !== undefined) {
    const slot = MCP_COMPONENTS.find(candidate => candidate.id === component);
    if (!slot) throw mcpError("MCP_REQUEST_INVALID", 400);
    if (configuration.componentProviders?.[slot.id] !== id) throw mcpError("MCP_COMPONENT_PROVIDER_CHANGED", 409);
  }
  const connection = configuration.connections.find(entry => entry.id === id && entry.enabled);
  if (component !== undefined && !isMcpComponentProvider(connection)) throw mcpError("MCP_COMPONENT_PROVIDER_UNAVAILABLE", 409);
  if (!connection) throw mcpError("MCP_CONNECTION_NOT_AVAILABLE", 404);
  if (revision !== undefined && connection.revision !== revision) throw mcpError("MCP_CONNECTION_CHANGED", 409);
  return connection;
}

/** An explicitly designated desktop server must acquire control regardless of its advertised name. */
export function usesDesktopControl(configuration: McpConfiguration, connection: McpConnection): boolean {
  return configuration.componentProviders?.desktop === connection.id || connection.id === "bundled:windows-mcp" ||
    /windows[ _-]*mcp/iu.test(connection.discovery.name);
}

export type DesktopMcpCall = (subjectId: string, session: string, connectionId: string, signal: AbortSignal | undefined,
  invoke: (signal: AbortSignal) => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>;
