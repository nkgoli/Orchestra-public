/** Provider selection and built-in launch preferences share one list, grouped by agent capability. */
import { MCP_COMPONENTS, isMcpComponentProvider, type McpComponentId, type BundledMcpSetting } from "@orchestra/schemas/wire/mcp";
import type { McpConfiguration, McpConnection } from "../core/mcp-connection.js";
import type { McpChangeAction } from "../client/mcp-connections.js";

interface McpProviderSettingsProps {
  configuration: McpConfiguration;
  busy: boolean;
  onBundledChange(serverId: string, action: McpChangeAction): void;
  onSelectProvider?(componentId: McpComponentId, connectionId: string | null): void;
}

interface ProviderRow {
  id: string;
  name: string;
  component?: (typeof MCP_COMPONENTS)[number];
  bundled?: BundledMcpSetting;
}

/** Preserve the original bundled controls when connected to a service predating component providers. */
export function SettingsMcpProviders({ configuration, busy, onBundledChange, onSelectProvider }: McpProviderSettingsProps) {
  const canSelect = configuration.componentProviders !== undefined && onSelectProvider !== undefined;
  const bundled = configuration.bundledServers ?? [];
  const rows: ProviderRow[] = canSelect
    ? MCP_COMPONENTS.map(component => ({
        id: component.id, name: component.name, component,
        bundled: bundled.find(server => server.id === component.bundledId),
      }))
    : bundled.map(server => ({ id: server.id, name: server.name, bundled: server }));
  if (rows.length === 0) return null;
  const candidates = configuration.connections.filter(isMcpComponentProvider);
  const connectionLabel = (connection: McpConnection) => configuration.connections.some(other =>
    other.id !== connection.id && other.discovery.name === connection.discovery.name)
    ? `${connection.discovery.name} — ${connection.url}` : connection.discovery.name;
  return <div className="settings-mcp__group">
    <h4 className="settings-section-title">{canSelect ? "Component providers" : "Bundled servers"}</h4>
    {canSelect && <p className="settings-mcp__intro">{candidates.length === 0
      ? "These choices apply across your projects. Add or enable a server with tools to choose an alternative."
      : "These choices apply across your projects. Agents use the tools each selected server advertises."}</p>}
    <ul className="factory-settings__provider-profiles settings-mcp__list" aria-label={canSelect ? "Component providers" : "Bundled MCP servers"}>
      {rows.map(({ id, name, component, bundled: server }) => {
        const selectedId = component && configuration.componentProviders?.[component.id];
        const selected = configuration.connections.find(connection => connection.id === selectedId);
        const unavailable = selectedId !== undefined && !candidates.some(connection => connection.id === selectedId);
        const useBuiltIn = selectedId === undefined;
        return <li key={id} data-enabled={useBuiltIn ? server?.enabled ?? true : !unavailable}>
          <h4>{name}</h4>
          {component && <div className="settings-mcp__provider-choice">
            <select aria-label={`Provider for ${name}`} value={selectedId ?? ""} disabled={busy || (useBuiltIn && candidates.length === 0)}
              onChange={event => onSelectProvider?.(component.id, event.target.value || null)}>
              <option value="">{component.defaultName} (built-in)</option>
              {unavailable && <option value={selectedId} disabled>{selected ? connectionLabel(selected) : "Removed server"} (unavailable)</option>}
              {candidates.map(connection => <option value={connection.id} key={connection.id}>{connectionLabel(connection)}</option>)}
            </select>
          </div>}
          {server && useBuiltIn && <>
            <p>{!component && "Bundled · "}{server.enabled ? (component ? "Starts when needed" : "Enabled — starts when needed") : "Disabled"}</p>
            <button type="button" className="settings-switch-button" role="switch" aria-checked={server.enabled} aria-label={server.name} disabled={busy}
              onClick={() => onBundledChange(server.id, server.enabled ? "disable" : "enable")} />
            {server.showWindow !== undefined && <div className="settings-mcp__window">
              <span id={`${server.id}-window`}>Show browser windows</span>
              <small>{server.showWindow ? "Agents' browsers open on your desktop." : "Agents' browsers run hidden. Turn on to watch them."}</small>
              <button type="button" className="settings-switch-button" role="switch" aria-checked={server.showWindow}
                aria-labelledby={`${server.id}-window`} disabled={busy} onClick={() => onBundledChange(server.id, server.showWindow ? "hideWindow" : "showWindow")} />
            </div>}
          </>}
          {unavailable && <small className="settings-mcp__hint">Choose another provider or restore the built-in to use this capability.</small>}
          {component?.id === "memory" && <small className="settings-mcp__hint">Agents send memory queries and notes to the selected provider. Existing notes stay with their provider. Task and chat history stay in Orchestra.</small>}
        </li>;
      })}
    </ul>
  </div>;
}
