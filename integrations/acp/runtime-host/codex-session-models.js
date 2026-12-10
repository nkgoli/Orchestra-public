/** FR-RUNTIME-006: retain native session preferences when Codex's model catalog lags its selected model. */

/** Supplement only a missing selected model, using its correlated native thread acknowledgement.
 * This is a session-local adapter view, never a published capability catalog. */
export function codexSessionModels(selectedModel, onCatalog = () => undefined) {
  const pending = new Map();
  const pages = new Map();
  let acknowledged;
  return {
    /** Remember only native session/catalog requests, without keeping their payloads. */
    toAppServer(line) {
      const message = parse(line);
      if (message?.id === undefined || !["thread/start", "thread/resume", "thread/fork", "model/list"].includes(message.method)) return line;
      pending.set(JSON.stringify(message.id), { method: message.method,
        page: message.method === "model/list" ? pages.get(message.params?.cursor) : undefined });
      if (message.method === "model/list") pages.delete(message.params?.cursor);
      return line;
    },
    /** Forward all native replies unchanged except the terminal catalog page missing an acknowledged selection. */
    fromAppServer(line) {
      const message = parse(line);
      if (message?.id === undefined || message.method !== undefined) return line;
      const key = JSON.stringify(message.id), request = pending.get(key);
      if (!request) return line;
      pending.delete(key);
      if (request.method !== "model/list") {
        // A failed or mismatched open must not reuse a previous acknowledgement.
        acknowledged = undefined;
        const result = message.result;
        if (typeof selectedModel === "string" && result?.model === selectedModel &&
          typeof result.thread?.id === "string" && result.thread.id.length > 0 &&
          ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(result.reasoningEffort)) {
          acknowledged = { model: result.model, effort: result.reasoningEffort, fast: result.serviceTier === "fast" };
        }
        return line;
      }
      const result = message.result;
      if (!Array.isArray(result?.data)) return line;
      const seen = request.page?.seen === true || result.data.some(model => model?.id === selectedModel);
      const catalog = [...(request.page?.catalog ?? []), ...result.data].slice(0, 128);
      if (typeof result.nextCursor === "string") { pages.set(result.nextCursor, { seen, catalog }); return line; }
      if (result.nextCursor === null) onCatalog(catalog);
      if (result.nextCursor !== null || seen || !acknowledged) return line;
      const model = { id: acknowledged.model, model: acknowledged.model, displayName: acknowledged.model,
        description: "Selected native session model", hidden: true, isDefault: false,
        supportedReasoningEfforts: [{ reasoningEffort: acknowledged.effort, description: "Acknowledged by the native session" }],
        defaultReasoningEffort: acknowledged.effort,
        // Preserve codex-acp 1.13.1's existing input fallback for an unlisted model.
        inputModalities: ["text", "image"], additionalSpeedTiers: acknowledged.fast ? ["fast"] : [] };
      return JSON.stringify({ ...message, result: { ...result, data: [...result.data, model] } });
    },
  };
}

/** Ignore unrelated or malformed protocol traffic without logging or retaining it. */
function parse(line) {
  try { const value = JSON.parse(line); return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined; }
  catch { return undefined; }
}
