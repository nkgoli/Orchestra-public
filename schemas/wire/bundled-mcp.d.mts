/** Typed catalog and switch projections shared by the renderer and service composition; launch commands stay in the native manifest. */
/** A stable bundled identity, release-owned display name and persisted human enablement choice. */
export interface BundledMcpSetting {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  /** ADR-481: present only for a server that opens browser windows; false keeps them hidden. */
  readonly showWindow?: boolean;
}
export const BUNDLED_MCP_SERVERS: readonly { readonly id: string; readonly name: string }[];
/** ADR-481: bundled servers whose browser windows the human may show. */
export const BUNDLED_MCP_WINDOW_SERVERS: readonly string[];
/** Return enabled defaults or validate saved switches against the release catalog; a server they lack starts enabled (ADR-475). */
export function bundledMcpSettings(value?: unknown): BundledMcpSetting[];
