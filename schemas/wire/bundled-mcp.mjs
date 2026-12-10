/** Stable release-owned identities; saved settings contain switches, never commands. */
export const BUNDLED_MCP_SERVERS = Object.freeze([
  Object.freeze({ id: "bundled:windows-mcp", name: "Windows-MCP" }),
  Object.freeze({ id: "bundled:serena", name: "Serena" }),
  Object.freeze({ id: "bundled:semgrep", name: "Semgrep" }),
  Object.freeze({ id: "bundled:playwright", name: "Playwright" }),
  // ADR-475: accessibility and performance audits in the same packaged browser.
  Object.freeze({ id: "bundled:chrome-devtools", name: "Chrome DevTools" }),
]);
/**
 * ADR-481: bundled servers whose browser windows the human may show. Their browsers run hidden unless the human turns
 * `showWindow` on; Chrome DevTools always runs headless.
 */
export const BUNDLED_MCP_WINDOW_SERVERS = Object.freeze(["bundled:playwright"]);
/**
 * Create enabled defaults or validate at most one boolean switch per known server, restoring release-owned names and order.
 * ADR-475: a server a later release added is missing from earlier saved switches, so it starts enabled.
 * ADR-481: a server with browser windows also carries `showWindow`, false (hidden) unless saved otherwise.
 */
export function bundledMcpSettings(value) {
  if (value === undefined) return BUNDLED_MCP_SERVERS.map((server) => withWindow({ ...server, enabled: true }));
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
    return withWindow({ ...server, enabled: saved?.enabled ?? true }, saved?.showWindow);
  });
}
/** Add the window switch only to servers that open browser windows. */
function withWindow(setting, showWindow) {
  return BUNDLED_MCP_WINDOW_SERVERS.includes(setting.id) ? { ...setting, showWindow: showWindow ?? false } : setting;
}
