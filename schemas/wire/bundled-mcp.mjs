/** Capabilities assigned by the human. A missing override uses the default implementation. */
export const MCP_COMPONENTS = Object.freeze([
  Object.freeze({ id: "memory", name: "Project memory", defaultName: "Orchestra memory" }),
  Object.freeze({ id: "desktop", name: "Desktop control", defaultName: "Windows-MCP", bundledId: "bundled:windows-mcp" }),
  Object.freeze({ id: "code-navigation", name: "Code navigation", defaultName: "Serena", bundledId: "bundled:serena" }),
  Object.freeze({ id: "code-scanning", name: "Code scanning", defaultName: "Semgrep", bundledId: "bundled:semgrep" }),
  Object.freeze({ id: "browser-automation", name: "Browser automation", defaultName: "Playwright", bundledId: "bundled:playwright" }),
  Object.freeze({ id: "browser-debugging", name: "Browser debugging", defaultName: "Chrome DevTools", bundledId: "bundled:chrome-devtools" }),
  Object.freeze({ id: "video-creation", name: "Video creation", defaultName: "Video Creation MCP", bundledId: "bundled:video-creation" }),
  Object.freeze({ id: "3d-creation", name: "3D creation", defaultName: "3D Creation MCP", bundledId: "bundled:3d-creation" }),
  Object.freeze({ id: "art-creation", name: "2D art", defaultName: "2D Art Creation MCP", bundledId: "bundled:art-creation" }),
  Object.freeze({ id: "audio-creation", name: "Audio creation", defaultName: "Audio Creation MCP", bundledId: "bundled:audio-creation" }),
  Object.freeze({ id: "studio-creation", name: "Creative studio", defaultName: "Studio Creation MCP", bundledId: "bundled:studio-creation" }),
]);

/** Stable release-owned identities; saved settings contain switches, never commands. */
export const BUNDLED_MCP_SERVERS = Object.freeze(MCP_COMPONENTS
  .filter(component => component.bundledId !== undefined)
  .map(component => Object.freeze({ id: component.bundledId, name: component.defaultName })));

/** Older registries have no overrides. Missing and disabled connections retain their binding until the human changes it. */
export function parseMcpComponentProviders(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("MCP_CONFIGURATION_INVALID");
  const providers = {};
  for (const [id, connectionId] of Object.entries(value)) {
    if (!MCP_COMPONENTS.some(component => component.id === id) ||
        typeof connectionId !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(connectionId)) {
      throw new Error("MCP_CONFIGURATION_INVALID");
    }
    providers[id] = connectionId;
  }
  return providers;
}

/** The connection offers its own advertised tool names and schemas for the role selected by the human. */
export function isMcpComponentProvider(connection) {
  return connection?.enabled === true && connection.discovery.capabilities.tools && connection.discovery.tools > 0;
}
/**
 * ADR-481: bundled servers whose browser windows the human may show. Their browsers run hidden unless the human turns
 * `showWindow` on; Chrome DevTools always runs headless.
 */
export const BUNDLED_MCP_WINDOW_SERVERS = Object.freeze(["bundled:playwright"]);
/** Opt-in renderers receive a writable local Task Output grant or no workspace argument. */
export const BUNDLED_MCP_CREATION_SERVERS = Object.freeze(["bundled:video-creation", "bundled:3d-creation", "bundled:art-creation", "bundled:audio-creation", "bundled:studio-creation"]);
/**
 * Create release defaults or validate at most one boolean switch per known server, restoring release-owned names and order.
 * Older registries use each release default. All creation components are opt-in, including after an upgrade.
 * ADR-481: a server with browser windows also carries `showWindow`, false (hidden) unless saved otherwise.
 */
export function bundledMcpSettings(value) {
  if (value === undefined) value = [];
  if (
    !Array.isArray(value) ||
    value.length > BUNDLED_MCP_SERVERS.length ||
    value.some(
      (entry) =>
        typeof entry?.enabled !== "boolean" ||
        !BUNDLED_MCP_SERVERS.some((server) => server.id === entry.id) ||
        (entry.showWindow !== undefined &&
          (typeof entry.showWindow !== "boolean" || !BUNDLED_MCP_WINDOW_SERVERS.includes(entry.id))) ||
        value.filter((other) => other?.id === entry.id).length !== 1,
    )
  ) {
    throw new Error("MCP_CONFIGURATION_INVALID");
  }
  return BUNDLED_MCP_SERVERS.map((server) => {
    const saved = value.find((entry) => entry.id === server.id);
    return withWindow({ ...server, enabled: saved?.enabled ?? !BUNDLED_MCP_CREATION_SERVERS.includes(server.id) }, saved?.showWindow);
  });
}
/** Add the window switch only to servers that open browser windows. */
function withWindow(setting, showWindow) {
  return BUNDLED_MCP_WINDOW_SERVERS.includes(setting.id) ? { ...setting, showWindow: showWindow ?? false } : setting;
}
