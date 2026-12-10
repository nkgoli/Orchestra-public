/** FR-RUNTIME-006/UI-157: enrich advertised choices without rewriting runtime IDs. */
import type { CodingAgentAdvertisedModel } from "../ports/index.js";
import { validateProviderModelControls, isProviderModelId, providerModelLabel, type ProviderModelPreferences } from "../domain/index.js";
import { providerModelBenchmark } from "./provider-model-benchmarks.js";
import { providerModelMetrics } from "./provider-model-metrics.js";

/** Retains discovery state and advertised identifiers independently of saved model preferences. */
export interface ProviderModelCatalogObservation {
  readonly state: "current" | "failed";
  readonly observedAt?: string;
  readonly reasonCode?: "MODEL_DISCOVERY_UNAVAILABLE" | "MODEL_DISCOVERY_FAILED";
  readonly models: readonly CodingAgentAdvertisedModel[];
}

/** Rejects empty, oversized, duplicate or malformed model catalogs before they enter selection state. */
export function validateAdvertisedModels(value: readonly CodingAgentAdvertisedModel[]): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4096 ||
      new Set(value.map((model) => model?.id)).size !== value.length || value.some((model) =>
        !model || !isProviderModelId(model.id) || model.id === "" ||
        typeof model.label !== "string" || !model.label.trim() || model.label.length > 128 || /[\x00-\x1f\x7f]/u.test(model.label) ||
        (model.description !== undefined && (typeof model.description !== "string" || model.description.length > 1024 || /[\x00-\x1f\x7f]/u.test(model.description))))) {
    throw new Error("MODEL_DISCOVERY_INVALID");
  }
  for (const model of value) if (model.controls !== undefined) validateProviderModelControls(model.controls);
}

/** Resolves a reference-data identity from exact IDs or explicit versioned family labels without rewriting the runtime model ID. */
export function advertisedModelReference(model: CodingAgentAdvertisedModel): string {
  // Context-window suffixes do not change the published base model identity.
  const exact = model.id.replace(/\[\d+[km]\]$/iu, "");
  if (providerModelBenchmark(exact) !== undefined || providerModelMetrics(exact) !== undefined) return exact;
  // Moving family aliases need an explicit version in the provider's own label.
  if (!["opus", "sonnet", "haiku"].includes(model.id)) return model.id;
  const identity = new RegExp(`\\b(?:Claude\\s+)?${model.id}\\s+(\\d+(?:[.-]\\d+)*)(?![.\\d])\\b`, "iu")
    .exec(`${model.label} ${model.description ?? ""}`);
  return identity === null ? model.id : `claude-${model.id}-${identity[1]!.replaceAll(".", "-")}`;
}

/** Merges discovery with saved choices, preserves the explicit cold-start availability exception and decorates choices with dated reference data. */
export function projectAdvertisedModels(catalog: ProviderModelCatalogObservation, preferences: ProviderModelPreferences) {
  const choices = new Map(catalog.models.map((model) => [model.id, { ...model, available: true }]));
  for (const id of preferences.enabledModelIds) {
    // A cold-start discovery failure has no evidence that an explicit saved
    // Claude ID is stale. Let that choice reach the provider's actual runtime.
    if (!choices.has(id)) choices.set(id, { id, label: providerModelLabel(id), available: id === "" ||
      (preferences.runtimeKind === "claude-code-cli" && catalog.state === "failed" && catalog.models.length === 0) });
  }
  return [...choices.values()].map((model) => {
    const reference = advertisedModelReference(model);
    const benchmark = providerModelBenchmark(reference), metrics = providerModelMetrics(reference);
    return { id: model.id, label: model.label, available: model.available,
      ...("controls" in model && model.controls !== undefined ? { controls: model.controls } : {}),
      enabled: preferences.enabledModelIds.includes(model.id), isDefault: preferences.defaultModelId === model.id,
      ...(benchmark === undefined ? {} : { benchmark }), ...(metrics === undefined ? {} : { metrics }) };
  }).sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
}
