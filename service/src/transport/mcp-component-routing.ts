/** Resolve explicit component bindings against the same catalog used to dispatch the call. */
import { MCP_COMPONENTS } from "@orchestra/schemas/wire";
import { isMcpComponentProvider, mcpError, type McpConfiguration, type McpConnection } from "../domain/index.js";

export function bundledComponentReplaced(configuration: McpConfiguration, id: string): boolean {
  return MCP_COMPONENTS.some(component => component.bundledId === id && configuration.componentProviders?.[component.id] !== undefined);
}

export function requireBuiltinComponent(configuration: McpConfiguration, id: string): void {
  if (bundledComponentReplaced(configuration, id)) throw mcpError("MCP_COMPONENT_PROVIDER_CHANGED", 409);
  // A cached native descriptor cannot start a download or render after opt-out.
  if (id === "bundled:video-creation" && !configuration.bundledServers?.some(server => server.id === id && server.enabled))
    throw mcpError("MCP_COMPONENT_PROVIDER_UNAVAILABLE", 409);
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
