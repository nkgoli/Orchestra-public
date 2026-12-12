/** FR-COST-003/REQ-1: normalize provider-reported request telemetry for OpenRouter and Ollama without retaining credentials, prompts or response content. Unknown values stay absent; a guessed zero is never recorded. */

/** Providers whose request telemetry Orchestra captures at its integration boundary: the ACP adapter or OpenCode route that ran the turn (ADR-256). */
export type UsageProvider =
  | "openrouter" | "ollama" | "custom" | "nvidia"
  | "codex" | "claude" | "copilot" | "gemini" | "qwen" | "muse" | "grok";

/** Every accepted provider label, for validation at persistence and wire boundaries. */
export const USAGE_PROVIDERS: readonly UsageProvider[] = Object.freeze([
  "openrouter", "ollama", "custom", "nvidia", "codex", "claude", "copilot", "gemini", "qwen", "muse", "grok",
]);

/**
 * How much to trust a cost figure. `providerReported` is the provider's own
 * number; `estimated` is computed from published catalog pricing and is always
 * labeled; `unknown` means no trustworthy figure exists; `localZero` is the
 * explicit $0 API spend of a locally hosted Ollama model.
 */
export type UsageCostProvenance =
  | "providerReported"
  | "estimated"
  | "unknown"
  | "localZero";

/** Where a measurement came from, mirroring the usage-ledger source vocabulary. */
export type UsageSource = "provider_stream" | "provider_final" | "estimated";

/** One normalized, content-free request measurement attributed to a project and attempt. */
export interface UsageTelemetryRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string | null;
  readonly attemptId: string | null;
  /** ADR-256: the agent turn (input) that spent these tokens; null for records written before turns were recorded. */
  readonly turnId?: string | null;
  readonly provider: UsageProvider;
  readonly model: string;
  /** Uncached input tokens (ADR-256); cache reads and writes are separate. */
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens?: number | null;
  /** Reasoning tokens, already included in `outputTokens`. */
  readonly reasoningTokens?: number | null;
  readonly totalTokens: number | null;
  /** Decimal USD string, or null when no trustworthy figure exists. */
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  readonly totalDurationMs: number | null;
  readonly loadDurationMs: number | null;
  readonly promptEvalDurationMs: number | null;
  readonly evalDurationMs: number | null;
  readonly source: UsageSource;
  readonly measuredAt: string;
  readonly recordedAt: string;
}

/** Published per-million-token pricing used only to label an explicit estimate. */
export interface UsageModelPricing {
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

/** Normalized token/cost/duration fields shared by both provider parsers. */
export interface NormalizedUsageMeasurement {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly totalTokens: number | null;
  readonly costUsd: string | null;
  readonly costProvenance: UsageCostProvenance;
  readonly totalDurationMs: number | null;
  readonly loadDurationMs: number | null;
  readonly promptEvalDurationMs: number | null;
  readonly evalDurationMs: number | null;
  readonly source: UsageSource;
}

/** Admit only nonnegative safe integers; malformed or absent counts stay null. */
export function usageCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** Convert a nonnegative nanosecond duration to whole milliseconds, preserving absence. */
export function nanosecondsToMs(value: unknown): number | null {
  const count = usageCount(value);
  return count === null ? null : Math.round(count / 1_000_000);
}

/** Format a finite nonnegative USD amount as a fixed six-decimal string. */
export function formatUsd(value: number): string | null {
  if (!Number.isFinite(value) || value < 0) return null;
  return value.toFixed(6);
}

/**
 * Normalize an OpenRouter completion `usage` object. Provider-reported `cost`
 * (USD) wins; otherwise published catalog pricing yields an explicit estimate;
 * otherwise the cost is unknown. Token counts are never estimated.
 */
export function normalizeOpenRouterUsage(
  raw: unknown,
  pricing?: UsageModelPricing,
): NormalizedUsageMeasurement {
  const usage = record(raw);
  const inputTokens = usageCount(usage?.["prompt_tokens"] ?? usage?.["input_tokens"]);
  const outputTokens = usageCount(usage?.["completion_tokens"] ?? usage?.["output_tokens"]);
  const totalTokens =
    usageCount(usage?.["total_tokens"]) ??
    (inputTokens === null && outputTokens === null
      ? null
      : (inputTokens ?? 0) + (outputTokens ?? 0));
  const reportedCost = finiteNonNegative(usage?.["cost"]);
  const estimatedCost =
    reportedCost === null && pricing !== undefined && (inputTokens !== null || outputTokens !== null)
      ? ((inputTokens ?? 0) / 1_000_000) * pricing.inputUsdPerMillion +
        ((outputTokens ?? 0) / 1_000_000) * pricing.outputUsdPerMillion
      : null;
  const costUsd =
    reportedCost !== null
      ? formatUsd(reportedCost)
      : estimatedCost !== null
        ? formatUsd(estimatedCost)
        : null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: usageCount(usage?.["cache_read_input_tokens"] ?? usage?.["cached_tokens"]),
    totalTokens,
    costUsd,
    costProvenance:
      reportedCost !== null
        ? "providerReported"
        : estimatedCost !== null
          ? "estimated"
          : "unknown",
    totalDurationMs: null,
    loadDurationMs: null,
    promptEvalDurationMs: null,
    evalDurationMs: null,
    source: reportedCost !== null ? "provider_final" : estimatedCost !== null ? "estimated" : "provider_final",
  };
}

function cloudOllama(model: unknown): boolean {
  return typeof model === "string" && /(?:-|:)cloud$/iu.test(model);
}

/** Native Ollama reports local usage at $0. A cloud model may have an unreported charge. */
export function normalizeOllamaUsage(raw: unknown, model?: string): NormalizedUsageMeasurement {
  const usage = record(raw);
  const cloud = cloudOllama(model) || cloudOllama(usage?.["model"]);
  const cost = cloud ? finiteNonNegative(usage?.["cost"]) : 0;
  const inputTokens = usageCount(usage?.["prompt_eval_count"]);
  const outputTokens = usageCount(usage?.["eval_count"]);
  const totalTokens =
    inputTokens === null && outputTokens === null
      ? null
      : (inputTokens ?? 0) + (outputTokens ?? 0);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: null,
    totalTokens,
    costUsd: cost === null ? null : formatUsd(cost),
    costProvenance: !cloud ? "localZero" : cost === null ? "unknown" : "providerReported",
    totalDurationMs: nanosecondsToMs(usage?.["total_duration"]),
    loadDurationMs: nanosecondsToMs(usage?.["load_duration"]),
    promptEvalDurationMs: nanosecondsToMs(usage?.["prompt_eval_duration"]),
    evalDurationMs: nanosecondsToMs(usage?.["eval_duration"]),
    source: "provider_final",
  };
}

/** Normalize a provider response body by provider identity, tolerating an absent body. */
export function normalizeProviderUsage(
  provider: UsageProvider,
  raw: unknown,
  pricing?: UsageModelPricing,
  model?: string,
): NormalizedUsageMeasurement {
  return provider === "ollama"
    ? normalizeOllamaUsage(raw, model)
    : normalizeOpenRouterUsage(raw, pricing);
}

/**
 * Normalize the already-parsed `UsageReported` event fields. OpenRouter keeps
 * provider-reported cost when present. Local Ollama has an explicit $0
 * value. Token counts and durations are never estimated.
 */
export function normalizeUsageEvent(
  provider: UsageProvider,
  event: {
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens?: number | null;
    readonly reasoningTokens?: number | null;
    readonly costUsd?: string | null;
    readonly costProvenance?: UsageCostProvenance;
    readonly totalDurationMs?: number | null;
    readonly loadDurationMs?: number | null;
    readonly promptEvalDurationMs?: number | null;
    readonly evalDurationMs?: number | null;
  },
  model?: string,
): NormalizedUsageMeasurement {
  const inputTokens = usageCount(event.inputTokens);
  const outputTokens = usageCount(event.outputTokens);
  const cacheReadTokens = usageCount(event.cacheReadTokens);
  const cacheWriteTokens = usageCount(event.cacheWriteTokens);
  const reasoningTokens = usageCount(event.reasoningTokens);
  // ADR-256: input is uncached, so the total is every processed token.
  const parts = [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens];
  const totalTokens = parts.every((part) => part === null)
    ? null
    : parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
  const tokenFields = {
    cacheWriteTokens,
    reasoningTokens,
  };
  if (provider === "ollama" && !cloudOllama(model)) {
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      ...tokenFields,
      totalTokens,
      costUsd: "0.000000",
      costProvenance: "localZero",
      totalDurationMs: usageCount(event.totalDurationMs),
      loadDurationMs: usageCount(event.loadDurationMs),
      promptEvalDurationMs: usageCount(event.promptEvalDurationMs),
      evalDurationMs: usageCount(event.evalDurationMs),
      source: "provider_final",
    };
  }
  const costUsd = event.costUsd ?? null;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...tokenFields,
    totalTokens,
    costUsd,
    costProvenance: costUsd === null ? "unknown" : event.costProvenance ?? "providerReported",
    totalDurationMs: null,
    loadDurationMs: null,
    promptEvalDurationMs: null,
    evalDurationMs: null,
    source: "provider_final",
  };
}

/** Reject null, arrays and primitives before reading an untrusted usage object. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Admit a finite nonnegative number, preserving absence. */
function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** ADR-256: cache reads cost roughly a tenth of fresh input, so they count at this weight toward a budget. */
export const CACHE_READ_BUDGET_WEIGHT = 0.1;

/**
 * Budget-weighted tokens of one measurement: uncached input, output and cache
 * writes count fully; cache reads at CACHE_READ_BUDGET_WEIGHT. Reasoning is
 * already inside output. A measurement with no counts weighs nothing.
 */
export function weightedUsageTokens(usage: {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens?: number | null | undefined;
}): number {
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheWriteTokens ?? 0) +
    Math.ceil((usage.cacheReadTokens ?? 0) * CACHE_READ_BUDGET_WEIGHT);
}
