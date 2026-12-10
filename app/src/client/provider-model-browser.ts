/** UI-157/FR-RUNTIME-006: validate the service's provider-ranked model page. */
import { PROVIDER_MODEL_CAPABILITIES, type ProviderModelBrowsePage, type ProviderCatalogModel } from "../core/provider-model-browser.js";

/** Validate bounded pagination, unique model IDs, nonnegative prices/scores and supported capabilities while retaining provider order. */
export function parseProviderModelPage(value: unknown): ProviderModelBrowsePage {
  const page = record(value);
  if (!Array.isArray(page.models) || page.models.length > 20 || !integer(page.totalCount, 0, 4096) ||
      page.totalCount < page.models.length || typeof page.observedAt !== "string" || page.observedAt.length > 40 || !Number.isFinite(Date.parse(page.observedAt)) ||
      (page.nextOffset !== undefined && (!integer(page.nextOffset, 1, 4096) || page.nextOffset >= page.totalCount))) throw invalid();
  const models = page.models.map((entry): ProviderCatalogModel => {
    const model = record(entry);
    if (typeof model.id !== "string" || !/^[A-Za-z0-9~][A-Za-z0-9._:/~\[\]-]{0,127}$/u.test(model.id) ||
        typeof model.label !== "string" || !model.label.trim() || model.label.length > 128 ||
        (model.description !== undefined && (typeof model.description !== "string" || model.description.length > 2048)) ||
        (model.contextWindowTokens !== undefined && !integer(model.contextWindowTokens, 1, Number.MAX_SAFE_INTEGER))) throw invalid();
    for (const key of ["inputUsdPerMillion", "outputUsdPerMillion", "intelligenceIndex", "codingIndex", "agenticIndex"] as const) {
      if (model[key] !== undefined && (typeof model[key] !== "number" || !Number.isFinite(model[key]) || model[key] < 0)) throw invalid();
    }
    if (model.capabilities !== undefined && (!Array.isArray(model.capabilities) || model.capabilities.length > 4 ||
        new Set(model.capabilities).size !== model.capabilities.length || model.capabilities.some((item) => item === "all" || !PROVIDER_MODEL_CAPABILITIES.includes(item)))) throw invalid();
    return { id: model.id, label: model.label,
      ...(typeof model.description === "string" ? { description: model.description } : {}),
      ...(typeof model.contextWindowTokens === "number" ? { contextWindowTokens: model.contextWindowTokens } : {}),
      ...(typeof model.inputUsdPerMillion === "number" ? { inputUsdPerMillion: model.inputUsdPerMillion } : {}),
      ...(typeof model.outputUsdPerMillion === "number" ? { outputUsdPerMillion: model.outputUsdPerMillion } : {}),
      ...(typeof model.intelligenceIndex === "number" ? { intelligenceIndex: model.intelligenceIndex } : {}),
      ...(typeof model.codingIndex === "number" ? { codingIndex: model.codingIndex } : {}),
      ...(typeof model.agenticIndex === "number" ? { agenticIndex: model.agenticIndex } : {}),
      ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities as NonNullable<ProviderCatalogModel["capabilities"]> }) };
  });
  if (new Set(models.map(({ id }) => id)).size !== models.length) throw invalid();
  return { models, totalCount: page.totalCount, observedAt: page.observedAt,
    ...(typeof page.nextOffset === "number" ? { nextOffset: page.nextOffset } : {}) };
}

/** Decode a size-limited response before validating its model catalog projection. */
export async function readProviderModelPage(response: Response): Promise<ProviderModelBrowsePage> {
  return parseProviderModelPage(await readJson(response));
}

/** Expose only recognized discovery failure codes, falling back when the response body is malformed or unrecognized. */
export async function readProviderModelFailure(response: Response): Promise<string> {
  try {
    const value = record(await readJson(response));
    if (typeof value.code === "string" && /^(?:OPENROUTER_MODEL_DISCOVERY_HTTP_\d{3}|OPENROUTER_(?:MODEL_CATALOG_INVALID|RESPONSE_TOO_LARGE)|MODEL_DISCOVERY_UNAVAILABLE)$/u.test(value.code)) return value.code;
  } catch { /* The generic error remains safe if the error envelope is malformed. */ }
  return "PROVIDER_MODEL_BROWSE_FAILED";
}

/** ADR-236: only closed diagnostic codes cross into the connection form. */
export async function readCustomModelFailure(response: Response): Promise<string> {
  try {
    const value = record(await readJson(response));
    if (typeof value.code === "string" && /^CUSTOM_MODEL_[A-Z0-9_]{1,48}$/u.test(value.code)) return value.code;
  } catch { /* Malformed envelopes keep the generic failure; never display raw bodies. */ }
  return "PROVIDER_ACCOUNT_REQUEST_REFUSED";
}

/** Read up to 128 KiB and decode JSON, rejecting oversized or malformed catalog/error responses. */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw invalid();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length;
      if (size > 128 * 1024) { await reader.cancel(); throw invalid(); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw invalid(); }
}
/** Require an object before interpreting catalog or error fields. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
/** Require a safe integer within the field-specific pagination or context range. */
function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
/** Return a stable catalog-contract failure without echoing model or provider payloads. */
function invalid() { return new Error("PROVIDER_MODEL_PAGE_INVALID"); }
