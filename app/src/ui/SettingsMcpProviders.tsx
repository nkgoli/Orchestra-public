/** Provider selection and built-in launch preferences share one list, grouped by agent capability. */
import type { ReactNode } from "react";
import { MCP_COMPONENTS, isMcpComponentProvider, type McpComponentId, type BundledMcpSetting } from "@orchestra/schemas/wire/mcp";
import type { McpConfiguration, McpConnection } from "../core/mcp-connection.js";
import type { McpChangeAction } from "../client/mcp-connections.js";

interface McpProviderSettingsProps {
  configuration: McpConfiguration;
  busy: boolean;
  feedback?: ReactNode;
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
export function SettingsMcpProviders({ configuration, busy, feedback, onBundledChange, onSelectProvider }: McpProviderSettingsProps) {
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
    <h3>{canSelect ? "Component providers" : "Bundled servers"}</h3>
    {canSelect && <p className="settings-mcp__intro">{candidates.length === 0
      ? "For all projects. Add or enable a server with tools to replace a built-in provider."
      : "Choose a provider for each capability across all projects."}</p>}
    {feedback}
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
            <p>{server.enabled ? "Starts when needed" : "Disabled"}</p>
            <button type="button" className="settings-switch-button" role="switch" aria-checked={server.enabled} aria-label={server.name} disabled={busy}
              onClick={() => onBundledChange(server.id, server.enabled ? "disable" : "enable")} />
            {server.showWindow !== undefined && <div className="settings-mcp__window">
              <span id={`${server.id}-window`}>Show browser windows</span>
              <small>{server.showWindow ? "Agents' browsers open on your desktop." : "Agents' browsers run hidden. Turn on to watch them."}</small>
              <button type="button" className="settings-switch-button" role="switch" aria-checked={server.showWindow}
                aria-labelledby={`${server.id}-window`} disabled={busy} onClick={() => onBundledChange(server.id, server.showWindow ? "hideWindow" : "showWindow")} />
            </div>}
          </>}
          {!useBuiltIn && !unavailable && <p>Saved server</p>}
          {unavailable && <small className="settings-mcp__hint">Choose another provider or restore the built-in to use this capability.</small>}
          {server?.id === "bundled:video-creation" && useBuiltIn && <small className="settings-mcp__hint">
            Optional. Render narrated videos in Task Output on this PC. The first render downloads the tools it needs.
            Mix approved artwork, 3D models and sound. Math animation and speech install only when used.
          </small>}
          {server?.id === "bundled:3d-creation" && useBuiltIn && <small className="settings-mcp__hint">
            Create 3D scenes locally in Task Output. Blender, Godot, Three.js and FFmpeg download only when needed.
            Ask for Blender physics or local AI image-to-3D. The first AI reconstruction downloads about 453 MB extra. The model runs on this PC.
            Paid assets from Tripo via fal are optional. Each paid request needs your approval and fal API key. Orchestra never switches to a paid service automatically.
          </small>}
          {server?.id === "bundled:art-creation" && useBuiltIn && <small className="settings-mcp__hint">
            Create illustrations, icons and sprites on this PC. Save a PNG, editable SVG and project file together. Local AI backgrounds need separate ComfyUI setup.
          </small>}
          {server?.id === "bundled:audio-creation" && useBuiltIn && <small className="settings-mcp__hint">
            Make sound effects and musical loops locally. Narration and OGG export download free tools on first use.
          </small>}
          {server?.id === "bundled:studio-creation" && useBuiltIn && <small className="settings-mcp__hint">
            Make lessons, documents, slides, dashboards, report workflows and printable models locally. No account or downloads required.
          </small>}
          {component?.id === "memory" && <small className="settings-mcp__hint">New notes and queries go to this provider. Existing notes stay with their original provider. Task and chat history stay in Orchestra.</small>}
        </li>;
      })}
    </ul>
  </div>;
}
