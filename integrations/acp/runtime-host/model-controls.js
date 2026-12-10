/** FR-RUNTIME-006/UI-157: retain exact, bounded controls advertised by a model, with unknown capabilities absent. */
const modelId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,127}$/u.test(value);
const effortId = value => typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}$/u.test(value);

/** Read only native model/list metadata; synthetic session acknowledgements never enter this catalog. */
export function nativeCodexModelControls(models) {
  return models.flatMap(model => {
    if (!modelId(model?.id)) return [];
    const efforts = model.supportedReasoningEfforts;
    const reasoningEfforts = Array.isArray(efforts) && efforts.length <= 16 && efforts.every(entry => effortId(entry?.reasoningEffort))
      ? [...new Set(efforts.map(entry => entry.reasoningEffort))] : undefined;
    const speeds = Array.isArray(model.additionalSpeedTiers)
      ? ["standard", ...(model.additionalSpeedTiers.includes("fast") ? ["fast"] : [])] : undefined;
    if (reasoningEfforts === undefined && speeds === undefined) return [];
    return [{ id: model.id, controls: {
      ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
      ...(reasoningEfforts?.includes(model.defaultReasoningEffort) ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
      ...(speeds === undefined ? {} : { speeds }) } }];
  }).slice(0, 128);
}

/** Preserve native model IDs independently of optional controls; session acknowledgements never enter this file. */
export function nativeCodexModelCatalog(models) {
  const seen = new Set();
  const catalog = models.filter(model => {
    if (!modelId(model?.id) || seen.has(model.id)) return false;
    seen.add(model.id); return true;
  }).slice(0, 128);
  return { version: 1, modelIds: catalog.map(model => model.id), controls: nativeCodexModelControls(catalog) };
}

/** A missing or malformed native observation cannot prove ACP's current-model fallback is advertised. */
export function parseNativeCodexModelCatalog(source) {
  const parsed = JSON.parse(source);
  if (parsed?.version !== 1 || !Array.isArray(parsed.modelIds) || parsed.modelIds.length === 0 ||
    parsed.modelIds.length > 128 || !parsed.modelIds.every(modelId) || new Set(parsed.modelIds).size !== parsed.modelIds.length ||
    !Array.isArray(parsed.controls) || parsed.controls.length > 128 ||
    new Set(parsed.controls.map(model => model?.id)).size !== parsed.controls.length ||
    parsed.controls.some(model => !parsed.modelIds.includes(model?.id) || !validControls(model?.controls))) {
    throw new Error("MODEL_DISCOVERY_INVALID");
  }
  return parsed;
}

/** Validate the closed metadata vocabulary written by this host, without admitting arbitrary provider values. */
function validControls(controls) {
  if (!controls || typeof controls !== "object" || Array.isArray(controls) || Object.keys(controls).length === 0 ||
    Object.keys(controls).some(key => !["reasoningEfforts", "defaultReasoningEffort", "speeds"].includes(key))) return false;
  const efforts = controls.reasoningEfforts, speeds = controls.speeds;
  return (efforts === undefined || (Array.isArray(efforts) && efforts.length <= 16 && efforts.every(effortId) && new Set(efforts).size === efforts.length)) &&
    (controls.defaultReasoningEffort === undefined || efforts?.includes(controls.defaultReasoningEffort) === true) &&
    (speeds === undefined || (Array.isArray(speeds) && speeds.length > 0 && speeds.every(speed => ["standard", "fast"].includes(speed)) && new Set(speeds).size === speeds.length));
}

/** ACP config options describe the current model only; do not copy them to other picker entries. */
export function currentAcpModelControls(status, modelId) {
  if (status?.models?.currentModelId !== modelId) return undefined;
  const options = Array.isArray(status?.details?.configOptions) ? status.details.configOptions : [];
  const select = aliases => aliases.map(id => options.find(option => option?.id === id)).find(Boolean);
  const valuesOf = option => Array.isArray(option?.options)
    ? option.options.flatMap(entry => Array.isArray(entry?.options) ? entry.options : [entry]).map(entry => entry?.value) : undefined;
  // Same advertised aliases used when applying exact session preferences.
  const values = valuesOf(select(["reasoning_effort", "effort"]));
  const reasoningEfforts = Array.isArray(values) && values.length <= 16 && values.every(effortId)
    ? [...new Set(values)] : undefined;
  const fast = select(["fast-mode", "fast"]), speedValues = valuesOf(fast);
  const speeds = fast?.type === "boolean" || (speedValues?.includes("on") && speedValues.includes("off"))
    ? ["standard", "fast"] : undefined;
  return reasoningEfforts === undefined && speeds === undefined ? undefined : {
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }), ...(speeds === undefined ? {} : { speeds }),
  };
}
