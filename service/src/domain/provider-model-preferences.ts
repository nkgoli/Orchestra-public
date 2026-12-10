/** Provider catalog selection rules; preferences control visibility and defaults, not runtime authentication. */
/** Human-owned model visibility; runtime readiness remains independent. */
export interface ProviderModelPreferences {
  readonly runtimeKind: string;
  readonly enabledModelIds: readonly string[];
  /** Empty means provider default, or choose per agent for catalog-only providers. */
  readonly defaultModelId: string;
  /** Exact human-selected OpenRouter image model for the project image tool; empty disables it. */
  readonly imageModelId?: string;
  /** Exact human-selected OpenRouter account whose credential pays for generated images. */
  readonly imageProviderProfileId?: string;
}

export const LIVE_MODEL_RUNTIME_KINDS = ["codex-cli", "claude-code-cli", "github-copilot-cli", "muse-code-cli", "openrouter-api"] as const;

/** Identifies runtimes whose model IDs are accepted from discovery rather than the static fallback catalog. */
export function usesLiveModelCatalog(runtimeKind: string): runtimeKind is typeof LIVE_MODEL_RUNTIME_KINDS[number] {
  return LIVE_MODEL_RUNTIME_KINDS.some((kind) => kind === runtimeKind);
}

/** Human-curated discovery lists have no implicit provider-default model. */
export function usesModelShortlist(runtimeKind: string): boolean {
  return runtimeKind === "openrouter-api" || runtimeKind === "ollama-local";
}

export const PROVIDER_MODEL_CATALOG: Readonly<Record<string, readonly string[]>> = {
  // ADR-189: explicit choices for these providers come from live discovery.
  "codex-cli": [""],
  "claude-code-cli": [""],
  "github-copilot-cli": [""],
  "muse-code-cli": [""],
  "gemini-cli": ["", "gemini-3-pro-preview", "gemini-3-flash-preview"],
  "qwen-code-cli": ["", "qwen3-coder-plus", "qwen3-coder-flash"],
  "grok-build-cli": ["", "grok-4.6"],
  "openrouter-api": [""],
  "ollama-local": [],
  "nvidia-kimi-api": ["moonshotai/kimi-k3"],
};

/** Checks list bounds, uniqueness and default membership using the selected provider's catalog policy. */
export function validateProviderModelPreferences(value: ProviderModelPreferences): void {
  const models = Object.hasOwn(PROVIDER_MODEL_CATALOG, value.runtimeKind) ? PROVIDER_MODEL_CATALOG[value.runtimeKind] : undefined;
  const shortlist = usesModelShortlist(value.runtimeKind);
  if (models === undefined || !Array.isArray(value.enabledModelIds) ||
    (!shortlist && value.enabledModelIds.length === 0) || value.enabledModelIds.length > (shortlist ? 4096 : 128) ||
    new Set(value.enabledModelIds).size !== value.enabledModelIds.length ||
    value.enabledModelIds.some((id) => shortlist ? !isProviderModelId(id) || (id === "" && value.runtimeKind !== "openrouter-api") : usesLiveModelCatalog(value.runtimeKind) ? !isProviderModelId(id) : !models.includes(id)) ||
    (!(shortlist && value.defaultModelId === "") && !value.enabledModelIds.includes(value.defaultModelId))) {
    throw new Error("PROVIDER_MODEL_PREFERENCES_INVALID");
  }
  if ((value.imageModelId !== undefined || value.imageProviderProfileId !== undefined) &&
    (value.runtimeKind !== "openrouter-api" ||
      (value.imageModelId !== undefined && value.imageModelId !== "" && !isProviderModelId(value.imageModelId)) ||
      (value.imageProviderProfileId !== undefined && value.imageProviderProfileId !== "" &&
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value.imageProviderProfileId)) ||
      Boolean(value.imageModelId) !== Boolean(value.imageProviderProfileId))) {
    throw new Error("PROVIDER_IMAGE_MODEL_INVALID");
  }
}

/** Exact provider IDs remain bounded data passed through structured arguments. */
export function isProviderModelId(value: unknown): value is string {
  return typeof value === "string" && (value === "" || /^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(value));
}

const MODEL_LABELS: Readonly<Record<string, string>> = {
  "": "Provider default",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-5.6-sol": "GPT-5.6 Sol",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "gpt-5.5": "GPT-5.5",
  "gpt-5.4": "GPT-5.4",
  "gpt-5.4-mini": "GPT-5.4 Mini",
  "gpt-5.3-codex-spark": "GPT-5.3 Codex Spark",
  "claude-fable-5": "Claude Fable 5 (usage credits)",
  "claude-opus-5": "Claude Opus 5",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-haiku-4-5": "Claude Haiku 4.5",
  "claude-opus-4-8": "Claude Opus 4.8",
  "claude-opus-4-7": "Claude Opus 4.7",
  "claude-opus-4-6": "Claude Opus 4.6",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "auto": "Auto",
  "claude-sonnet-4.6": "Claude Sonnet 4.6",
  "claude-haiku-4.5": "Claude Haiku 4.5",
  "gpt-5.3-codex": "GPT-5.3 Codex",
  "gpt-5-mini": "GPT-5 Mini",
  "mai-code-1.1-flash": "MAI Code 1.1 Flash",
  "mai-code-1-flash-picker": "MAI Code 1 Flash",
  "grok-4.5": "Grok 4.5",
  "kimi-k3": "Kimi K3",
  "kimi-k2.7-code": "Kimi K2.7 Code",
  "gemini-3.1-pro-preview": "Gemini 3.1 Pro Preview",
  "gemini-3.5-flash": "Gemini 3.5 Flash",
  "gemini-3.6-flash": "Gemini 3.6 Flash",
  "gemini-3.7-flash": "Gemini 3.7 Flash",
  "mai-code-1-flash": "MAI Code 1 Flash",
  "gemini-3-pro-preview": "Gemini 3 Pro Preview",
  "gemini-3-flash-preview": "Gemini 3 Flash Preview",
  "qwen3-coder-plus": "Qwen 3 Coder Plus",
  "qwen3-coder-flash": "Qwen 3 Coder Flash",
  "grok-4.6": "Grok 4.6",
  "moonshotai/kimi-k3": "Kimi K3",
};

/** Uses curated display names when known and preserves newly discovered provider IDs verbatim. */
export function providerModelLabel(id: string): string { return Object.hasOwn(MODEL_LABELS, id) ? MODEL_LABELS[id]! : id; }

/** Seeds shortlist providers from discovery; other providers start with their first configured catalog entry. */
export function defaultProviderModelPreferences(runtimeKind: string, discoveredIds: readonly string[] = []): ProviderModelPreferences {
  if (usesModelShortlist(runtimeKind)) return { runtimeKind, enabledModelIds: [...discoveredIds], defaultModelId: "" };
  const model = Object.hasOwn(PROVIDER_MODEL_CATALOG, runtimeKind) ? PROVIDER_MODEL_CATALOG[runtimeKind]?.[0] : undefined;
  if (model === undefined) throw new Error("PROVIDER_MODEL_RUNTIME_INVALID");
  return { runtimeKind, enabledModelIds: [model], defaultModelId: model };
}
