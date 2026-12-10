/** UI-157 / FR-RUNTIME-006: human-requested, dated LLM Stats reference snapshot. */
export interface ProviderModelMetrics {
  readonly reasoningIndex: number | null;
  readonly codingIndex: number | null;
  readonly agentIndex: number | null;
  readonly gpqaPercent: number | null;
  readonly contextTokens: number | null;
  readonly outputCharactersPerSecond: number | null;
  readonly apiInputUsdPerMillion: number | null;
  readonly apiOutputUsdPerMillion: number | null;
  readonly sourceUrl: string;
  readonly sourceLabel: string;
  readonly checkedAt: string;
}

// The published conservative category indexes are scores, NOT percentages.
// Throughput follows the homepage table's c/s unit, NOT its token/s headlines.
type Row = readonly [reasoning: number | null, coding: number | null, agent: number | null,
  gpqaPercent: number | null, context: number | null, charactersPerSecond: number | null,
  inputUsd: number | null, outputUsd: number | null];
const CATALOG: Readonly<Record<string, Row>> = {
  "gpt-6-astra": [58.66, 49.03, 46.37, 96, 1050000, 113.73605446045606, 10, 50],
  "gpt-5.6-sol": [54.39, 45.99, 40.98, 94.6, 1050000, 79.34299679670583, 5, 30],
  "gpt-5.6-terra": [49.4, 42.4, 37.8, 92.9, 1050000, 130.86824331915344, 2, 12],
  "gpt-5.6-luna": [44.38, 36.49, 31.3, 92.3, 1050000, 198.02105308710892, 0.2, 1.2],
  "gpt-5.5": [47.72, 38.63, 32.48, 93.6, 1050000, 119.33001945594864, 5, 30],
  "gpt-5.4": [42.8, 31.43, 26.77, 92.8, 1000000, null, 2.5, 15],
  "gpt-5.4-mini": [32.06, 22.3, 19.18, 88, 400000, 75.0302180264413, 0.75, 4.5],
  "gpt-5.3-codex": [37.34, 30.05, 22.48, null, 400000, null, 1.75, 14],
  "gpt-5-mini": [26.94, null, null, 82.3, 400000, 242.14096243022738, 0.25, 2],
  "claude-fable-5": [52.15, 45.91, 40.3, null, 1000000, 140.31670232996322, 10, 50],
  "claude-opus-5": [54.28, 42.28, 39.87, null, 1000000, 154.63504721295746, 5, 25],
  "claude-sonnet-5": [47.81, 37.01, 31.37, null, 1000000, null, 2, 10],
  "claude-haiku-4-5": [25.36, 19.8, 14.04, 73, 200000, null, 1, 5],
  "claude-opus-4-8": [50.59, 41.84, 35.22, 93.6, 1000000, null, 5, 25],
  "claude-opus-4-7": [45.83, 36.84, 31.01, 94.2, 1000000, null, 5, 25],
  "claude-opus-4-6": [45.56, 32.98, 28.02, 91.3, 1000000, 123.15034329721108, 5, 25],
  "claude-sonnet-4-6": [38.23, 26.27, 24.4, 89.9, 200000, 53.63764012173902, 3, 15],
  "gemini-3-pro-preview": [38.49, 24.16, 15.03, 91.9, null, null, null, null],
  "gemini-3-flash-preview": [37.68, 22.13, 17.58, 90.4, 1000000, 257.86263391145906, 0.5, 3],
  "gemini-3.1-pro-preview": [45.11, 31.23, 24.04, 94.3, 1048576, 137.3391150408364, 2.5, 15],
  "gemini-3.5-flash": [43.8, 31.5, 29.41, null, 1048576, 477.4397968405313, 1.5, 9],
  "gemini-3.6-flash": [40.16, 28.91, 27.49, null, 1048576, 359.4395272551072, 1.5, 7.5],
  "gemini-3.7-flash": [47.15, 35.57, 33.2, null, 1048576, 395.1914687773051, 0.75, 3.75],
  "grok-4.5": [43.82, 35.3, 30.64, 93, 500000, null, 2, 6],
  "grok-4.6": [49.28, 37.98, 37.11, null, 500000, 83.53847427831849, 2, 6],
  "kimi-k3": [52.56, 43.38, 39.15, 93.5, 1048576, 46.49954182942523, 3, 15],
  "kimi-k2.7-code": [34.55, 30.26, 26.26, null, null, null, null, null],
  "mai-code-1-flash": [28.96, 19.78, 10.9, 84.6, null, null, null, null],
  "mai-code-1.1-flash": [27.98, 19.07, 10.36, null, 256000, null, 0.2, 1.2],
};
const ALIASES: Readonly<Record<string, string>> = {
  "claude-haiku-4.5": "claude-haiku-4-5", "claude-sonnet-4.6": "claude-sonnet-4-6",
  "mai-code-1-flash-picker": "mai-code-1-flash", "moonshotai/kimi-k3": "kimi-k3",
};

/** Looks up only exact snapshot identities or explicit spelling aliases; unknown models receive no inferred metrics. */
export function providerModelMetrics(id: string): ProviderModelMetrics | undefined {
  const canonicalId = Object.hasOwn(ALIASES, id) ? ALIASES[id]! : id;
  const row = Object.hasOwn(CATALOG, canonicalId) ? CATALOG[canonicalId] : undefined;
  if (row === undefined) return undefined;
  return { reasoningIndex: row[0], codingIndex: row[1], agentIndex: row[2], gpqaPercent: row[3], contextTokens: row[4],
    outputCharactersPerSecond: row[5], apiInputUsdPerMillion: row[6], apiOutputUsdPerMillion: row[7],
    sourceUrl: "https://llm-stats.com/", sourceLabel: "LLM Stats · public reference",
    checkedAt: "2026-09-07T00:00:00.000Z" };
}
