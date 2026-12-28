/** Typed catalog and switch projections shared by the renderer and service composition; launch commands stay in the native manifest. */
export type McpComponentId = "memory" | "desktop" | "code-navigation" | "code-scanning" | "browser-automation" | "browser-debugging" | "video-creation" | "3d-creation" | "art-creation" | "audio-creation" | "studio-creation";
export type McpComponentProviders = Readonly<Partial<Record<McpComponentId, string>>>;
export const MCP_COMPONENTS: readonly {
  readonly id: McpComponentId;
  readonly name: string;
  readonly defaultName: string;
  readonly bundledId?: string;
}[];
export function parseMcpComponentProviders(value?: unknown): McpComponentProviders;
export function isMcpComponentProvider(connection: {
  readonly enabled: boolean;
  readonly discovery: { readonly capabilities: { readonly tools: boolean }; readonly tools: number };
} | undefined): boolean;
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
/** Bundled renderers receive a writable local Task Output grant or no workspace argument. */
export const BUNDLED_MCP_CREATION_SERVERS: readonly string[];
/** Enable each bundled server by default and preserve validated switches from earlier configurations. */
export function bundledMcpSettings(value?: unknown): BundledMcpSetting[];
