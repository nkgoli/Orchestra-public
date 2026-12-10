/** REQ-1/FR-COST-003: parse provider-reported usage from an OpenAI-compatible response body at the runtime-host integration boundary. Content-free: only token counts, cost and durations are retained; prompts and responses are never stored. */
import { providerResponseUsage } from "./adapter-usage.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The end of a longer body that is kept: usage arrives in the last frames, after the reply. */
const TAIL_BYTES = 1024 * 1024;

/**
 * Accumulate a bounded response body and extract usage from a complete JSON or SSE payload. A longer reply keeps
 * only its last megabyte, where providers put usage, so a long answer still records what it cost (P10ACPREVIEW-01).
 */
export function createProviderUsageCollector() {
  const chunks = [];
  let bytes = 0;
  let overflowed = false;
  return {
    /** Append one streamed chunk; past the bound, keep only the body's tail. */
    push(chunk) {
      chunks.push(Buffer.from(chunk));
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) overflowed = true;
      if (!overflowed) return;
      while (chunks.length > 1 && bytes - chunks[0].length >= TAIL_BYTES) bytes -= chunks.shift().length;
    },
    /** Parse the accumulated body for usage; returns undefined when absent or unparseable. */
    finish() {
      if (chunks.length === 0) return undefined;
      const text = Buffer.concat(chunks).toString("utf8");
      // A tail starts mid-record, so only its complete SSE records are read.
      return overflowed ? parseProviderUsage(text.slice(text.indexOf("\n") + 1)) : parseProviderUsage(text);
    },
  };
}

/** Extract a normalized usage object from a JSON body or the final SSE data frame. */
export function parseProviderUsage(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith("{")) {
    try { return normalizeUsage(JSON.parse(trimmed)); } catch { return undefined; }
  }
  // SSE: scan data frames from the end for the first usage-bearing payload.
  const frames = trimmed.split("\n");
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    const line = frames[index];
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    try {
      const usage = normalizeUsage(JSON.parse(data));
      if (usage !== undefined) return usage;
    } catch { /* keep scanning earlier frames */ }
  }
  return undefined;
}

/** Normalize OpenAI-compatible `usage` plus Ollama native fields into a bounded, content-free record. */
function normalizeUsage(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const usage = typeof value.usage === "object" && value.usage !== null ? value.usage : value;
  // ADR-256: input is uncached input; cache reads/writes and reasoning are separate.
  const tokens = providerResponseUsage(usage) ?? {};
  const inputTokens = count(tokens.inputTokens);
  const outputTokens = count(tokens.outputTokens);
  const cacheReadTokens = count(tokens.cachedReadTokens);
  const cacheWriteTokens = count(tokens.cachedWriteTokens);
  const reasoningTokens = count(tokens.thoughtTokens);
  const cost = finiteNonNegative(usage.cost);
  const totalDurationMs = nanosToMs(usage.total_duration);
  const loadDurationMs = nanosToMs(usage.load_duration);
  const promptEvalDurationMs = nanosToMs(usage.prompt_eval_duration);
  const evalDurationMs = nanosToMs(usage.eval_duration);
  if (inputTokens === null && outputTokens === null && cacheReadTokens === null &&
      cacheWriteTokens === null && reasoningTokens === null &&
      cost === null && totalDurationMs === null && loadDurationMs === null &&
      promptEvalDurationMs === null && evalDurationMs === null) return undefined;
  return {
    ...(inputTokens === null ? {} : { inputTokens }),
    ...(outputTokens === null ? {} : { outputTokens }),
    ...(cacheReadTokens === null ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === null ? {} : { cachedWriteTokens: cacheWriteTokens }),
    ...(reasoningTokens === null ? {} : { thoughtTokens: reasoningTokens }),
    ...(cost === null ? {} : { costUsd: cost.toFixed(6) }),
    ...(totalDurationMs === null ? {} : { totalDurationMs }),
    ...(loadDurationMs === null ? {} : { loadDurationMs }),
    ...(promptEvalDurationMs === null ? {} : { promptEvalDurationMs }),
    ...(evalDurationMs === null ? {} : { evalDurationMs }),
  };
}

/** Admit only nonnegative safe integers. */
function count(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Admit a finite nonnegative number. */
function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Convert a nonnegative nanosecond duration to whole milliseconds. */
function nanosToMs(value) {
  const parsed = count(value);
  return parsed === null ? null : Math.round(parsed / 1_000_000);
}
