/** Static provider-model benchmark and metric lookup contracts. */

import assert from "node:assert/strict";
import { providerModelBenchmark } from "../../../dist/application/provider-model-benchmarks.js";
import { providerModelMetrics } from "../../../dist/application/provider-model-metrics.js";
import { PROVIDER_MODEL_CATALOG } from "../../../dist/domain/provider-model-preferences.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact dated values, explicit aliases, defensive copies and absence for unknown model identifiers. */
export async function verifyContract() {
  await assertContractCase("P10UX-31/UI-157: exact dated reference scores retain their units and missing values", () => {
    assert.equal(providerModelBenchmark("claude-fable-5").scorePercent, 95);
    assert.equal(providerModelBenchmark("mai-code-1.1-flash").scorePercent, 72.6);
    assert.equal(providerModelBenchmark("mai-code-1-flash").scorePercent, 71.6);
    assert.equal(providerModelBenchmark("gpt-6-astra"), undefined);
    assert.equal(providerModelMetrics("gpt-6-astra").reasoningIndex, 58.66);
    assert.equal(providerModelMetrics("gpt-6-astra").gpqaPercent, 96);
    assert.equal(providerModelMetrics("gpt-6-astra").outputCharactersPerSecond, 113.73605446045606);
    assert.equal(providerModelMetrics("gpt-5-mini").codingIndex, null);
    for (const id of new Set(Object.values(PROVIDER_MODEL_CATALOG).flat())) {
      const benchmark = providerModelBenchmark(id);
      const metrics = providerModelMetrics(id);
      if (benchmark !== undefined) {
        assert.equal(benchmark.variant, "verified");
        assert.equal(benchmark.sourceUrl, "https://llm-stats.com/benchmarks/swe-bench-verified");
        assert.match(benchmark.sourceLabel, /self-reported/);
        assert.ok(benchmark.scorePercent >= 0 && benchmark.scorePercent <= 100);
      }
      if (metrics !== undefined) {
        assert.equal(metrics.sourceUrl, "https://llm-stats.com/");
        assert.equal(metrics.checkedAt, "2026-09-07T00:00:00.000Z");
      }
    }
  });

  await assertContractCase("P10UX-31/FR-RUNTIME-006: aliases are explicit and never infer local, newer or default results", () => {
    assert.deepEqual(providerModelBenchmark("claude-haiku-4.5"), providerModelBenchmark("claude-haiku-4-5"));
    assert.deepEqual(providerModelMetrics("moonshotai/kimi-k3"), providerModelMetrics("kimi-k3"));
    for (const id of ["", "auto", "qwen3-coder-plus", "qwen3-coder-flash", "gpt-5.3-codex-spark", "kimi-k3:Q4_K_M", "orchestra-qwen3.8:27b-32k", "constructor", "__proto__"]) {
      assert.equal(providerModelBenchmark(id), undefined);
      assert.equal(providerModelMetrics(id), undefined);
    }
    const reference = providerModelBenchmark("claude-sonnet-5");
    reference.scorePercent = 0;
    assert.equal(providerModelBenchmark("claude-sonnet-5").scorePercent, 85.2);
    const metrics = providerModelMetrics("gpt-6-astra");
    metrics.codingIndex = 0;
    assert.equal(providerModelMetrics("gpt-6-astra").codingIndex, 49.03);
  });
}
