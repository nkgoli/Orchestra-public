/** FR-RUNTIME-002/009: OpenRouter owns its catalogue and routing; IDs pass through unchanged. */
import { readProviderHttpBody } from "./provider-http-body.js";
import type { CodingAgentAdvertisedModel } from "../../ports/index.js";
import type { ProviderModelBrowseQuery, ProviderCatalogModel, ProviderModelBrowsePage } from "../../ports/index.js";

export interface OpenRouterModel extends CodingAgentAdvertisedModel {
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
  readonly imageInput: boolean;
  readonly imageOutput: boolean;
}

/** Published pricing/capability metadata for one model, with its source and observation time. */
export interface OpenRouterModelMetadata {
  readonly inputUsdPerMillion?: number;
  readonly outputUsdPerMillion?: number;
  readonly contextWindowTokens?: number;
  readonly capabilities?: readonly string[];
  readonly observedAt: string;
}

/** Keep execution metadata cached separately from paginated provider browsing; discovery grants no runtime capability. */
export class OpenRouterModelCatalog {
  readonly #fetch: typeof fetch;
  #models: readonly OpenRouterModel[] = [];
  #metadata = new Map<string, OpenRouterModelMetadata>();
  #pending: Promise<readonly OpenRouterModel[]> | undefined;

  /** Allow HTTP injection while keeping the provider endpoint fixed. */
  constructor(fetchImpl: typeof fetch = fetch) { this.#fetch = fetchImpl; }

  /** Provider-owned ordering and pagination; browsing never changes the execution catalogue. */
  async browse(query: ProviderModelBrowseQuery): Promise<Omit<ProviderModelBrowsePage, "observedAt">> {
    const url = new URL("https://openrouter.ai/api/v1/models");
    url.searchParams.set("sort", query.sort);
    url.searchParams.set("offset", String(query.offset));
    url.searchParams.set("limit", "20");
    if (query.query !== "") url.searchParams.set("q", query.query);
    if (query.capability === "vision") url.searchParams.set("input_modalities", "image");
    else if (query.capability !== "all") url.searchParams.set("supported_parameters", query.capability);
    const response = await this.#fetch(url.href, { headers: { Accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`OPENROUTER_MODEL_DISCOVERY_HTTP_${response.status}`);
    const value: unknown = JSON.parse(await readProviderHttpBody(response, 512 * 1024, "OPENROUTER_RESPONSE_TOO_LARGE"));
    if (!record(value) || !Array.isArray(value.data) || value.data.length > 20 ||
        !Number.isSafeInteger(value.total_count) || (value.total_count as number) < value.data.length || (value.total_count as number) > 4096) {
      throw new Error("OPENROUTER_MODEL_CATALOG_INVALID");
    }
    const models = value.data.map(browserModel);
    if (new Set(models.map(({ id }) => id)).size !== models.length) throw new Error("OPENROUTER_MODEL_CATALOG_INVALID");
    const next = query.offset + models.length;
    return { models, totalCount: value.total_count as number,
      ...(models.length > 0 && next < (value.total_count as number) ? { nextOffset: next } : {}) };
  }

  /** Coalesce concurrent inventory refreshes and clear the pending slot on either outcome. */
  refresh(): Promise<readonly OpenRouterModel[]> {
    return this.#pending ??= this.#discover().finally(() => { this.#pending = undefined; });
  }

  /** Return cached metadata for the exact ID, refreshing once when it is missing. */
  async model(id: string): Promise<OpenRouterModel | undefined> {
    const cached = this.#models.find((model) => model.id === id);
    return cached ?? (await this.refresh()).find((model) => model.id === id);
  }

  async supportsImageOutput(modelId: string): Promise<boolean> {
    return (await this.model(modelId))?.imageOutput === true;
  }

  /** Return published pricing/capability metadata for the exact ID, refreshing once when it is missing. */
  async metadata(id: string): Promise<OpenRouterModelMetadata | undefined> {
    const cached = this.#metadata.get(id);
    if (cached !== undefined) return cached;
    await this.refresh();
    return this.#metadata.get(id);
  }

  /** Bound the full inventory and replace cached display/token-limit metadata only after validation succeeds. */
  async #discover(): Promise<readonly OpenRouterModel[]> {
    const response = await this.#fetch("https://openrouter.ai/api/v1/models", {
      headers: { Accept: "application/json" }, redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`OPENROUTER_MODEL_DISCOVERY_HTTP_${response.status}`);
    const body = await readProviderHttpBody(response, 8 * 1024 * 1024, "OPENROUTER_RESPONSE_TOO_LARGE");
    const value: unknown = JSON.parse(body);
    if (!record(value) || !Array.isArray(value.data) || value.data.length > 4096) {
      throw new Error("OPENROUTER_MODEL_CATALOG_INVALID");
    }
    const models = new Map<string, OpenRouterModel>();
    const metadata = new Map<string, OpenRouterModelMetadata>();
    const observedAt = new Date().toISOString();
    for (const item of value.data) {
      if (!record(item) || !openRouterModelId(item.id)) throw new Error("OPENROUTER_MODEL_CATALOG_INVALID");
      const context = positiveInteger(item.context_length);
      const output = record(item.top_provider) ? positiveInteger(item.top_provider.max_completion_tokens) : undefined;
      // Names and limits are display/accounting metadata, never benchmark or tool-use admission.
      const name = typeof item.name === "string" ? item.name.replace(/[\x00-\x1f\x7f]/gu, " ").trim() : "";
      const published = browserModel(item);
      models.set(item.id, { id: item.id, label: (name || item.id).slice(0, 128),
        ...(context === undefined ? {} : { contextWindowTokens: context }),
        ...(output === undefined ? {} : { maxOutputTokens: output }),
        imageInput: published.capabilities?.includes("vision") === true,
        imageOutput: record(item.architecture) && Array.isArray(item.architecture.output_modalities)
          && item.architecture.output_modalities.includes("image") });
      metadata.set(item.id, {
        ...(published.inputUsdPerMillion === undefined ? {} : { inputUsdPerMillion: published.inputUsdPerMillion }),
        ...(published.outputUsdPerMillion === undefined ? {} : { outputUsdPerMillion: published.outputUsdPerMillion }),
        ...(published.contextWindowTokens === undefined ? {} : { contextWindowTokens: published.contextWindowTokens }),
        ...(published.capabilities === undefined ? {} : { capabilities: published.capabilities }),
        observedAt,
      });
    }
    this.#models = [...models.values()];
    this.#metadata = metadata;
    return structuredClone(this.#models);
  }
}

/** Validate supported provider ID syntax without imposing a model allowlist. */
export function openRouterModelId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(value);
}

/** Accept only positive safe integer token limits from provider metadata. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
/** Recognize metadata objects without coercing arrays or primitives. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize bounded labels, advertised capabilities, prices and benchmark scores for browsing, without treating them as admission evidence. */
function browserModel(value: unknown): ProviderCatalogModel {
  if (!record(value) || !openRouterModelId(value.id)) throw new Error("OPENROUTER_MODEL_CATALOG_INVALID");
  const clean = (text: unknown, limit: number) => typeof text === "string" ? text.replace(/[\x00-\x1f\x7f]/gu, " ").trim().slice(0, limit) : "";
  const price = (raw: unknown) => {
    if (typeof raw !== "string" || raw.length > 32 || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(raw)) return undefined;
    const perMillion = Number(raw) * 1_000_000;
    return Number.isFinite(perMillion) && perMillion >= 0 ? perMillion : undefined;
  };
  const score = (raw: unknown) => typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  const pricing = record(value.pricing) ? value.pricing : {};
  const benchmarks = record(value.benchmarks) && record(value.benchmarks.artificial_analysis) ? value.benchmarks.artificial_analysis : {};
  const parameters = Array.isArray(value.supported_parameters) ? value.supported_parameters : undefined;
  const modalities = record(value.architecture) && Array.isArray(value.architecture.input_modalities) ? value.architecture.input_modalities : undefined;
  const capabilities: NonNullable<ProviderCatalogModel["capabilities"]>[number][] = [];
  if (parameters?.includes("tools")) capabilities.push("tools");
  if (parameters?.includes("reasoning") || parameters?.includes("include_reasoning")) capabilities.push("reasoning");
  if (parameters?.includes("structured_outputs")) capabilities.push("structured_outputs");
  if (modalities?.includes("image")) capabilities.push("vision");
  const context = positiveInteger(value.context_length), input = price(pricing.prompt), output = price(pricing.completion);
  const intelligence = score(benchmarks.intelligence_index), coding = score(benchmarks.coding_index), agentic = score(benchmarks.agentic_index);
  const description = clean(value.description, 2048);
  return { id: value.id, label: clean(value.name, 128) || value.id,
    ...(description === "" ? {} : { description }),
    ...(context === undefined ? {} : { contextWindowTokens: context }),
    ...(input === undefined ? {} : { inputUsdPerMillion: input }), ...(output === undefined ? {} : { outputUsdPerMillion: output }),
    ...(intelligence === undefined ? {} : { intelligenceIndex: intelligence }), ...(coding === undefined ? {} : { codingIndex: coding }),
    ...(agentic === undefined ? {} : { agenticIndex: agentic }),
    ...(parameters === undefined && modalities === undefined ? {} : { capabilities }) };
}
