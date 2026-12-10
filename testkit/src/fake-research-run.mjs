/**
 * Deterministic research run fixtures (ADR-354): a source research journal with read, snippet-only
 * and failed sources and a coverage checklist, and an experiment journal with a baseline, an
 * improvement, a result inside the tolerance, a crash and a new evaluator series.
 */

/** Specifications and steps for domain, service, tool and view tests. A run's first entry is its start (step 1), so the first recorded step is step 2. */
export class FakeResearchRunFactory {
  /** A run's specification as a Task's execution contract carries it. */
  specification(overrides = {}) {
    return { method: "sources", objective: "Which caching strategy fits a read-heavy API with strict freshness needs?", maxMinutes: 60, maxAttempts: 20,
      ...structuredClone(overrides) };
  }

  /** A source research journal: brief, checklist, findings with their sources, and the stopping note. */
  sourcesSteps() {
    return [
      { kind: "brief", question: "Which cache invalidation strategy keeps reads under 50 ms while serving data at most 5 seconds stale?",
        successCriteria: ["Compare write-through, write-behind and TTL-based invalidation", "Name the failure mode of each"],
        freshness: "Sources from 2022 or later" },
      { kind: "question", id: "write-through", text: "Does write-through meet the staleness bound?", status: "open" },
      { kind: "question", id: "ttl", text: "What staleness does TTL-only invalidation allow?", status: "open" },
      { kind: "finding", claim: "Write-through keeps the cache consistent on every write, at the cost of write latency.", standing: "source",
        sources: [{ title: "Caching patterns", ref: "https://example.org/caching-patterns", locator: "Write-through", inspection: "read" }],
        questions: ["write-through"], confidence: "high" },
      { kind: "finding", claim: "A TTL bounds staleness only to the TTL itself, so a 5 second bound needs a TTL of at most 5 seconds.", standing: "inference",
        sources: [{ title: "Cache TTL guide", ref: "https://example.org/ttl", inspection: "snippet" },
          { title: "Vendor benchmark", ref: "https://example.org/benchmark", inspection: "failed" }],
        limitations: "The guide was only seen as a search result and the benchmark failed to load.", questions: ["ttl"] },
      { kind: "question", id: "write-through", text: "Does write-through meet the staleness bound?", status: "supported", findings: [5] },
      { kind: "question", id: "ttl", text: "What staleness does TTL-only invalidation allow?", status: "unresolved", findings: [6] },
      { kind: "note", noteKind: "stopping", text: "The remaining question needs a benchmark this run cannot load; stopping with the checklist as it stands.", basedOn: [8] },
    ];
  }

  /** An experiment journal: brief, evaluator, baseline, an improvement, a result inside the tolerance, a crash, then a new evaluator. */
  experimentSteps() {
    return [
      { kind: "brief", question: "Can the parser's throughput rise by 10% without changing its output?", successCriteria: ["Throughput up 10% on the corpus", "Output identical"] },
      { kind: "evaluator", metric: "throughput", direction: "higher", units: "MB/s", command: "npm run bench -- --corpus fixtures/corpus", evaluatorVersion: "bench@1 corpus@3f2a",
        environment: "Node 22, one core", attemptMinutes: 10, constraints: ["Output identical to the baseline"], repeats: 3, tolerance: 0.5 },
      { kind: "attempt", role: "baseline", hypothesis: "The current parser", revision: "a1b2c3d" },
      { kind: "result", attempt: 4, outcome: "valid", values: [40, 41, 42], artifacts: ["bench/baseline.json"] },
      { kind: "attempt", role: "candidate", hypothesis: "Reuse the token buffer between lines", revision: "b2c3d4e", parent: 4 },
      { kind: "result", attempt: 6, outcome: "valid", values: [45, 46, 47], artifacts: ["bench/buffer.json"] },
      { kind: "attempt", role: "candidate", hypothesis: "Inline the whitespace check", revision: "c3d4e5f", parent: 6 },
      { kind: "result", attempt: 8, outcome: "valid", values: [46, 46, 46.2], artifacts: ["bench/inline.json"], notes: "Within the noise." },
      { kind: "attempt", role: "candidate", hypothesis: "Parse lines in parallel", revision: "d4e5f6a", parent: 6 },
      { kind: "result", attempt: 10, outcome: "crashed", notes: "Out of memory on the largest file." },
      { kind: "note", noteKind: "rejected", text: "Parallel parsing needs a streaming design first.", basedOn: [11] },
      { kind: "evaluator", metric: "throughput", direction: "higher", units: "MB/s", command: "npm run bench -- --corpus fixtures/corpus-large", evaluatorVersion: "bench@1 corpus@9c1d",
        attemptMinutes: 15, repeats: 3, tolerance: 0.5 },
    ];
  }
}
