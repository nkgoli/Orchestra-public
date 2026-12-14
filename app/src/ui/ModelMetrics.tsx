/** Present optional public model metrics and pricing as reference disclosures, preserving unavailable values. */

import { useState } from "react";
import type { ProviderModelBenchmark, ProviderModelMetrics } from "../core/provider-account.js";
import { ModelBenchmarkBadge } from "./ModelBenchmarkBadge.js";
import { SelectionSheet } from "./SelectionSheet.js";

/** Format one decimal place for an available index and an em dash for missing data. */
const index = (value: number | null | undefined): string => value == null ? "—" : value.toFixed(1);

/** Show compact reasoning/coding indexes with an equivalent accessible description. */
export function ModelMetricSummary({ metrics }: { readonly metrics?: ProviderModelMetrics }) {
  return <span className="factory-model-metric-summary" aria-label={`Reasoning index ${index(metrics?.reasoningIndex)}, Coding index ${index(metrics?.codingIndex)}`}>
    R {index(metrics?.reasoningIndex)} <span aria-hidden="true">·</span> C {index(metrics?.codingIndex)}
  </span>;
}

/** Reference-only disclosure is a sibling of model selection, never a nested action. */
export function ModelMetricsButton({ label, metrics, benchmark, showLabel = false, providerSelected = false }: {
  readonly label: string;
  readonly showLabel?: boolean;
  readonly metrics?: ProviderModelMetrics;
  readonly benchmark?: ProviderModelBenchmark;
  readonly providerSelected?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button className="factory-model-metrics-button" type="button" aria-label={`Model metrics for ${label}`}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      {!showLabel && metrics !== undefined && <ModelMetricSummary metrics={metrics} />}
      <span aria-hidden="true">ⓘ</span>{showLabel && "Model metrics"}
    </button>
    {open && <SelectionSheet title={`${label} · model metrics`} description="Dated public reference, not an Orchestra test or recommendation." onClose={() => setOpen(false)}>
      <ModelBenchmarkBadge {...(benchmark === undefined ? {} : { benchmark })} providerSelected={providerSelected} />
      {metrics === undefined ? <p className="factory-model-benchmark-note">{providerSelected
        ? "The provider chooses the underlying model. There is no single fixed score."
        : "No exact model match is available in this snapshot. Local quantizations and unlisted variants do not inherit another model’s results."}</p>
        : <>
          <dl className="factory-model-metrics-grid">
            <div><dt>Reasoning index</dt><dd>{index(metrics.reasoningIndex)}</dd></div>
            <div><dt>Coding index</dt><dd>{index(metrics.codingIndex)}</dd></div>
            <div><dt>Agent index</dt><dd>{index(metrics.agentIndex)}</dd></div>
            <div><dt>GPQA</dt><dd>{metrics.gpqaPercent === null ? "—" : `${metrics.gpqaPercent.toFixed(1)}%`}</dd></div>
            <div><dt>Context window</dt><dd>{metrics.contextTokens === null ? "—" : `${metrics.contextTokens.toLocaleString("en-US")} tokens`}</dd></div>
            <div><dt>Output speed (API)</dt><dd>{metrics.outputCharactersPerSecond === null ? "—" : `${metrics.outputCharactersPerSecond.toFixed(0)} characters/s`}</dd></div>
            <div><dt>API input / 1M tokens</dt><dd>{metrics.apiInputUsdPerMillion === null ? "—" : `$${metrics.apiInputUsdPerMillion.toFixed(2)} USD`}</dd></div>
            <div><dt>API output / 1M tokens</dt><dd>{metrics.apiOutputUsdPerMillion === null ? "—" : `$${metrics.apiOutputUsdPerMillion.toFixed(2)} USD`}</dd></div>
          </dl>
          <p className="factory-model-benchmark-note">Reasoning, Coding, and Agent are LLM Stats category indexes, not percentages.
            Missing values are not zero. API speed and prices vary by provider and are not your subscription cost or this runtime’s measured performance.</p>
          <p className="factory-model-benchmark-note">{metrics.sourceLabel} · checked {metrics.checkedAt.slice(0, 10)}. <span>{metrics.sourceUrl}</span></p>
        </>}
      {benchmark !== undefined && <p className="factory-model-benchmark-note">{benchmark.sourceLabel}. {benchmark.methodology} <span>{benchmark.sourceUrl}</span></p>}
    </SelectionSheet>}
  </>;
}
