/** UI-157 / FR-RUNTIME-006: dated reference data, never runtime authority or ranking. */
export interface ProviderModelBenchmark {
  readonly variant: "verified" | "pro";
  readonly scorePercent: number;
  readonly sourceLabel: string;
  readonly sourceUrl: string;
  readonly methodology: string;
  readonly checkedAt: string;
}

const CHECKED_AT = "2026-09-07T00:00:00.000Z";

/** Attaches the shared source and checked date to each authored benchmark observation. */
const result = (scorePercent: number, methodology: string): ProviderModelBenchmark =>
  ({ variant: "verified", scorePercent, sourceLabel: "LLM Stats · self-reported",
    sourceUrl: "https://llm-stats.com/benchmarks/swe-bench-verified",
    methodology, checkedAt: CHECKED_AT });

// Only exact published identities and explicitly listed spelling aliases. Do not
// inherit base-model scores for local quantizations, providers' Auto, or successors.
const CATALOG: Readonly<Record<string, ProviderModelBenchmark>> = {
  "claude-fable-5": result(95, "Provider-reported; production safeguards; five trials."),
  "claude-opus-4-8": result(88.6, "Provider-reported; standard harness; five trials."),
  "claude-opus-4-7": result(87.6, "Provider-reported agentic coding evaluation."),
  "claude-sonnet-5": result(85.2, "Provider-reported; adaptive thinking, max effort; five trials."),
  "claude-haiku-4-5": result(73.3, "Provider-reported; Anthropic bash/edit evaluation."),
  "claude-sonnet-4-6": result(79.6, "Provider-reported; adaptive thinking, max effort."),
  "claude-opus-4-6": result(80.8, "Provider-reported Anthropic evaluation."),
  "gemini-3-pro-preview": result(76.2, "Provider-reported Gemini 3 Pro evaluation; high thinking, single attempt."),
  "gemini-3-flash-preview": result(78, "Provider-reported Gemini 3 Flash preview evaluation."),
  "gemini-3.1-pro-preview": result(80.6, "Provider-reported; high thinking, single attempt."),
  "mai-code-1-flash": result(71.6, "Provider-reported; GitHub Copilot production harness."),
  "mai-code-1.1-flash": result(72.6, "Provider-reported; VS Code-based GitHub Copilot production harness."),
};
const ALIASES: Readonly<Record<string, string>> = {
  "claude-haiku-4.5": "claude-haiku-4-5",
  "claude-sonnet-4.6": "claude-sonnet-4-6",
  "mai-code-1-flash-picker": "mai-code-1-flash",
};

/** Returns a copy of the exact dated benchmark entry, resolving only explicitly listed aliases. */
export function providerModelBenchmark(id: string): ProviderModelBenchmark | undefined {
  const canonicalId = Object.hasOwn(ALIASES, id) ? ALIASES[id]! : id;
  const entry = Object.hasOwn(CATALOG, canonicalId) ? CATALOG[canonicalId] : undefined;
  return entry === undefined ? undefined : { ...entry };
}
