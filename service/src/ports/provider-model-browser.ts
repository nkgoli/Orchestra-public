/** UI-157/FR-RUNTIME-006: provider-ranked browsing metadata never grants execution authority. */
export const PROVIDER_MODEL_SORTS = ["intelligence-high-to-low", "coding-high-to-low", "agentic-high-to-low", "pricing-low-to-high", "pricing-high-to-low", "context-high-to-low", "most-popular"] as const;
export const PROVIDER_MODEL_CAPABILITIES = ["all", "tools", "reasoning", "vision", "structured_outputs"] as const;
/** Requests a provider catalog page using explicit sort, capability and search filters. */
export interface ProviderModelBrowseQuery {
  readonly sort: typeof PROVIDER_MODEL_SORTS[number];
  readonly capability: typeof PROVIDER_MODEL_CAPABILITIES[number];
  readonly query: string;
  readonly offset: number;
}
/** Carries advertised model metadata for comparison; optional pricing and capability facts are not admission evidence. */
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
/** Combines a model page with catalog count, continuation and observation time. */
export interface ProviderModelBrowsePage {
  readonly models: readonly ProviderCatalogModel[];
  readonly totalCount: number;
  readonly nextOffset?: number;
  readonly observedAt: string;
}
/** Delegates provider-specific catalog browsing while the caller supplies the observation timestamp. */
export interface ProviderModelBrowserPort {
  /** Returns the requested filtered catalog page without choosing an execution model. */
  browse(query: ProviderModelBrowseQuery): Promise<Omit<ProviderModelBrowsePage, "observedAt">>;
  /** Exact public image-output capability for an explicitly entered model ID. */
  supportsImageOutput?(modelId: string): Promise<boolean>;
}
