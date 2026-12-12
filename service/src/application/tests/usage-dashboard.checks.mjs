/** REQ-1/FR-COST-003: provider usage telemetry normalization, persistence and dashboard aggregation contracts. */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";
import {
  normalizeOllamaUsage,
  normalizeOpenRouterUsage,
  normalizeUsageEvent,
} from "../../../dist/domain/usage-telemetry.js";
import { buildUsageDashboard, usageAttributionTasks, usageRangeSince } from "../../../dist/application/usage-dashboard-projection.js";
import { projectReviewSpend } from "../../../dist/application/phase-forecast.js";
import { projectWorkPlan } from "../../../dist/application/work-plan-projection.js";
import { ProjectBudgetService } from "../../../dist/application/project-budget.js";
import { SqliteEventStore } from "../../../dist/infrastructure/index.js";
import { UsageTelemetryService } from "../../../dist/application/usage-telemetry-service.js";
import { OpenRouterUsageClient, normalizeOpenRouterKeyUsage } from "../../../dist/infrastructure/runtime/index.js";
import { readProviderAccounts, usageDashboardTaskTitles } from "../../../dist/composition/sidecar/runtime.js";
import { SqliteUsageTelemetryStore } from "../../../dist/infrastructure/usage-telemetry/sqlite-usage-telemetry-store.js";
import { weightedUsageTokens } from "../../../dist/domain/index.js";
import { DatabaseSync } from "node:sqlite";

/** Verify OpenRouter provider-reported cost wins, catalog pricing is labeled as an estimate, and unknown stays unknown. */
export async function verifyOpenRouterNormalization() {
  await assertContractCase("REQ-1: OpenRouter uses provider-reported cost, then a labeled estimate, then unknown", () => {
    const reported = normalizeOpenRouterUsage({
      prompt_tokens: 1000,
      completion_tokens: 500,
      total_tokens: 1500,
      cost: 0.0123,
    });
    assert.equal(reported.inputTokens, 1000);
    assert.equal(reported.outputTokens, 500);
    assert.equal(reported.totalTokens, 1500);
    assert.equal(reported.costProvenance, "providerReported");
    assert.equal(reported.costUsd, "0.012300");

    const estimated = normalizeOpenRouterUsage(
      { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
      { inputUsdPerMillion: 2, outputUsdPerMillion: 4 },
    );
    assert.equal(estimated.costProvenance, "estimated");
    assert.equal(estimated.costUsd, "6.000000");

    const unknown = normalizeOpenRouterUsage({ prompt_tokens: 10, completion_tokens: 5 });
    assert.equal(unknown.costProvenance, "unknown");
    assert.equal(unknown.costUsd, null);
  });
}

/** Verify Ollama prompt/eval counts and nanosecond durations normalize, with an explicit $0 local API spend. */
export async function verifyOllamaNormalization() {
  await assertContractCase("REQ-1: Ollama normalizes prompt/eval tokens and durations with $0 local spend", () => {
    const usage = normalizeOllamaUsage({
      prompt_eval_count: 42,
      eval_count: 8,
      total_duration: 1_500_000_000,
      load_duration: 250_000_000,
      prompt_eval_duration: 500_000_000,
      eval_duration: 750_000_000,
    });
    assert.equal(usage.inputTokens, 42);
    assert.equal(usage.outputTokens, 8);
    assert.equal(usage.totalTokens, 50);
    assert.equal(usage.costProvenance, "localZero");
    assert.equal(usage.costUsd, "0.000000");
    assert.equal(usage.totalDurationMs, 1500);
    assert.equal(usage.loadDurationMs, 250);
    assert.equal(usage.promptEvalDurationMs, 500);
    assert.equal(usage.evalDurationMs, 750);
  });
}

/** Verify the event normalizer keeps Ollama at $0 and OpenRouter unknown when no cost is reported. */
export async function verifyUsageEventNormalization() {
  await assertContractCase("REQ-1: UsageReported normalization preserves provenance", () => {
    const ollama = normalizeUsageEvent("ollama", {
      inputTokens: 5,
      outputTokens: 3,
      cacheReadTokens: null,
      totalDurationMs: 100,
    });
    assert.equal(ollama.costProvenance, "localZero");
    assert.equal(ollama.costUsd, "0.000000");

    const openrouter = normalizeUsageEvent("openrouter", {
      inputTokens: 5,
      outputTokens: 3,
      cacheReadTokens: null,
    });
    assert.equal(openrouter.costProvenance, "unknown");
    assert.equal(openrouter.costUsd, null);
  });
}

/** Verify the SQLite store persists and reads measurements, and the dashboard aggregates both providers. */
export async function verifyUsagePersistenceAndAggregation() {
  await assertContractCase("REQ-1: usage telemetry persists and aggregates for both providers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-usage-"));
    const store = new SqliteUsageTelemetryStore(join(directory, "orchestra.db"));
    try {
      const now = Date.now();
      const measuredAt = new Date(now - 60_000).toISOString();
      const base = {
        tenantId: "local",
        projectId: "project:one",
        taskId: null,
        attemptId: null,
        cacheReadTokens: null,
        totalDurationMs: null,
        loadDurationMs: null,
        promptEvalDurationMs: null,
        evalDurationMs: null,
        measuredAt,
        recordedAt: measuredAt,
      };
      store.append({
        ...base,
        id: "usage:openrouter:1",
        provider: "openrouter",
        model: "openai/gpt-4o",
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        costUsd: "0.012300",
        costProvenance: "providerReported",
        source: "provider_final",
      });
      store.append({
        ...base,
        id: "usage:ollama:1",
        provider: "ollama",
        model: "llama3.2",
        inputTokens: 42,
        outputTokens: 8,
        totalTokens: 50,
        costUsd: "0.000000",
        costProvenance: "localZero",
        source: "provider_final",
      });
      // A repeated id is an idempotent no-op.
      store.append({
        ...base,
        id: "usage:ollama:1",
        provider: "ollama",
        model: "llama3.2",
        inputTokens: 42,
        outputTokens: 8,
        totalTokens: 50,
        costUsd: "0.000000",
        costProvenance: "localZero",
        source: "provider_final",
      });

      const records = await store.read({ tenantId: "local", projectId: "project:one" });
      assert.equal(records.length, 2);

      const dashboard = await buildUsageDashboard({
        records,
        range: "24h",
        now,
        metadata: {
          async lookup(provider) {
            if (provider !== "openrouter") return undefined;
            return {
              pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 4, source: "openrouter.ai/api/v1/models", updatedAt: measuredAt },
              contextLength: 128000,
              capabilities: ["tools"],
              source: "openrouter.ai/api/v1/models",
              updatedAt: measuredAt,
            };
          },
        },
      });
      assert.equal(dashboard.summary.requestCount, 2);
      assert.equal(dashboard.summary.totalTokens, 1550);
      assert.equal(dashboard.summary.costUsd, "0.012300");
      assert.equal(dashboard.summary.costProvenance, "providerReported");
      assert.equal(dashboard.summary.localZeroCostRequestCount, 1);
      assert.equal(dashboard.providers.length, 2);
      const ollama = dashboard.providers.find(({ provider }) => provider === "ollama");
      assert.equal(ollama.costProvenance, "localZero");
      assert.equal(ollama.costUsd, "0.000000");
      const openrouterModel = dashboard.models.find(({ provider }) => provider === "openrouter");
      assert.equal(openrouterModel.contextLength, 128000);
      assert.equal(openrouterModel.metadataSource, "openrouter.ai/api/v1/models");
      assert.equal(openrouterModel.pricing.inputUsdPerMillion, 2);
      // ADR-347: every hour of the range appears; only the measured one has requests.
      assert.equal(dashboard.trends.length, 25);
      assert.equal(dashboard.trends.filter(({ requestCount }) => requestCount > 0).length, 1);

      const codexSource = records.find(({ provider }) => provider === "openrouter");
      assert.ok(codexSource);
      const codexDashboard = await buildUsageDashboard({
        records: [{ ...codexSource, id: "usage:codex:1", provider: "codex", model: "gpt-6" }],
        range: "24h",
        now,
        metadata: { async lookup() { return undefined; } },
      });
      assert.equal(codexDashboard.providers.length, 1);
      assert.equal(codexDashboard.providers[0].provider, "codex");
      assert.equal(codexDashboard.providers[0].totalTokens, 1500);
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

/** Verify range bounds and that an unknown-cost request makes the aggregate provenance unknown. */
export async function verifyUsageRangeAndUnknownProvenance() {
  await assertContractCase("REQ-1: range bounds and unknown provenance are explicit", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    assert.equal(usageRangeSince("all", now), undefined);
    assert.equal(usageRangeSince("24h", now), "2026-09-19T12:00:00.000Z");
    assert.equal(usageRangeSince("7d", now), "2026-09-13T12:00:00.000Z");
    assert.equal(usageRangeSince("30d", now), "2026-08-21T12:00:00.000Z");

    const dashboard = await buildUsageDashboard({
      records: [{
        id: "usage:openrouter:unknown",
        tenantId: "local",
        projectId: "project:one",
        taskId: null,
        attemptId: null,
        provider: "openrouter",
        model: "unknown/model",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: null,
        totalTokens: 15,
        costUsd: null,
        costProvenance: "unknown",
        totalDurationMs: null,
        loadDurationMs: null,
        promptEvalDurationMs: null,
        evalDurationMs: null,
        source: "provider_final",
        measuredAt: new Date(now).toISOString(),
        recordedAt: new Date(now).toISOString(),
      }],
      range: "24h",
      now,
      metadata: { async lookup() { return undefined; } },
    });
    assert.equal(dashboard.summary.costUsd, null);
    assert.equal(dashboard.summary.costProvenance, "unknown");
    assert.equal(dashboard.summary.unknownCostRequestCount, 1);
    assert.equal(dashboard.models[0].pricing, null);
    assert.equal(dashboard.models[0].contextLength, null);
  });
}

/** Verify account usage maps to the documented OpenRouter key fields and stays behind the adapter lease. */
export async function verifyProviderAccountUsage() {
  await assertContractCase("REQ-1: OpenRouter account usage is normalized by range and Ollama is explicitly local", async () => {
    const keyResponse = { data: { usage: 8, usage_daily: 1.25, usage_weekly: 4.5, usage_monthly: 7, limit: 10, limit_remaining: 2, limit_reset: "daily" } };
    assert.equal(normalizeOpenRouterKeyUsage(keyResponse, "24h", "2026-09-20T12:00:00.000Z").usageUsd, "1.250000");
    assert.equal(normalizeOpenRouterKeyUsage(keyResponse, "all", "2026-09-20T12:00:00.000Z").usageUsd, "8.000000");
    assert.throws(() => normalizeOpenRouterKeyUsage({ data: { usage_daily: "not-a-number" } }, "24h", "2026-09-20T12:00:00.000Z"), /OPENROUTER_USAGE_RESPONSE_INVALID/);

    let launchInput;
    let closed = 0;
    const client = new OpenRouterUsageClient({
      launcher: {
        async launch(input) {
          launchInput = input;
          return { processId: 7, baseUrl: "http://127.0.0.1:4545/v1", routeToken: "route-token", async close() { closed += 1; } };
        },
      },
      fetch: async (url, init) => {
        assert.equal(new URL(url).pathname, "/v1/key");
        assert.equal(init.headers.Authorization, "Bearer route-token");
        return Response.json(keyResponse);
      },
      now: () => "2026-09-20T12:00:00.000Z",
    });
    const snapshot = await client.read({
      credential: { providerProfileId: "profile:openrouter", credentialRef: "credential:opaque", vaultVersion: 3, profileRevision: 4 },
      authority: { tenantId: "local", projectId: "project:one", runId: "run:usage", attemptId: "attempt:usage", operationId: "operation:usage", dispatchFence: "fence:usage" },
      range: "30d",
    });
    assert.equal(snapshot.usageUsd, "7.000000");
    assert.equal(launchInput.purpose, "usage");
    assert.equal(launchInput.modelId, "usage");
    assert.equal(launchInput.credential.credentialRef, "credential:opaque");
    assert.equal(closed, 1);

    const missingAndOllamaUnavailable = await readProviderAccounts({
      request: { tenantId: "local", projectId: "project:one", range: "24h" },
      registry: { projects: [{ id: "project:one", team: { manager: { id: "manager", name: "Manager", role: "manager", color: "blue", runtimeKind: "openrouter-api", providerProfileId: "profile:missing" }, consultants: [{ id: "local", name: "Local", role: "consultant", color: "green", runtimeKind: "ollama-local" }] } }] },
      records: [],
      accountService: { async executionCredentialBinding() { return undefined; } },
      now: "2026-09-20T12:00:00.000Z",
    });
    assert.equal(missingAndOllamaUnavailable.find(({ provider }) => provider === "openrouter").status, "notConfigured");
    assert.equal(missingAndOllamaUnavailable.find(({ provider }) => provider === "ollama").status, "unavailable");
    assert.match(missingAndOllamaUnavailable.find(({ provider }) => provider === "ollama").detail, /no account-wide usage endpoint/i);
  });
}

/** Run every usage telemetry and dashboard contract case. */
/** ADR-256: existing databases gain turn and cache-write columns in place; every adapter is a known provider. */
export async function verifyTurnUsageRecords() {
  await assertContractCase("P10TOKENS-01/ADR-256: turn usage persists per Task on an upgraded database", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-usage-upgrade-"));
    const path = join(directory, "orchestra.db");
    try {
      // A database written before ADR-256: the original columns only.
      const legacy = new DatabaseSync(path);
      legacy.exec(`CREATE TABLE usage_telemetry (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, project_id TEXT NOT NULL,
        task_id TEXT, attempt_id TEXT, provider TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
        cache_read_tokens INTEGER, total_tokens INTEGER, cost_usd TEXT, cost_provenance TEXT NOT NULL, total_duration_ms INTEGER,
        load_duration_ms INTEGER, prompt_eval_duration_ms INTEGER, eval_duration_ms INTEGER, source TEXT NOT NULL,
        measured_at TEXT NOT NULL, recorded_at TEXT NOT NULL)`);
      legacy.prepare(`INSERT INTO usage_telemetry VALUES ('usage:old', 'local', 'project:one', 'task:one', NULL, 'openrouter', 'm',
        100, 10, NULL, 110, NULL, 'unknown', NULL, NULL, NULL, NULL, 'provider_final', '2026-09-20T00:00:00.000Z', '2026-09-20T00:00:00.000Z')`).run();
      legacy.close();
      const store = new SqliteUsageTelemetryStore(path);
      try {
        const measurement = normalizeUsageEvent("codex", { inputTokens: 200, outputTokens: 40, cacheReadTokens: 9_000, cacheWriteTokens: 60, reasoningTokens: 15 });
        assert.equal(measurement.totalTokens, 9_300, "the total is every processed token, cached included");
        store.append({ id: "usage:new", tenantId: "local", projectId: "project:one", taskId: "task:one", attemptId: "attempt:one",
          turnId: "request:turn-1", provider: "codex", model: "gpt-6", ...measurement,
          measuredAt: "2026-09-22T00:00:00.000Z", recordedAt: "2026-09-22T00:00:00.000Z" });
        const records = await store.readTask({ tenantId: "local", projectId: "project:one", taskId: "task:one" });
        assert.deepEqual(records.map(({ id }) => id), ["usage:old", "usage:new"]);
        assert.equal(records[0].turnId, null, "earlier rows keep null for fields they never had");
        assert.equal(records[0].cacheWriteTokens, null);
        assert.deepEqual([records[1].turnId, records[1].provider, records[1].cacheWriteTokens, records[1].reasoningTokens],
          ["request:turn-1", "codex", 60, 15]);
        assert.equal(weightedUsageTokens(records[1]), 200 + 40 + 60 + 900, "cache reads count at a tenth");
        assert.deepEqual(await store.readTask({ tenantId: "local", projectId: "project:one", taskId: "task:two" }), []);
        assert.throws(() => store.append({ ...records[1], id: "usage:bad", provider: "unknown-agent" }), /USAGE_TELEMETRY_PROVIDER_INVALID/);
      } finally {
        store.close();
      }
      // Reopening an upgraded database is a no-op migration.
      new SqliteUsageTelemetryStore(path).close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}

/** A content-free measurement for the dashboard cases. */
function measurement(id, overrides) {
  return {
    id, tenantId: "local", projectId: "project:one", taskId: null, attemptId: null, provider: "claude", model: "claude-model",
    inputTokens: 100, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 50, reasoningTokens: 10, totalTokens: 1_000,
    costUsd: "0.010000", costProvenance: "providerReported", totalDurationMs: null, loadDurationMs: null,
    promptEvalDurationMs: null, evalDurationMs: null, source: "provider_final",
    measuredAt: "2026-09-20T10:30:00.000Z", recordedAt: "2026-09-20T10:30:00.000Z", ...overrides,
  };
}

/** ADR-347: the token mix, shares, every interval of the range, the comparison and who spent the tokens. */
export async function verifyUsageDashboardInsights() {
  await assertContractCase("ADR-347: the dashboard carries the token mix, shares and cache reuse", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    const dashboard = await buildUsageDashboard({
      records: [
        measurement("a"),
        measurement("b", { provider: "codex", model: "gpt-6", inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0,
          reasoningTokens: null, totalTokens: 400, costUsd: null, costProvenance: "unknown" }),
        measurement("c", { inputTokens: 100, outputTokens: 50, cacheReadTokens: 400, cacheWriteTokens: null, totalTokens: 550 }),
      ],
      range: "24h", now, metadata: { async lookup() { return undefined; } },
    });
    const { summary } = dashboard;
    assert.deepEqual([summary.inputTokens, summary.outputTokens, summary.cacheReadTokens, summary.cacheWriteTokens, summary.reasoningTokens, summary.totalTokens],
      [500, 200, 1_200, 50, 20, 1_950], "absent counts add nothing");
    assert.equal(summary.cacheReadShare, 0.6857, "1,200 cache reads of 1,750 input tokens");
    assert.deepEqual(dashboard.providers.map(({ provider, tokenShare }) => [provider, tokenShare]), [["claude", 0.7949], ["codex", 0.2051]]);
    assert.deepEqual(dashboard.models.map(({ model, tokenShare, cacheReadTokens }) => [model, tokenShare, cacheReadTokens]),
      [["claude-model", 0.7949, 1_200], ["gpt-6", 0.2051, 0]]);
    const busy = dashboard.trends.find(({ requestCount }) => requestCount > 0);
    assert.deepEqual([busy.bucketStart, busy.cacheReadTokens, busy.cacheWriteTokens, busy.totalTokens], ["2026-09-20T10:00:00.000Z", 1_200, 50, 1_950]);
    const idle = await buildUsageDashboard({ records: [measurement("d", { inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: 50 })],
      range: "24h", now, metadata: { async lookup() { return undefined; } } });
    assert.equal(idle.summary.cacheReadShare, null, "no input means no cache share, never a guessed zero");
  });

  await assertContractCase("ADR-347: trends hold every interval of the range, quiet ones at zero, and at most 400", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    const metadata = { async lookup() { return undefined; } };
    const week = await buildUsageDashboard({ records: [measurement("a", { measuredAt: "2026-09-15T09:00:00.000Z" }),
      measurement("b", { measuredAt: "2026-09-20T09:00:00.000Z" })], range: "7d", now, metadata });
    assert.deepEqual(week.trends.map(({ bucketStart }) => bucketStart.slice(0, 10)),
      ["2026-09-13", "2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18", "2026-09-19", "2026-09-20"]);
    assert.deepEqual(week.trends.map(({ requestCount }) => requestCount), [0, 0, 1, 0, 0, 0, 0, 1]);
    assert.deepEqual([week.trends[0].totalTokens, week.trends[0].costUsd], [0, null], "a quiet day has no requests and no spend figure");
    const empty = await buildUsageDashboard({ records: [], range: "30d", now, metadata });
    assert.equal(empty.trends.length, 31);
    assert.deepEqual((await buildUsageDashboard({ records: [], range: "all", now, metadata })).trends, []);
    const all = await buildUsageDashboard({ records: [measurement("old", { measuredAt: "2024-01-01T00:00:00.000Z" }),
      measurement("new", { measuredAt: "2026-09-18T08:00:00.000Z" })], range: "all", now, metadata });
    assert.equal(all.trends.length, 400, "all time keeps the latest 400 days");
    assert.equal(all.trends.at(-1).bucketStart, "2026-09-20T00:00:00.000Z");
    assert.equal(all.summary.requestCount, 2, "older days stay in the totals");
    const recent = await buildUsageDashboard({ records: [measurement("x", { measuredAt: "2026-09-18T08:00:00.000Z" })], range: "all", now, metadata });
    assert.deepEqual(recent.trends.map(({ bucketStart }) => bucketStart.slice(0, 10)), ["2026-09-18", "2026-09-19", "2026-09-20"]);
  });

  await assertContractCase("ADR-347: the range is compared with the period before it", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    const metadata = { async lookup() { return undefined; } };
    const records = [measurement("a"), measurement("b"), measurement("c", { costUsd: "0.020000" })];
    const previousRecords = [measurement("p1", { measuredAt: "2026-09-19T01:00:00.000Z" }), measurement("p2", { measuredAt: "2026-09-19T02:00:00.000Z", totalTokens: 1_000 })];
    const dashboard = await buildUsageDashboard({ records, previousRecords, range: "24h", now, metadata });
    assert.deepEqual(dashboard.comparison, {
      since: "2026-09-18T12:00:00.000Z", until: "2026-09-19T12:00:00.000Z",
      requestCount: 2, totalTokens: 2_000, costUsd: "0.020000", costProvenance: "providerReported",
      requestCountChange: 0.5, totalTokensChange: 0.5, costChange: 1,
    });
    const fresh = await buildUsageDashboard({ records, previousRecords: [], range: "24h", now, metadata });
    assert.deepEqual([fresh.comparison.requestCountChange, fresh.comparison.totalTokensChange, fresh.comparison.costChange], [null, null, null],
      "nothing before the range means no change, never an infinite one");
    const unpriced = await buildUsageDashboard({ records, range: "24h", now, metadata,
      previousRecords: [measurement("p", { measuredAt: "2026-09-19T01:00:00.000Z", costUsd: null, costProvenance: "unknown" })] });
    assert.deepEqual([unpriced.comparison.costUsd, unpriced.comparison.costChange, unpriced.comparison.totalTokensChange], [null, null, 2]);
    assert.equal((await buildUsageDashboard({ records, previousRecords, range: "all", now, metadata })).comparison, undefined);
    assert.equal((await buildUsageDashboard({ records, range: "24h", now, metadata })).comparison, undefined);
  });

  await assertContractCase("ADR-347: the work breakdown names the Agent, consultations and the busiest Tasks", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    const metadata = { async lookup() { return undefined; } };
    const tasks = Array.from({ length: 10 }, (_, index) => measurement(`t${index}`, { taskId: `task-${index}`, totalTokens: 1_000 + index * 100 }));
    const records = [
      ...tasks,
      measurement("agent-1", { taskId: "manager:lead", totalTokens: 5_000 }),
      measurement("agent-2", { taskId: "manager:previous", totalTokens: 1_000 }),
      measurement("consult", { taskId: "consultation:c1", totalTokens: 500, costUsd: null, costProvenance: "unknown" }),
      measurement("loose", { totalTokens: 150 }),
      measurement("blank", { taskId: "", totalTokens: 50 }),
    ];
    const asked = [];
    const dashboard = await buildUsageDashboard({ records, range: "24h", now, metadata, taskTitles: async (taskIds) => {
      asked.push(...taskIds);
      return new Map([["task-9", `  ${"Build the login page ".repeat(12)}  `], ["task-8", "Write tests"], ["task-0", "never asked"]]);
    } });
    assert.deepEqual(asked, ["task-9", "task-8", "task-7", "task-6", "task-5", "task-4", "task-3", "task-2"], "only the eight busiest Tasks are looked up");
    assert.deepEqual(dashboard.work.map(({ kind, taskId, totalTokens }) => [kind, taskId ?? null, totalTokens]), [
      ["agent", null, 6_000], ["task", "task-9", 1_900], ["task", "task-8", 1_800], ["task", "task-7", 1_700], ["task", "task-6", 1_600],
      ["task", "task-5", 1_500], ["task", "task-4", 1_400], ["task", "task-3", 1_300], ["task", "task-2", 1_200],
      ["consultations", null, 500], ["unattributed", null, 200], ["otherTasks", null, 2_100],
    ]);
    const [agent, busiest, second] = dashboard.work;
    assert.equal(agent.requestCount, 2, "every Agent session counts as the Agent");
    assert.equal(busiest.title.length, 160, "titles are trimmed and bounded");
    assert.equal(busiest.title.startsWith("Build the login page"), true);
    assert.equal(second.title, "Write tests");
    assert.equal(dashboard.work.find(({ taskId }) => taskId === "task-7").title, undefined, "a Task that could not be read stays unnamed");
    assert.deepEqual(dashboard.work.at(-1), { kind: "otherTasks", requestCount: 2, totalTokens: 2_100, costUsd: "0.020000",
      costProvenance: "providerReported", tokenShare: 0.0991, taskCount: 2 });
    assert.equal(dashboard.work.find(({ kind }) => kind === "consultations").costProvenance, "unknown");
    const unreadable = await buildUsageDashboard({ records: tasks.slice(0, 1), range: "24h", now, metadata,
      taskTitles: async () => { throw new Error("unreadable"); } });
    assert.deepEqual(unreadable.work.map(({ kind, title }) => [kind, title]), [["task", undefined]], "a failed title read still lists the Task");
  });

  await assertContractCase("ADR-347: the sidecar names Tasks of this project from their Work title", async () => {
    const states = new Map([
      ["task-1", { projectId: "project:one", titleRef: "title:Build the login page" }],
      ["task-2", { projectId: "project:other", titleRef: "title:Someone else's Task" }],
    ]);
    const titles = usageDashboardTaskTitles("project:one", async (taskId) => {
      if (taskId === "task-3") throw new Error("unreadable");
      return states.get(taskId);
    });
    assert.deepEqual([...(await titles(["task-1", "task-2", "task-3", "task-4"])).entries()], [["task-1", "Build the login page"]],
      "another project's Task, an unreadable one and a missing one stay unnamed");
  });
}

/** ADR-352: a plan with its phases' approvals; Phase 0 is planning. */
function spendPlan({ stages, activeStageId, review }) {
  return {
    aggregateId: "plan-1", tenantId: "local", projectId: "project:one", version: 7, goal: "Ship the game", guardrails: [],
    stages: stages.map(({ id, title, tasks = [], completedAt }) => ({ id, title, goal: "", doneWhen: [], gate: "human", roundLimit: 3,
      tasks: tasks.map(([taskId, owner]) => ({ id: taskId, title: taskId, owner, doneWhen: "", after: [] })),
      ...(completedAt === undefined ? {} : { completion: { at: completedAt, by: "human", summary: "", artifacts: [] } }) })),
    ...(activeStageId === undefined ? {} : { activeStageId }),
    roundsSince: "2026-09-01T00:00:00.000Z",
    ...(review === undefined ? {} : { review: { stageId: review, summary: "Ready", criteria: [], artifacts: [], submittedAt: "2026-09-08T00:00:00.000Z",
      submittedBy: "agent-lead", approvalId: "approval-1" } }),
    decisions: [], createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
  };
}

/** ADR-352: spend by phase and by profile, and the forecast on a phase review. */
export async function verifySpendByPhaseAndProfile() {
  const now = Date.parse("2026-09-10T00:00:00.000Z");
  const metadata = { async lookup() { return undefined; } };
  const plan = spendPlan({
    stages: [
      { id: "phase-0", title: "Planning", tasks: [["cast", "agent"]], completedAt: "2026-09-02T00:00:00.000Z" },
      { id: "prototype", title: "Prototype", tasks: [["proto-a", "team"], ["pick", "you"]], completedAt: "2026-09-05T00:00:00.000Z" },
      { id: "levels", title: "Levels", tasks: [["level-1", "team"], ["level-2", "agent"]] },
      { id: "polish", title: "Polish", tasks: [["sound", "team"]] },
    ],
    activeStageId: "levels",
  });

  await assertContractCase("ADR-352: a phase counts its Tasks and the Agent's turns while it was current; the rest falls outside the plan", async () => {
    const records = [
      measurement("before-plan", { taskId: "manager:lead", measuredAt: "2026-08-31T12:00:00.000Z", totalTokens: 100 }),
      measurement("planning", { taskId: "manager:lead", measuredAt: "2026-09-01T10:00:00.000Z", totalTokens: 300 }),
      measurement("proto-task", { taskId: "task-proto", measuredAt: "2026-09-03T10:00:00.000Z", totalTokens: 2_000, costUsd: "0.200000" }),
      measurement("proto-agent", { taskId: "manager:lead", measuredAt: "2026-09-04T10:00:00.000Z", totalTokens: 400 }),
      measurement("approval-instant", { taskId: "manager:lead", measuredAt: "2026-09-05T00:00:00.000Z", totalTokens: 50 }),
      measurement("moved", { taskId: "task-moved", measuredAt: "2026-09-03T11:00:00.000Z", totalTokens: 700, costUsd: null, costProvenance: "unknown" }),
      measurement("loose", { taskId: "task-loose", measuredAt: "2026-09-06T10:00:00.000Z", totalTokens: 250 }),
      measurement("removed-phase", { taskId: "task-removed", measuredAt: "2026-09-06T11:00:00.000Z", totalTokens: 150 }),
      measurement("consult", { taskId: "consultation:c1", measuredAt: "2026-09-06T12:00:00.000Z", totalTokens: 80 }),
      measurement("unknown-task", { taskId: "task-unrecorded", measuredAt: "2026-09-06T13:00:00.000Z", totalTokens: 20 }),
    ];
    const tasks = [
      { id: "task-proto", stageId: "prototype", planTaskId: "proto-a" },
      // Filed under Prototype for a planned task since moved to Levels: it counts where the plan shows it.
      { id: "task-moved", stageId: "prototype", planTaskId: "level-1" },
      { id: "task-loose" },
      { id: "task-removed", stageId: "cut-phase" },
    ];
    const dashboard = await buildUsageDashboard({ records, range: "all", now, metadata, attribution: { plan, tasks } });
    assert.deepEqual(dashboard.phases.map(({ kind, stageId, number, title, status, taskCount, agentRequestCount, requestCount, totalTokens }) =>
      [kind, stageId ?? null, number ?? null, title ?? null, status ?? null, taskCount, agentRequestCount, requestCount, totalTokens]), [
      ["phase", "phase-0", 0, "Planning", "done", 0, 1, 1, 300],
      ["phase", "prototype", 1, "Prototype", "done", 1, 1, 2, 2_400],
      ["phase", "levels", 2, "Levels", "active", 1, 1, 2, 750],
      ["outsidePlan", null, null, null, null, 3, 1, 5, 600],
    ], "phases in plan order with spend, the approval instant opening the next phase, then everything outside the plan");
    const levels = dashboard.phases.find(({ stageId }) => stageId === "levels");
    assert.deepEqual([levels.costUsd, levels.costProvenance, levels.tokenShare], ["0.010000", "unknown", 0.1852],
      "a phase with an unpriced request keeps its partial spend, labeled");
    assert.equal(dashboard.phases.some(({ stageId }) => stageId === "polish"), false, "a phase without spend in the range is left out");
    assert.equal((await buildUsageDashboard({ records, range: "all", now, metadata, attribution: { tasks } })).phases, undefined,
      "without a plan there is no phase view");
    assert.equal((await buildUsageDashboard({ records, range: "all", now, metadata })).profiles, undefined);
    const done = spendPlan({ stages: [{ id: "phase-0", title: "Planning", completedAt: "2026-09-02T00:00:00.000Z" }] });
    const after = await buildUsageDashboard({ records: [measurement("late", { taskId: "manager:lead", measuredAt: "2026-09-03T00:00:00.000Z" })],
      range: "all", now, metadata, attribution: { plan: done, tasks: [] } });
    assert.deepEqual(after.phases.map(({ kind }) => kind), ["outsidePlan"], "after the last phase the Agent's turns fall outside the plan");
  });

  await assertContractCase("ADR-352: a Task's tokens go to the profile whose subagent owned it then; the Agent, consultations and removed profiles have rows", async () => {
    const records = [
      measurement("builder-1", { taskId: "task-a", model: "gpt-6", measuredAt: "2026-09-03T10:00:00.000Z", totalTokens: 3_000 }),
      measurement("builder-2", { taskId: "task-a", model: "gpt-6-mini", measuredAt: "2026-09-03T11:00:00.000Z", totalTokens: 500 }),
      measurement("tester-1", { taskId: "task-a", model: "claude-model", measuredAt: "2026-09-04T10:00:00.000Z", totalTokens: 2_000 }),
      measurement("self-taken", { taskId: "task-b", measuredAt: "2026-09-04T11:00:00.000Z", totalTokens: 900 }),
      measurement("agent-turn", { taskId: "manager:agent-lead", measuredAt: "2026-09-04T12:00:00.000Z", totalTokens: 1_100 }),
      measurement("gone", { taskId: "task-c", measuredAt: "2026-09-04T13:00:00.000Z", totalTokens: 400 }),
      measurement("gone-too", { taskId: "task-e", measuredAt: "2026-09-04T13:30:00.000Z", totalTokens: 300 }),
      measurement("consult", { taskId: "consultation:c1", measuredAt: "2026-09-04T14:00:00.000Z", totalTokens: 200, costUsd: null, costProvenance: "unknown" }),
      measurement("unowned", { taskId: "task-d", measuredAt: "2026-09-04T15:00:00.000Z", totalTokens: 5_000 }),
      measurement("early", { taskId: "task-f", measuredAt: "2026-09-02T09:00:00.000Z", totalTokens: 60 }),
    ];
    const tasks = [
      { id: "task-a", owners: [{ ownerId: "builder.sub-aaaaaaaaaaaa", assignedAt: "2026-09-03T00:00:00.000Z" },
        { ownerId: "tester.sub-bbbbbbbbbbbb", assignedAt: "2026-09-04T00:00:00.000Z" }] },
      { id: "task-b", owners: [{ ownerId: "agent-lead", assignedAt: "2026-09-04T00:00:00.000Z" }] },
      { id: "task-c", owners: [{ ownerId: "gone.sub-cccccccccccc", assignedAt: "2026-09-04T00:00:00.000Z" }] },
      { id: "task-e", owners: [{ ownerId: "left", assignedAt: "2026-09-04T00:00:00.000Z" }] },
      { id: "task-d", owners: [] },
      // Measured before its first assignment: its first owner spent it.
      { id: "task-f", owners: [{ ownerId: "builder.sub-dddddddddddd", assignedAt: "2026-09-02T10:00:00.000Z" }] },
    ];
    const team = { managerId: "agent-lead", profiles: [{ id: "builder", name: "  Builder  " }, { id: "tester", name: "Tester" }, { id: "idle", name: "Idle" }] };
    const dashboard = await buildUsageDashboard({ records, range: "all", now, metadata, attribution: { tasks, team } });
    assert.deepEqual(dashboard.profiles.map(({ kind, profileId, name, profileCount, models, taskCount, requestCount, totalTokens }) =>
      [kind, profileId ?? null, name ?? null, profileCount ?? null, models, taskCount, requestCount, totalTokens]), [
      ["profile", "builder", "Builder", null, ["gpt-6", "gpt-6-mini", "claude-model"], 2, 3, 3_560],
      ["agent", null, null, null, ["claude-model"], 1, 2, 2_000],
      ["profile", "tester", "Tester", null, ["claude-model"], 1, 1, 2_000],
      ["removedProfiles", null, null, 2, ["claude-model"], 2, 2, 700],
      ["consultations", null, null, null, ["claude-model"], 0, 1, 200],
      ["unattributed", null, null, null, ["claude-model"], 1, 1, 5_000],
    ], "busiest first by tokens, a profile without spend left out, and measurements without an owner last");
    assert.equal(dashboard.profiles.find(({ kind }) => kind === "consultations").costProvenance, "unknown");
    assert.equal(dashboard.profiles.find(({ profileId }) => profileId === "builder").tokenShare, 0.2645);
  });

  await assertContractCase("ADR-352: recorded Tasks give their phase, planned task and owners from when", () => {
    const sources = [
      { state: { id: "task-1", assignments: [
        { generation: 2, owner: { kind: "agent", id: "tester.sub-bbbbbbbbbbbb" }, responsibilityAssignmentId: "r2", assignedAt: "2026-09-04T00:00:00.000Z", active: true },
        { generation: 1, owner: { kind: "agent", id: "builder.sub-aaaaaaaaaaaa" }, responsibilityAssignmentId: "r1", assignedAt: "2026-09-03T00:00:00.000Z", active: false },
      ] }, request: { requestId: "req-1", title: "Build", stageId: "levels", planTaskId: "level-1" } },
      { state: { id: "task-2", assignments: [] } },
    ];
    assert.deepEqual(usageAttributionTasks(sources), [
      { id: "task-1", stageId: "levels", planTaskId: "level-1", owners: [
        { ownerId: "builder.sub-aaaaaaaaaaaa", assignedAt: "2026-09-03T00:00:00.000Z" },
        { ownerId: "tester.sub-bbbbbbbbbbbb", assignedAt: "2026-09-04T00:00:00.000Z" }] },
      { id: "task-2", owners: [] },
    ]);
  });

  await assertContractCase("ADR-352/PM-107: a phase review forecasts the next phase from what a planned task cost in the phases after planning", () => {
    const reviewed = spendPlan({
      stages: [
        { id: "phase-0", title: "Planning", tasks: [["cast", "agent"]], completedAt: "2026-09-02T00:00:00.000Z" },
        { id: "prototype", title: "Prototype", tasks: [["proto-a", "team"], ["proto-b", "agent"], ["pick", "you"]], completedAt: "2026-09-05T00:00:00.000Z" },
        { id: "levels", title: "Levels", tasks: [["level-1", "team"], ["level-2", "team"], ["level-3", "agent"]] },
        { id: "polish", title: "Polish", tasks: [["sound", "team"], ["art", "team"], ["menus", "team"], ["store", "agent"], ["playtest", "you"]] },
        { id: "launch", title: "Launch", tasks: [["post", "agent"]] },
      ],
      activeStageId: "levels", review: "levels",
    });
    const tasks = [
      { id: "task-cast", stageId: "phase-0", planTaskId: "cast" },
      { id: "task-proto", stageId: "prototype", planTaskId: "proto-a" },
      { id: "task-level-1", stageId: "levels", planTaskId: "level-1" },
      { id: "task-level-2", stageId: "levels", planTaskId: "level-2" },
      { id: "task-level-extra", stageId: "levels" },
    ];
    const records = [
      // Planning is not a basis: its spend says little about building.
      measurement("cast", { taskId: "task-cast", measuredAt: "2026-09-01T12:00:00.000Z", totalTokens: 90_000, costUsd: "9.000000" }),
      measurement("proto", { taskId: "task-proto", measuredAt: "2026-09-03T12:00:00.000Z", totalTokens: 2_000, costUsd: "0.200000" }),
      measurement("proto-agent", { taskId: "manager:lead", measuredAt: "2026-09-04T12:00:00.000Z", totalTokens: 400, costUsd: "0.040000" }),
      measurement("level-1", { taskId: "task-level-1", measuredAt: "2026-09-06T12:00:00.000Z", totalTokens: 1_500, costUsd: "0.150000" }),
      measurement("level-2", { taskId: "task-level-2", measuredAt: "2026-09-06T13:00:00.000Z", totalTokens: 1_500, costUsd: "0.150000" }),
      measurement("level-extra", { taskId: "task-level-extra", measuredAt: "2026-09-06T14:00:00.000Z", totalTokens: 600, costUsd: "0.060000" }),
      measurement("levels-agent", { taskId: "manager:lead", measuredAt: "2026-09-08T12:00:00.000Z", totalTokens: 600, costUsd: "0.060000" }),
    ];
    const spend = projectReviewSpend({ plan: reviewed, tasks, records });
    assert.deepEqual(spend.phase, { requestCount: 4, totalTokens: 4_200, costUsd: "0.420000", costProvenance: "providerReported", taskCount: 3 },
      "the phase under review: its Tasks, its extra Task and the Agent's turns while it was current");
    assert.deepEqual(spend.next, {
      stageId: "polish", plannedTasks: 4, status: "forecast", confidence: "medium",
      // Prototype: 2,400 tokens for 2 planned tasks; Levels: 4,200 for 3. Pooled 1,320 a task.
      tokens: { expected: 5_280, low: 4_800, high: 5_600 },
      costUsd: { expected: "0.528000", low: "0.480000", high: "0.560000" },
      perTask: { tokens: 1_320, costUsd: "0.132000" },
      costProvenance: "providerReported",
      basis: { stageIds: ["prototype", "levels"], plannedTasks: 5, totalTokens: 6_600, costUsd: "0.660000" },
    }, "the human's own tasks are left out on both sides");
    const jira = { asOfPosition: "0", truncated: false, items: [] };
    assert.deepEqual(projectWorkPlan(reviewed, jira, "agent-lead", { reviewSpend: spend }).review.spend, spend, "the review card carries it");
    assert.equal(projectWorkPlan(reviewed, jira, "agent-lead").review.spend, undefined);
    assert.equal(projectReviewSpend({ plan: { ...reviewed, review: undefined }, tasks, records }), undefined, "no review, no spend line");
  });

  await assertContractCase("ADR-352: no forecast without planned tasks or history; one phase is low confidence and missing cost stays missing", () => {
    const stages = [
      { id: "phase-0", title: "Planning", tasks: [["cast", "agent"]] },
      { id: "build", title: "Build", tasks: [["core", "team"]] },
      { id: "decide", title: "Decide", tasks: [["choose", "you"]] },
      { id: "ship", title: "Ship", tasks: [["release", "team"], ["notes", "team"]] },
    ];
    const tasks = [{ id: "task-cast", stageId: "phase-0", planTaskId: "cast" }, { id: "task-core", stageId: "build", planTaskId: "core" }];
    const records = [
      measurement("cast", { taskId: "task-cast", measuredAt: "2026-09-01T12:00:00.000Z", totalTokens: 9_000 }),
      measurement("core", { taskId: "task-core", measuredAt: "2026-09-03T12:00:00.000Z", totalTokens: 1_000, costUsd: null, costProvenance: "unknown" }),
    ];
    const planning = projectReviewSpend({ plan: spendPlan({ stages, activeStageId: "phase-0", review: "phase-0" }), tasks, records });
    assert.deepEqual(planning.next, { stageId: "build", plannedTasks: 1, status: "noHistory" }, "Phase 0 is planning, so nothing to go on yet");
    const toDecide = projectReviewSpend({ plan: spendPlan({ stages: stages.map((stage) => stage.id === "phase-0"
      ? { ...stage, completedAt: "2026-09-02T00:00:00.000Z" } : stage), activeStageId: "build", review: "build" }), tasks, records });
    assert.deepEqual(toDecide.next, { stageId: "decide", plannedTasks: 0, status: "noPlannedTasks" }, "a phase of the human's own tasks has nothing to price");
    const toShip = projectReviewSpend({ plan: spendPlan({ stages: [{ ...stages[0], completedAt: "2026-09-02T00:00:00.000Z" },
      { ...stages[1], completedAt: "2026-09-05T00:00:00.000Z" }, stages[2], stages[3]], activeStageId: "decide", review: "decide" }), tasks, records });
    assert.deepEqual(toShip.next, { stageId: "ship", plannedTasks: 2, status: "forecast", confidence: "low", tokens: { expected: 2_000 },
      perTask: { tokens: 1_000 }, costProvenance: "unknown", basis: { stageIds: ["build"], plannedTasks: 1, totalTokens: 1_000, costUsd: null } },
      "one basis phase gives no range, and a phase that reported no cost gives no dollar forecast");
    const last = projectReviewSpend({ plan: spendPlan({ stages: stages.slice(0, 2).map((stage) => stage.id === "phase-0"
      ? { ...stage, completedAt: "2026-09-02T00:00:00.000Z" } : stage), activeStageId: "build", review: "build" }), tasks, records });
    assert.deepEqual(Object.keys(last), ["phase"], "the last phase starts nothing");
    const uneven = projectReviewSpend({
      plan: spendPlan({ stages: [
        { id: "phase-0", title: "Planning", completedAt: "2026-09-02T00:00:00.000Z" },
        { id: "a", title: "A", tasks: [["a1", "team"]], completedAt: "2026-09-03T00:00:00.000Z" },
        { id: "b", title: "B", tasks: [["b1", "team"]] },
        { id: "c", title: "C", tasks: [["c1", "team"]] },
      ], activeStageId: "b", review: "b" }),
      tasks: [{ id: "t-a", stageId: "a" }, { id: "t-b", stageId: "b" }],
      records: [measurement("a", { taskId: "t-a", measuredAt: "2026-09-02T12:00:00.000Z", totalTokens: 100 }),
        measurement("b", { taskId: "t-b", measuredAt: "2026-09-03T12:00:00.000Z", totalTokens: 1_000 })],
    });
    assert.deepEqual([uneven.next.confidence, uneven.next.tokens], ["low", { expected: 550, low: 100, high: 1_000 }],
      "phases whose costs per task differ more than threefold lower the confidence");
  });

  await assertContractCase("ADR-359: each waiting review shows its own phase's spend, and forecasts the phase its approval would start", () => {
    const base = spendPlan({ stages: [
      { id: "phase-0", title: "Planning", completedAt: "2026-09-02T00:00:00.000Z" },
      { id: "art", title: "Art", tasks: [["sprites", "team"]] },
      { id: "backend", title: "Backend", tasks: [["saves", "team"]] },
      { id: "release", title: "Release", tasks: [["installer", "team"]] },
      { id: "docs", title: "Docs", tasks: [["guide", "team"]] },
    ], activeStageId: "art" });
    const after = { art: [], backend: [], release: ["art", "backend"], docs: ["art"] };
    const review = (stageId) => ({ stageId, summary: "Ready", criteria: [], artifacts: [], submittedAt: "2026-09-08T00:00:00.000Z",
      submittedBy: "agent-lead", approvalId: `approval-${stageId}` });
    const plan = { ...base, stages: base.stages.map(stage => Object.hasOwn(after, stage.id) ? { ...stage, after: after[stage.id] } : stage),
      review: review("art"), reviews: [review("art"), review("backend")] };
    const tasks = [{ id: "task-sprites", stageId: "art", planTaskId: "sprites" }, { id: "task-saves", stageId: "backend", planTaskId: "saves" }];
    const records = [
      measurement("sprites", { taskId: "task-sprites", measuredAt: "2026-09-03T12:00:00.000Z", totalTokens: 1_000 }),
      measurement("saves", { taskId: "task-saves", measuredAt: "2026-09-03T13:00:00.000Z", totalTokens: 3_000 }),
    ];
    const art = projectReviewSpend({ plan, tasks, records, stageId: "art" });
    const backend = projectReviewSpend({ plan, tasks, records, stageId: "backend" });
    assert.deepEqual([art.phase.totalTokens, backend.phase.totalTokens], [1_000, 3_000]);
    // Approving Art starts Docs, which comes after it alone; approving Backend starts nothing while Art is unfinished.
    assert.equal(art.next.stageId, "docs");
    assert.deepEqual(Object.keys(backend), ["phase"]);
    assert.deepEqual(projectReviewSpend({ plan, tasks, records }), art, "without a phase, the first review");
    const jira = { asOfPosition: "0", truncated: false, items: [] };
    const projected = projectWorkPlan(plan, jira, "agent-lead", { reviewSpends: new Map([["art", art], ["backend", backend]]) });
    assert.deepEqual(projected.reviews.map(({ stageId, spend }) => [stageId, spend.phase.totalTokens]), [["art", 1_000], ["backend", 3_000]]);
    assert.deepEqual([projected.review.stageId, projected.activeStageIds], ["art", ["art", "backend"]]);
    // Release waits for both phases in review; the board names them.
    const release = projected.phases.find(({ id }) => id === "release");
    assert.deepEqual([release.after, release.execution?.startsAfter], [["art", "backend"], { phase: 2, approval: true, phases: [1, 2] }]);
  });
}

export async function verifyContract() {
  await assertContractCase("FR-COST-003: a local budget and usage position share the durable database across restart", async t => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-project-budget-"));
    const dbPath = join(directory, "orchestra.db");
    let events = new SqliteEventStore({ dbPath });
    let usage = new SqliteUsageTelemetryStore(dbPath);
    t.after(async () => { usage.close(); events.close(); await rm(directory, { recursive: true, force: true }); });
    let id = 0;
    const nextId = () => `record-${++id}`;
    const now = () => "2026-12-10T12:00:00.000Z";
    const scope = { tenantId: "local", projectId: "project:one" };
    assert.equal(normalizeOllamaUsage({ model: "model:cloud", eval_count: 4 }).costProvenance, "unknown");
    assert.equal(normalizeOllamaUsage({ cost: 0.123 }, "model-cloud").costUsd, "0.123000");
    const cloudEvent = { inputTokens: 12, outputTokens: 4, cacheReadTokens: null };
    assert.equal(normalizeUsageEvent("ollama", cloudEvent, "model:cloud").costUsd, null);
    assert.equal(normalizeUsageEvent("ollama", { ...cloudEvent, costUsd: "0.123000" }, "model-cloud").costUsd, "0.123000");
    assert.equal(normalizeUsageEvent("ollama", cloudEvent, "model:latest").costUsd, "0.000000");
    const settings = { subjectId: "local-user", idempotencyKey: "save", expectedVersion: 0,
      tokenLimit: null, costLimitCents: 100, reset: false };
    const charge = eventId => new UsageTelemetryService({ store: usage, clock: { now }, ids: { nextId } }).captureEvent({
      ...scope, provider: "openrouter", model: "model", eventId,
    }, { inputTokens: null, cacheReadTokens: null, outputTokens: null, costUsd: "0.550000" });
    charge("pre-save");
    await new ProjectBudgetService({ events, usage, nextId, now }).set(scope, settings);
    charge("manager");
    events.close();
    usage.close();
    events = new SqliteEventStore({ dbPath });
    usage = new SqliteUsageTelemetryStore(dbPath);
    const budget = new ProjectBudgetService({ events, usage, nextId, now });
    charge("manager"); // same observation on recovery
    assert.equal((await budget.set(scope, settings)).microUsd, 550_000);
    charge("helper");
    await assert.rejects(budget.assertAvailable({ ...scope, taskId: "next" }), /PROJECT_BUDGET_REACHED/);
    assert.equal((await budget.set(scope, { ...settings, idempotencyKey: "reset", expectedVersion: 1, reset: true })).microUsd, 0);
    assert.equal((await usage.read(scope)).length, 3);
  });
  await assertContractCase("ADR-341/FR-COST-003: retained usage captures are idempotent across service and durable-store restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "orchestra-usage-replay-"));
    const path = join(directory, "orchestra.db");
    let store = new SqliteUsageTelemetryStore(path), nextId = 0;
    const clock = { now: () => "2026-10-02T20:00:00.000Z" };
    const ids = { nextId: () => `uncursored-usage-${++nextId}` };
    const context = { tenantId: "local", projectId: "project:one", taskId: "task:one", attemptId: "attempt:one",
      turnId: "request:turn-1", provider: "claude", model: "claude-model" };
    const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 1000,
      costUsd: "0.001000", costProvenance: "providerReported" };
    try {
      new UsageTelemetryService({ store, clock, ids }).captureEvent({ ...context, eventId: "acp-usage:execution-one:41" }, usage);
      store.close();
      store = new SqliteUsageTelemetryStore(path);
      const recovered = new UsageTelemetryService({ store, clock, ids });
      recovered.captureEvent({ ...context, eventId: "acp-usage:execution-one:41" }, usage);
      // A retained observation that was never persisted must still be captured during replay.
      recovered.captureEvent({ ...context, eventId: "acp-usage:execution-one:42" }, usage);
      recovered.captureEvent({ ...context, attemptId: "attempt:two", eventId: "acp-usage:execution-two:41" }, usage);
      recovered.captureEvent(context, usage);
      recovered.captureEvent(context, usage);
      const records = await store.readTask({ tenantId: context.tenantId, projectId: context.projectId, taskId: context.taskId });
      assert.equal(records.length, 5, "one replay is collapsed, a previously missed increment and independent requests remain");
      assert.equal(records.reduce((sum, record) => sum + weightedUsageTokens(record), 0), 1100);
      assert.deepEqual(store.projectSpend(context.tenantId, context.projectId), { tokens: 1100, microUsd: 5000, unpriced: 0 });
      const helperContext = { ...context, taskId: "helper", attemptId: "attempt:helper" };
      recovered.captureEvent(helperContext, { inputTokens: 1, outputTokens: 2, cacheReadTokens: 11, cacheWriteTokens: 3 });
      assert.deepEqual(store.projectSpend(context.tenantId, context.projectId), { tokens: 1108, microUsd: 5000, unpriced: 1 });
      assert.deepEqual(store.projectSpend("other", context.projectId), { tokens: 0, microUsd: 0, unpriced: 0 });
      assert.equal(records.filter((record) => record.attemptId === "attempt:one").length, 4);
      assert.equal(records.filter((record) => record.attemptId === "attempt:two").length, 1);
      assert.equal(records.every((record) => record.turnId === context.turnId && record.provider === context.provider), true);
      assert.equal(records.filter((record) => record.id.startsWith("uncursored-usage-")).length, 2);
      assert.equal(records.reduce((sum, record) => sum + Number(record.costUsd), 0), 0.005);
    } finally {
      store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  await verifyOpenRouterNormalization();
  await verifyOllamaNormalization();
  await verifyUsageEventNormalization();
  await verifyUsagePersistenceAndAggregation();
  await verifyTurnUsageRecords();
  await verifyUsageRangeAndUnknownProvenance();
  await verifyProviderAccountUsage();
  await verifyUsageDashboardInsights();
  await verifySpendByPhaseAndProfile();
}
