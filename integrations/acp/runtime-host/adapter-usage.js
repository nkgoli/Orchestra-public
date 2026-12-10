/**
 * ADR-256: content-free token usage in one shape for every adapter. `inputTokens`
 * is always uncached input; cache reads and writes, output and reasoning are
 * reported separately. A missing count stays absent — it is never a zero.
 */

const FIELDS = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens", "thoughtTokens"];

/** Keep only nonnegative safe-integer counts; return undefined when nothing was measured. */
export function usageIncrement(value) {
  if (!isRecord(value)) return undefined;
  const usage = {};
  for (const field of FIELDS) {
    const count = value[field];
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) usage[field] = count;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** True when an increment carries at least one nonzero count worth reporting. */
export function hasTokens(usage) {
  return usage !== undefined && FIELDS.some((field) => (usage[field] ?? 0) > 0);
}

/**
 * Claude's `session/prompt` result reports the whole turn (the adapter resets its
 * accumulator at each prompt). Anthropic `input_tokens` already excludes cache
 * reads and writes.
 *
 * ADR-256: its `usage` covers the main agent only. The per-model rows in
 * `_meta.quota.model_usage` also count Task subagents and the adapter's internal
 * calls, so they are the turn's spend whenever they report any tokens.
 */
export function claudePromptUsage(result) {
  const rows = isRecord(result) && isRecord(result._meta) && isRecord(result._meta.quota) &&
    Array.isArray(result._meta.quota.model_usage) ? result._meta.quota.model_usage : [];
  const models = rows.flatMap((row) => {
    const count = isRecord(row) && isRecord(row.token_count) ? row.token_count : undefined;
    const usage = count === undefined ? undefined : usageIncrement({ inputTokens: count.inputTokens, outputTokens: count.outputTokens,
      cachedReadTokens: count.cachedInputTokens, cachedWriteTokens: count.cachedWriteTokens });
    return usage === undefined ? [] : [usage];
  });
  const total = models.reduce((sum, usage) => Object.fromEntries([...new Set([...Object.keys(sum), ...Object.keys(usage)])]
    .map((field) => [field, (sum[field] ?? 0) + (usage[field] ?? 0)])), {});
  if (hasTokens(total)) return total;
  const usage = isRecord(result) && isRecord(result.usage) ? result.usage : undefined;
  if (usage === undefined) return undefined;
  return usageIncrement({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    thoughtTokens: usage.thoughtTokens,
  });
}

/**
 * ADR-384: Copilot's `session/prompt` result reports the turn's usage (ACP `PromptResponse.usage`, GitHub Copilot
 * 1.0.78 and later). Its `inputTokens` include cache reads (GitHub Copilot 1.0.51), so uncached input is what
 * remains after them. A result without usage reports nothing.
 */
export function copilotPromptUsage(result) {
  const usage = isRecord(result) && isRecord(result.usage) ? result.usage : undefined;
  if (usage === undefined) return undefined;
  const input = tokenCount(usage.inputTokens);
  return usageIncrement({
    inputTokens: input === undefined ? undefined : Math.max(0, input - (tokenCount(usage.cachedReadTokens) ?? 0)),
    outputTokens: usage.outputTokens,
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    thoughtTokens: usage.thoughtTokens,
  });
}

/** Muse's counted-once prompt input includes cache reads and writes; report exclusive buckets. */
export function musePromptUsage(result) {
  const usage = isRecord(result) && isRecord(result.usage) ? result.usage : undefined;
  if (usage === undefined) return undefined;
  const input = tokenCount(usage.inputTokens);
  return usageIncrement({
    inputTokens: input === undefined ? undefined : Math.max(0, input - (tokenCount(usage.cachedReadTokens) ?? 0) - (tokenCount(usage.cachedWriteTokens) ?? 0)),
    outputTokens: usage.outputTokens,
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    thoughtTokens: usage.thoughtTokens,
  });
}

/** A nonnegative safe-integer count, or undefined. */
function tokenCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Codex `thread/tokenUsage/updated` carries running totals whose `inputTokens`
 * include cached input. Return the increment since `previous`, plus the new
 * baseline. On first sight of a thread, count from the `origin` the app-server
 * shim recorded when it first saw the thread (ADR-256), or else from before its
 * `last` request, so a resumed thread's history is not recounted while every
 * request of a thread started in this process is.
 */
export function codexUsageIncrement(previous, tokenUsage) {
  const total = codexCounts(tokenUsage?.total);
  if (total === undefined) return { baseline: previous, usage: undefined };
  const last = codexCounts(tokenUsage?.last);
  const base = previous ?? codexCounts(tokenUsage?.origin) ?? (last === undefined ? undefined : subtract(total, last));
  const delta = base === undefined ? total : subtract(total, base);
  // A regressed total (a replaced thread) restarts the baseline without inventing negative usage.
  if (Object.values(delta).some((value) => value < 0)) return { baseline: total, usage: undefined };
  return {
    baseline: total,
    usage: usageIncrement({
      inputTokens: Math.max(0, delta.input - delta.cached),
      outputTokens: delta.output,
      cachedReadTokens: delta.cached,
      thoughtTokens: delta.reasoning,
    }),
  };
}

/** Read the Codex app-server count fields, requiring each to be a nonnegative safe integer. */
function codexCounts(value) {
  if (!isRecord(value)) return undefined;
  const counts = {
    input: value.inputTokens, cached: value.cachedInputTokens ?? 0,
    output: value.outputTokens, reasoning: value.reasoningOutputTokens ?? 0,
  };
  return Object.values(counts).every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
    ? counts : undefined;
}

/** Field-wise difference of two Codex count sets. */
function subtract(left, right) {
  return Object.fromEntries(Object.keys(left).map((key) => [key, left[key] - right[key]]));
}

/**
 * OpenAI-compatible and Anthropic-compatible response usage, as seen by the
 * OpenCode provider proxy. OpenAI `prompt_tokens` include cached tokens, which
 * are reported under `prompt_tokens_details.cached_tokens`.
 */
export function providerResponseUsage(usage) {
  if (!isRecord(usage)) return undefined;
  const details = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const completion = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
  const anthropicStyle = usage.input_tokens !== undefined && usage.prompt_tokens === undefined;
  const cachedRead = anthropicStyle ? usage.cache_read_input_tokens : (details.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens);
  const promptTotal = usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt_eval_count;
  const input = typeof promptTotal === "number" && !anthropicStyle && typeof cachedRead === "number"
    ? Math.max(0, promptTotal - cachedRead) : promptTotal;
  return usageIncrement({
    inputTokens: input,
    outputTokens: usage.completion_tokens ?? usage.output_tokens ?? usage.eval_count,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: usage.cache_creation_input_tokens ?? details.cache_write_tokens,
    thoughtTokens: completion.reasoning_tokens,
  });
}

/** Update `threads` from one Codex app-server line; return the thread ID when its totals changed. */
export function recordTokenUsage(threads, line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (message?.method !== "thread/tokenUsage/updated") return undefined;
  const params = message.params;
  const threadId = params?.threadId;
  const usage = params?.tokenUsage;
  if (typeof threadId !== "string" || threadId.length === 0 || threadId.length > 256 || !isRecord(usage)) return undefined;
  const total = codexFields(usage.total), last = codexFields(usage.last);
  // ADR-256: where this process first saw the thread, before its first observed request. A thread Codex
  // spawns here starts at zero; a resumed thread's earlier history stays out.
  const origin = threads[threadId]?.origin ?? (total === undefined ? undefined
    : Object.fromEntries(Object.entries(total).map(([key, value]) => [key, Math.max(0, value - (last?.[key] ?? value))])));
  threads[threadId] = { total, last, ...(origin === undefined ? {} : { origin }) };
  return threadId;
}

/** Keep only the numeric count fields of one app-server token breakdown. */
function codexFields(value) {
  if (!isRecord(value)) return undefined;
  return Object.fromEntries(["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"]
    .filter((key) => typeof value[key] === "number").map((key) => [key, value[key]]));
}

/** Require a plain object. */
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
