/** UI-157/FR-RUNTIME-006: provider-ranked browsing metadata never grants execution authority. */
export const PROVIDER_MODEL_SORTS = ["intelligence-high-to-low", "coding-high-to-low", "agentic-high-to-low", "pricing-low-to-high", "pricing-high-to-low", "context-high-to-low", "most-popular"] as const;
export const PROVIDER_MODEL_CAPABILITIES = ["all", "tools", "reasoning", "vision", "structured_outputs"] as const;
/** Express the explicit catalog filter, provider sort and page offset selected by the user. */
export interface ProviderModelBrowseQuery {
  readonly sort: typeof PROVIDER_MODEL_SORTS[number];
  readonly capability: typeof PROVIDER_MODEL_CAPABILITIES[number];
  readonly query: string;
  readonly offset: number;
}
/** Provider-reported display metadata and optional capabilities; discovery alone grants no runtime admission. */
export interface ProviderCatalogModel {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly contextWindowTokens?: number;
  readonly inputUsdPerMillion?: number;
  readonly outputUsdPerMillion?: number;
  readonly intelligenceIndex?: number;
  readonly codingIndex?: number;
  readonly agenticIndex?: number;
  readonly capabilities?: readonly Exclude<typeof PROVIDER_MODEL_CAPABILITIES[number], "all">[];
}
/** Carry provider-ordered results and service pagination coordinates with their observation time. */
export interface ProviderModelBrowsePage {
  readonly models: readonly ProviderCatalogModel[];
  readonly totalCount: number;
  readonly nextOffset?: number;
  readonly observedAt: string;
}
