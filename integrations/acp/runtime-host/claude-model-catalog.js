/** FR-RUNTIME-006: provider-published choices, including Claude's More models. */
const CATALOG_URL = "https://downloads.claude.ai/model-catalog/v1/catalog.json";
const MAX_BYTES = 1024 * 1024;
/** Require nonblank catalog text within field limits and without control characters. */
const text = (value, limit) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= limit &&
  !/[\x00-\x1f\x7f]/u.test(value);

/** Fetch the provider catalog under time and byte limits, rejecting expired or malformed data before selecting first-party offerings. */
export async function readClaudePublishedModels({
  fetchImpl = fetch,
  now = Date.now,
} = {}) {
  const response = await fetchImpl(CATALOG_URL, {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    credentials: "omit",
    headers: { Accept: "application/json" },
  });
  if (!response.ok || response.body === null)
    throw new Error("MODEL_DISCOVERY_FAILED");
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("MODEL_DISCOVERY_INVALID");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const document = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const configs = document?.surfaces?.cc?.model_selector_config;
  const rows =
    Array.isArray(configs) && configs.find(({ id }) => id === "cc")?.models;
  if (
    document?.schema_version !== 1 ||
    !Number.isSafeInteger(document.version) ||
    !Number.isFinite(Date.parse(document.expires_at)) ||
    Date.parse(document.expires_at) <= now() ||
    !Array.isArray(rows) ||
    rows.length === 0
  ) {
    throw new Error("MODEL_DISCOVERY_INVALID");
  }
  // ADR-294: a row this version cannot read is skipped rather than discarding the catalog;
  // the first row for an ID wins and the list stays bounded.
  const seen = new Set();
  const models = rows.flatMap((row) => {
    if (
      !text(row?.id, 128) ||
      !/^claude-[A-Za-z0-9._\[\]-]+$/u.test(row.id) ||
      !text(row.name, 128) ||
      (row.description !== undefined && !text(row.description, 1024)) ||
      !Array.isArray(row.offered_on) ||
      row.offered_on.some((provider) => !text(provider, 64))
    ) {
      return [];
    }
    if (seen.has(row.id)) return [];
    seen.add(row.id);
    return [{
      id: row.id,
      label: row.name,
      offered: row.offered_on.includes("first_party"),
      ...(row.description === undefined
        ? {}
        : { description: row.description }),
    }];
  }).slice(0, 128);
  const offered = models
    .filter(({ offered }) => offered)
    .map(({ offered: _, ...model }) => model);
  if (offered.length === 0) throw new Error("MODEL_DISCOVERY_INVALID");
  return offered;
}

/** Add the human's exact choice to the SDK picker without changing global settings. */
export function configureClaudeModel(environment, model) {
  if (
    model !== undefined &&
    (typeof model !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,127}$/u.test(model))
  ) {
    throw new Error("CONFIGURATION_INVALID");
  }
  // The provider's `default` is a control value, not a custom model.
  if (model === undefined || model === "default")
    delete environment.ANTHROPIC_CUSTOM_MODEL_OPTION;
  else environment.ANTHROPIC_CUSTOM_MODEL_OPTION = model;
  delete environment.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME;
  delete environment.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION;
}
