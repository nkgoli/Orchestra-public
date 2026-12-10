/** Display dated benchmark references separately from runtime qualification and model selection. */

import type { ProviderModelBenchmark } from "../core/provider-account.js";

/** UI-157: reference evidence cannot alter model selection, availability, or order. */
export function ModelBenchmarkBadge({ benchmark, providerSelected = false }: {
  readonly benchmark?: ProviderModelBenchmark;
  readonly providerSelected?: boolean;
}) {
  const label = benchmark === undefined ? (providerSelected ? "SWE · Varies" : "SWE · —")
    : `SWE ${benchmark.variant === "verified" ? "Verified" : "Pro"} ${benchmark.scorePercent.toFixed(1)}%`;
  const description = benchmark === undefined
    ? providerSelected ? "The provider selects the model, so there is no fixed SWE-bench score."
      : "No exact SWE-bench Verified result listed in the checked source (2026-09-07). Missing is not zero; base-model results do not qualify local configurations."
    : `${label}. ${benchmark.sourceLabel}. ${benchmark.methodology} Checked ${benchmark.checkedAt.slice(0, 10)}. Not an Orchestra benchmark. Source: ${benchmark.sourceUrl}`;
  return <span className="factory-model-benchmark" data-published={benchmark !== undefined} title={description} aria-label={description}>{label}</span>;
}

/** Explain the fixed benchmark snapshot’s source, missing values and limits without recommending a model. */
export function ModelBenchmarkNote() {
  return <p className="factory-model-benchmark-note">SWE-bench Verified · LLM Stats · checked Sep 7, 2026.
    R = Reasoning index · C = Coding index. Tap ⓘ for Agent, GPQA, context, API speed and pricing.
    Self-reported scores depend on the evaluation harness, not just the model. — means no exact result listed; Varies means provider-selected.
    These are not Orchestra qualification results. Source: <span>https://llm-stats.com/benchmarks/swe-bench-verified</span></p>;
}
