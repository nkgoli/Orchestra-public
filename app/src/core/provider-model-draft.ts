/** Rebase only the human's edited model choices over newer saved preferences. */
import type { ProviderModelPreferences } from "./provider-account.js";

/** Compare model selections as sets and normalize absent image choices to empty. */
export function sameModelPreferences(left: ProviderModelPreferences, right: ProviderModelPreferences): boolean {
  return left.runtimeKind === right.runtimeKind && left.defaultModelId === right.defaultModelId &&
    (left.imageModelId ?? "") === (right.imageModelId ?? "") &&
    (left.imageProviderProfileId ?? "") === (right.imageProviderProfileId ?? "") &&
    left.enabledModelIds.length === right.enabledModelIds.length &&
    left.enabledModelIds.every(id => right.enabledModelIds.includes(id));
}

/** Keep unrelated saved edits; conflicting defaults/image account pairs require human review. */
export function rebaseModelDraft(
  baseline: ProviderModelPreferences,
  draft: ProviderModelPreferences,
  current: ProviderModelPreferences,
): ProviderModelPreferences | undefined {
  if (baseline.runtimeKind !== draft.runtimeKind || current.runtimeKind !== draft.runtimeKind) return undefined;
  const changedDefault = draft.defaultModelId !== baseline.defaultModelId;
  if (changedDefault && current.defaultModelId !== baseline.defaultModelId && current.defaultModelId !== draft.defaultModelId) return undefined;
  const image = (preferences: ProviderModelPreferences) => JSON.stringify([
    preferences.imageModelId ?? "", preferences.imageProviderProfileId ?? "",
  ]);
  const changedImage = image(draft) !== image(baseline);
  if (changedImage && image(current) !== image(baseline) && image(current) !== image(draft)) return undefined;
  const enabledModelIds = [...new Set([...current.enabledModelIds, ...draft.enabledModelIds])].filter(id =>
    baseline.enabledModelIds.includes(id) === draft.enabledModelIds.includes(id)
      ? current.enabledModelIds.includes(id) : draft.enabledModelIds.includes(id));
  const defaultModelId = changedDefault ? draft.defaultModelId : current.defaultModelId;
  // A concurrent default selection cannot silently be disabled by an older draft.
  if ((defaultModelId !== "" || !["openrouter-api", "ollama-local"].includes(draft.runtimeKind)) &&
    !enabledModelIds.includes(defaultModelId)) return undefined;
  return { ...current, enabledModelIds, defaultModelId,
    ...(changedImage ? { imageModelId: draft.imageModelId ?? "", imageProviderProfileId: draft.imageProviderProfileId ?? "" } : {}) };
}
