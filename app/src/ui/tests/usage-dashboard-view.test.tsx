/** REQ-1/FR-COST-003: usage dashboard renders server aggregates, labels provenance, and shows loading/empty/error states. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { UsageDashboardProjection } from "../../core/usage-dashboard.js";
import { UsageDashboardView } from "../UsageDashboardView.js";
import { assertUICase } from "../../tests/scenario-case.js";
import type { TaskTokenBudgetSettingsView, TaskUsageProjection } from "@orchestra/schemas/wire/task-usage";
import { parseTaskUsage } from "@orchestra/schemas/wire/task-usage";
import { TaskUsagePanel } from "../TaskUsagePanel.js";
import { SettingsProjectBudget } from "../SettingsProjectBudget.js";
import { SettingsTokenBudget } from "../SettingsTokenBudget.js";
import { verifyTaskAgentToolCallsPanel } from "./agent-tools.cases.js";


let container: HTMLDivElement;

let root: Root;

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean;
};

/** Enables React act support and creates the dashboard mount. */
const scenarioFixture0 = () => {
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Unmounts the dashboard and clears its act-environment flag. */
const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
};

/** Build a dashboard projection with one OpenRouter and one Ollama request. */
function dashboard(): UsageDashboardProjection {
  return {
    version: 1,
    range: "24h",
    generatedAt: "2026-09-20T12:00:00.000Z",
    summary: {
      requestCount: 2,
      inputTokens: 1042,
      outputTokens: 508,
      totalTokens: 1550,
      costUsd: "0.012300",
      costProvenance: "providerReported",
      unknownCostRequestCount: 0,
      estimatedCostRequestCount: 0,
      providerReportedCostRequestCount: 1,
      localZeroCostRequestCount: 1,
    },
    trends: [{ bucketStart: "2026-09-20T11:00:00.000Z", requestCount: 2, inputTokens: 1042, outputTokens: 508, totalTokens: 1550, costUsd: "0.012300" }],
    providers: [
      { provider: "openrouter", requestCount: 1, inputTokens: 1000, outputTokens: 500, totalTokens: 1500, costUsd: "0.012300", costProvenance: "providerReported" },
      { provider: "ollama", requestCount: 1, inputTokens: 42, outputTokens: 8, totalTokens: 50, costUsd: "0.000000", costProvenance: "localZero" },
    ],
    models: [
      {
        provider: "openrouter", model: "openai/gpt-4o", requestCount: 1, inputTokens: 1000, outputTokens: 500, totalTokens: 1500,
        costUsd: "0.012300", costProvenance: "providerReported",
        pricing: { inputUsdPerMillion: 2, outputUsdPerMillion: 4, source: "openrouter.ai/api/v1/models", updatedAt: "2026-09-20T11:00:00.000Z" },
        contextLength: 128000, capabilities: ["tools"], metadataSource: "openrouter.ai/api/v1/models", metadataUpdatedAt: "2026-09-20T11:00:00.000Z",
      },
      {
        provider: "ollama", model: "llama3.2", requestCount: 1, inputTokens: 42, outputTokens: 8, totalTokens: 50,
        costUsd: "0.000000", costProvenance: "localZero",
        pricing: null, contextLength: null, capabilities: [], metadataSource: null, metadataUpdatedAt: null,
      },
    ],
    providerAccounts: [
      { provider: "openrouter", scope: "apiKey", status: "available", usageUsd: "0.012300", usagePeriod: "daily", limitUsd: "1.000000", remainingUsd: "0.987700", limitReset: "daily", source: "openrouter.ai/api/v1/key", updatedAt: "2026-09-20T11:59:00.000Z", detail: null },
      { provider: "ollama", scope: "localRuntime", status: "available", usageUsd: "0.000000", usagePeriod: "observed", limitUsd: null, remainingUsd: null, limitReset: null, source: "local generation metrics", updatedAt: "2026-09-20T11:58:00.000Z", detail: "Ollama has no account-wide usage endpoint." },
    ],
  };
}

/** A projection carrying the ADR-347 comparison, token mix, shares and work breakdown. */
function insightDashboard(): UsageDashboardProjection {
  const base = dashboard();
  const bucket = (hour: number, input: number, cacheRead: number, output: number, requestCount: number, costUsd: string | null) => ({
    bucketStart: `2026-09-20T${String(hour).padStart(2, "0")}:00:00.000Z`, requestCount, inputTokens: input, outputTokens: output,
    cacheReadTokens: cacheRead, cacheWriteTokens: 0, totalTokens: input + cacheRead + output, costUsd });
  return {
    ...base,
    summary: { ...base.summary, requestCount: 9, inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 1_400_000, cacheWriteTokens: 0,
      reasoningTokens: 20_000, totalTokens: 2_000_000, costUsd: "1.200000", cacheReadShare: 0.7368 },
    trends: [bucket(10, 0, 0, 0, 0, null), bucket(11, 0, 0, 0, 0, null), bucket(12, 500_000, 1_400_000, 100_000, 9, "1.200000")],
    providers: [{ ...base.providers[0]!, tokenShare: 0.9677 }, { ...base.providers[1]!, tokenShare: 0.0323 }],
    comparison: { since: "2026-09-18T12:00:00.000Z", until: "2026-09-19T12:00:00.000Z", requestCount: 10, totalTokens: 1_626_000,
      costUsd: null, costProvenance: "unknown", requestCountChange: -0.05, totalTokensChange: 0.23, costChange: null },
    work: [
      { kind: "agent", requestCount: 4, totalTokens: 800_000, costUsd: "0.500000", costProvenance: "providerReported", tokenShare: 0.4 },
      { kind: "task", taskId: "task-1", title: "Build the sign-in page", requestCount: 2, totalTokens: 600_000, costUsd: "0.400000", costProvenance: "providerReported", tokenShare: 0.3 },
      { kind: "task", taskId: "7c0ffee1-2222-4444-8888-000000000000", requestCount: 1, totalTokens: 300_000, costUsd: null, costProvenance: "unknown", tokenShare: 0.15 },
      { kind: "consultations", requestCount: 1, totalTokens: 100_000, costUsd: "0.100000", costProvenance: "estimated", tokenShare: 0.05 },
      { kind: "otherTasks", taskCount: 3, requestCount: 1, totalTokens: 200_000, costUsd: "0.200000", costProvenance: "providerReported", tokenShare: 0.1 },
    ],
  };
}

it("REQ-1/FR-COST-003: usage-dashboard scenario", async () => {
  await assertUICase("REQ-1: dashboard renders summary, trends, providers and sortable models with provenance", async () => {
    const client = { load: vi.fn(async () => dashboard()) };
    await act(async () => {
      root.render(<UsageDashboardView projectId="project:one" client={client as never} />);
    });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("Usage dashboard");
    expect(container.textContent).toContain("1,550");
    expect(container.textContent).toContain("$0.01");
    expect(container.textContent).toContain("Provider-reported");
    expect(container.textContent).toContain("$0 local");
    expect(container.textContent).toContain("openai/gpt-4o");
    expect(container.textContent).toContain("llama3.2");
    expect(container.textContent).toContain("128,000");
    expect(container.textContent).toContain("openrouter.ai/api/v1/models");
    expect(container.textContent).toContain("Provider accounts");
    expect(container.textContent).toContain("API key");
    expect(container.textContent).toContain("account-wide usage endpoint");
    expect(container.textContent).toContain("Updated");
    expect(container.querySelectorAll(".usage-dashboard__provider-card")).toHaveLength(2);
    expect(container.querySelectorAll(".usage-dashboard__model-card")).toHaveLength(2);
    expect(container.querySelector(".usage-dashboard__model-details")).not.toBeNull();
    // Range buttons are present and the active range is pressed.
    const ranges = [...container.querySelectorAll<HTMLButtonElement>(".usage-dashboard__ranges button")];
    expect(ranges.map((button) => button.textContent)).toEqual(["24h", "7d", "30d", "All"]);
    expect(ranges[0]!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => ranges[1]!.click());
    await act(async () => { await Promise.resolve(); });
    expect(client.load).toHaveBeenLastCalledWith("project:one", "7d", expect.any(AbortSignal));
    const refresh = container.querySelector<HTMLButtonElement>(".usage-dashboard__refresh");
    const loadsBeforeRefresh = client.load.mock.calls.length;
    await act(async () => refresh!.click());
    await act(async () => { await Promise.resolve(); });
    expect(client.load.mock.calls.length).toBe(loadsBeforeRefresh + 1);
    const nameSort = [...container.querySelectorAll<HTMLButtonElement>(".usage-dashboard__sort button")]
      .find((button) => button.textContent === "Name");
    await act(async () => nameSort!.click());
    expect(nameSort!.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".usage-dashboard__model-card h3")?.textContent).toBe("llama3.2");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("REQ-1: Codex identity and unknown cost remain truthful", async () => {
    const fixture = dashboard();
    const unknownSummary = {
      ...fixture.summary, costUsd: null, costProvenance: "unknown" as const,
      unknownCostRequestCount: 1, providerReportedCostRequestCount: 0, localZeroCostRequestCount: 0,
    };
    const client = { load: vi.fn(async () => ({
      ...fixture, summary: unknownSummary,
      providers: [{ ...fixture.providers[0], provider: "codex", costUsd: null, costProvenance: "unknown" }],
      models: [{ ...fixture.models[0], provider: "codex", model: "gpt-6", costUsd: null, costProvenance: "unknown" }],
      providerAccounts: [],
    })) };
    await act(async () => root.render(<UsageDashboardView projectId="project:one" client={client as never} />));
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector(".usage-dashboard__provider-card strong")?.textContent).toBe("Codex");
    expect(container.querySelector(".usage-model__provider")?.textContent).toBe("Codex");
    expect(container.querySelector(".usage-dashboard__metric--spend strong")?.textContent).toBe("Not reported");
    expect(container.textContent).toContain("Spend cannot be totaled for 1 request");
    expect(container.textContent).not.toContain("OpenRouter");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("REQ-1: empty and error states are explicit", async () => {
    const empty = { load: vi.fn(async () => ({ ...dashboard(), summary: { ...dashboard().summary, requestCount: 0 }, trends: [], providers: [], models: [], providerAccounts: [] })) };
    await act(async () => {
      root.render(<UsageDashboardView projectId="project:one" client={empty as never} />);
    });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("No usage recorded");

    const partial = { load: vi.fn(async () => ({ ...dashboard(), summary: { ...dashboard().summary, requestCount: 0 }, trends: [], providers: [], models: [] })) };
    await act(async () => {
      root.render(<UsageDashboardView projectId="project:one" client={partial as never} />);
    });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).not.toContain("No usage recorded");
    expect(container.textContent).toContain("Provider accounts");

    const failing = { load: vi.fn(async () => { throw new Error("refused"); }) };
    await act(async () => {
      root.render(<UsageDashboardView projectId="project:one" client={failing as never} />);
    });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toContain("Usage unavailable");
    // The failure reads as a sentence; an error code never reaches the page.
    expect(container.textContent).toContain("Usage data could not be loaded. Try again in a moment.");
    expect(container.textContent).not.toContain("refused");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("ADR-347: changes, cache reuse, where the tokens went and the activity chart render from the projection", async () => {
    const client = { load: vi.fn(async () => insightDashboard()) };
    await act(async () => root.render(<UsageDashboardView projectId="project:one" client={client as never} />));
    await act(async () => { await Promise.resolve(); });
    const tiles = [...container.querySelectorAll(".usage-kpi")];
    expect(tiles.map((tile) => tile.querySelector("header")?.textContent)).toEqual(["Tokens", "$Spend", "Requests", "Cache reuse"]);
    expect(tiles[0]!.textContent).toContain("+23% vs the previous 24 hours");
    expect(tiles[0]!.textContent).toContain("2,000,000 tokens");
    expect(tiles[1]!.textContent).toContain("Nothing to compare in the previous 24 hours");
    expect(tiles[2]!.textContent).toContain("−5% vs the previous 24 hours");
    expect(tiles[3]!.querySelector(".usage-kpi__value")?.textContent).toBe("74%");
    const work = [...container.querySelectorAll(".usage-work__row")];
    expect(work.map((row) => row.querySelector("strong")?.textContent)).toEqual(
      ["The Agent", "Build the sign-in page", "Task 7c0ffee1", "Consultations", "3 other Tasks"]);
    expect(work[0]!.textContent).toContain("40%");
    expect(work[2]!.textContent).toContain("Cost unavailable");
    expect(container.querySelector(".usage-dashboard__provider-card")?.textContent).toContain("97%");
    // Every interval of the range is a column; the screen-reader table carries the same figures.
    expect(container.querySelectorAll(".usage-chart__column")).toHaveLength(3);
    expect(container.querySelectorAll(".usage-activity table.usage-sr tbody tr")).toHaveLength(3);
    expect(container.querySelector(".usage-legend")?.textContent).toBe("InputCache readCache writeOutput");
    const frame = container.querySelector<HTMLElement>(".usage-activity .usage-chart__frame")!;
    await act(async () => { frame.focus(); frame.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    const live = container.querySelector(".usage-activity [aria-live=polite]")!;
    expect(live.textContent).toContain("Input 500,000");
    expect(live.textContent).toContain("Cache read 1,400,000");
    expect(live.textContent).toContain("Spend $1.20");
    await act(async () => frame.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
    expect(live.textContent).toContain("Requests 0");
    expect(live.textContent).toContain("Spend None");
    const spend = [...container.querySelectorAll<HTMLButtonElement>(".usage-activity .usage-segmented button")].find((button) => button.textContent === "Spend")!;
    await act(async () => spend.click());
    expect(spend.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".usage-activity h2 + p")?.textContent).toBe("Spend per hour");
    expect(container.querySelector(".usage-legend")?.textContent).not.toBe("InputCache readCache writeOutput");
    // All time compares with nothing, and a projection without the ADR-347 fields still renders.
    const legacy = { load: vi.fn(async () => ({ ...dashboard(), range: "all" as const })) };
    await act(async () => root.render(<UsageDashboardView projectId="project:one" client={legacy as never} />));
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector(".usage-work")).toBeNull();
    expect(container.querySelector(".usage-kpi--cache .usage-kpi__value")?.textContent).toBe("—");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await assertUICase("ADR-352/UI-157: where the tokens went splits the same spend by plan phase and by subagent profile", async () => {
    const row = (totalTokens: number, tokenShare: number, costUsd: string | null, requestCount = 2) =>
      ({ requestCount, totalTokens, costUsd, costProvenance: costUsd === null ? "unknown" as const : "providerReported" as const, tokenShare });
    const client = { load: vi.fn(async () => ({ ...insightDashboard(),
      phases: [
        { kind: "phase" as const, stageId: "phase-0", number: 0, title: "Planning", status: "done" as const, taskCount: 0, agentRequestCount: 1, ...row(300_000, 0.15, "0.100000", 1) },
        { kind: "phase" as const, stageId: "levels", number: 2, title: "Levels", status: "inReview" as const, taskCount: 3, agentRequestCount: 2, ...row(1_200_000, 0.6, "0.800000", 6) },
        { kind: "outsidePlan" as const, taskCount: 1, agentRequestCount: 0, ...row(500_000, 0.25, null, 2) },
      ],
      profiles: [
        { kind: "profile" as const, profileId: "builder", name: "Builder", models: ["gpt-6", "gpt-6-mini"], taskCount: 3, ...row(1_000_000, 0.5, "0.600000", 4) },
        { kind: "agent" as const, models: ["claude-model"], taskCount: 1, ...row(700_000, 0.35, "0.500000", 3) },
        { kind: "removedProfiles" as const, profileCount: 2, models: [], taskCount: 2, ...row(200_000, 0.1, "0.100000", 1) },
        { kind: "unattributed" as const, models: ["gpt-6"], taskCount: 1, ...row(100_000, 0.05, null, 1) },
      ] })) };
    await act(async () => root.render(<UsageDashboardView projectId="project:one" client={client as never} />));
    await act(async () => { await Promise.resolve(); });
    const card = container.querySelector(".usage-work")!;
    const split = (label: string) => [...container.querySelectorAll<HTMLButtonElement>(".usage-work .usage-segmented button")]
      .find((button) => button.textContent === label)!;
    expect([...card.querySelectorAll(".usage-segmented button")].map((button) => [button.textContent, button.getAttribute("aria-pressed")]))
      .toEqual([["Tasks", "true"], ["Phases", "false"], ["Profiles", "false"]]);
    expect(card.querySelector("h2 + p")?.textContent).toBe("By the Agent, consultations and Tasks");
    await act(async () => split("Phases").click());
    expect(card.querySelector("h2 + p")?.textContent).toBe("By plan phase: its Tasks and the Agent's turns while it was current");
    const phases = [...card.querySelectorAll("[aria-label='Spend by phase'] .usage-work__row")];
    expect(phases.map((item) => [item.querySelector(".usage-work__icon")?.textContent, item.querySelector("strong")?.textContent, item.querySelector("small")?.textContent]))
      .toEqual([
        ["0Phase 0", "Planning", "Done · 0 Tasks · 1 request, 1 by the Agent"],
        ["2Phase 2", "Levels", "In review · 3 Tasks · 6 requests, 2 by the Agent"],
        ["", "Outside the plan", "1 Task · 2 requests"],
      ]);
    expect(phases[1]!.textContent).toContain("60%");
    expect(phases[1]!.textContent).toContain("$0.80");
    expect(phases[2]!.textContent).toContain("Cost unavailable");
    await act(async () => split("Profiles").click());
    expect(split("Profiles").getAttribute("aria-pressed")).toBe("true");
    const profiles = [...card.querySelectorAll("[aria-label='Spend by profile'] .usage-work__row")];
    expect(profiles.map((item) => [item.querySelector("strong")?.textContent, item.querySelector("small")?.textContent])).toEqual([
      ["Builder", "gpt-6, gpt-6-mini · 3 Tasks · 4 requests"],
      ["The Agent", "Its own turns and 1 Task · claude-model · 3 requests"],
      ["2 removed profiles", "2 Tasks · 1 request"],
      ["Not linked to a profile", "gpt-6 · 1 Task · 1 request"],
    ]);
    // A project without a plan, or whose Tasks could not be read, says so instead of an empty list.
    const unplanned = { load: vi.fn(async () => insightDashboard()) };
    await act(async () => root.render(<UsageDashboardView projectId="project:two" client={unplanned as never} />));
    await act(async () => { await Promise.resolve(); });
    await act(async () => split("Phases").click());
    expect(container.querySelector(".usage-work .usage-card__empty")?.textContent).toBe("This project has no plan yet, so its spend is not split by phase.");
    await act(async () => split("Profiles").click());
    expect(container.querySelector(".usage-work .usage-card__empty")?.textContent).toBe("Spend by profile is not available right now.");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  await verifyTaskUsagePanel();
  await verifyTaskAgentToolCallsPanel();
});

/** Cases merged from task-usage-panel.test.tsx to keep the scenario budget: ADR-256/P10TOKENS-01: a Task's per-turn token usage, its budget pause and the human Continue; the user's token limit setting. */
async function verifyTaskUsagePanel() {
  let container: HTMLDivElement;
  let root: Root;
  const reactTestEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };

  /** Enable act and mount a root. */
  const mount = () => {
    reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  };

  /** Unmount and clear act. */
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
    reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  };

  const counts = (weightedTokens: number) => ({ inputTokens: 1_200, outputTokens: 300, cacheReadTokens: 40_000,
    cacheWriteTokens: 500, reasoningTokens: 90, weightedTokens, measurements: 2 });

  /** A paused Task with two measured turns, validated by the shared wire contract. */
  function usage(overrides: Partial<TaskUsageProjection> = {}): TaskUsageProjection {
    return parseTaskUsage({
      version: 1, projectId: "project-1", taskId: "task-1", generatedAt: "2026-09-23T00:00:00.000Z", cacheReadWeight: 0.1,
      budget: { limit: 1_000_000, granted: 0, spent: 1_000_400, remaining: 0, reached: true },
      totals: { ...counts(1_000_400), measurements: 4 },
      turns: [
        { turnId: "turn-1", attemptId: "attempt-1", provider: "codex", model: "gpt-5", firstMeasuredAt: "2026-09-23T00:00:00.000Z",
          lastMeasuredAt: "2026-09-23T00:00:01.000Z", usage: counts(6_000) },
        { turnId: "turn-2", attemptId: "attempt-2", provider: "claude", model: "opus", firstMeasuredAt: "2026-09-23T00:01:00.000Z",
          lastMeasuredAt: "2026-09-23T00:01:01.000Z", usage: counts(994_400) },
      ],
      turnsTruncated: false,
      attempts: [
        { generation: 1, ownerId: "worker", trigger: "dispatch", assignedAt: "2026-09-23T00:00:00.000Z", active: false,
          start: { status: "completed", startAttempts: 1, maximumStartAttempts: 3, executionStarted: true }, usage: counts(6_000) },
        { generation: 2, ownerId: "worker", trigger: "retry", assignedAt: "2026-09-23T00:01:00.000Z", active: true,
          start: { status: "failed", startAttempts: 3, maximumStartAttempts: 3, executionStarted: false, reasonCode: "TASK_TOKEN_BUDGET_REACHED", retryable: false },
          usage: counts(994_400) },
      ],
      retries: { usedWithoutSubmission: 1, limit: 2 },
      ...overrides,
    });
  }

  /** Let pending promises settle inside act. */
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  await assertUICase("ADR-256: turns, totals and a budget pause render from the service view; Continue grants a full limit", async () => {
    const client = {
      loadTask: vi.fn(async () => usage()),
      continueTask: vi.fn(async () => usage({ budget: { limit: 1_000_000, granted: 1_000_000, spent: 1_000_400, remaining: 999_600, reached: false }, resume: "resumed" })),
      loadSettings: vi.fn(), saveSettings: vi.fn(),
    };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-1" client={client} />); });
    await settle();
    expect(client.loadTask).toHaveBeenCalledWith("project-1", "task-1", expect.any(AbortSignal));
    expect(container.textContent).toContain("1,000,400 of 1,000,000 weighted tokens");
    expect(container.querySelector("[role=alert]")?.textContent).toContain("reached its token budget");
    const rows = [...container.querySelectorAll(".task-usage__turns:not(.task-usage__attempts) tbody tr")];
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("claude · opus");
    expect(rows[0]!.textContent).toContain("994,400");
    expect(container.textContent).toContain("Cache read40,000");
    const attempts = [...container.querySelectorAll(".task-usage__attempts tbody tr")];
    expect(container.querySelector(".task-usage__attempts caption")?.textContent).toBe("Attempts · Agent retries 1 of 2");
    expect(attempts.map((row) => row.textContent?.split(" ")[0])).toEqual(["1Assigned", "2Retried"]);
    expect(attempts[1]!.textContent).toContain("Start failed (3/3) · TASK_TOKEN_BUDGET_REACHED");
    expect(attempts[1]!.getAttribute("aria-current")).toBe("true");
    const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("Continue"))!;
    expect(button.textContent).toBe("Continue with 1,000,000 more");
    await act(async () => { button.click(); });
    await settle();
    expect(client.continueTask).toHaveBeenCalledWith("project-1", "task-1", 1_000_000);
    expect(container.textContent).toContain("handed back to its owner");
    expect(container.textContent).toContain("(limit 1,000,000 + 1,000,000 granted)");
    expect([...container.querySelectorAll("button")].some((candidate) => candidate.textContent?.startsWith("Continue"))).toBe(false);
    expect(container.textContent).toContain("999,600 weighted tokens left before the Task pauses");
  }, { before: [mount], after: [unmount] });

  await assertUICase("FR-RUNTIME-008: the Task ledger shows sign-in and continuation without charging an agent retry", async () => {
    const [first, second] = usage().attempts;
    const client = { loadTask: vi.fn(async () => usage({
      budget: { limit: null, granted: 0, spent: 1_000_400, remaining: null, reached: false },
      attempts: [
        { ...first!, start: { ...first!.start!, status: "failed", reasonCode: "PERSISTENT_BACKEND_AUTHENTICATION_REQUIRED" } },
        { ...second!, trigger: "humanContinue", start: first!.start },
      ],
      retries: { usedWithoutSubmission: 0, limit: 2 },
    })), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-1" client={client} />); });
    await settle();
    const ledger = container.querySelector(".task-usage__attempts")!;
    expect(ledger.textContent).toContain("Agent retries 0 of 2");
    expect(ledger.textContent).toContain("Sign-in required");
    expect(ledger.textContent).toContain("Continued after sign-in");
    expect(ledger.textContent).not.toMatch(/Start failed|Retried|AUTHENTICATION_REQUIRED/);
    expect(ledger.querySelector(".task-usage__start--failed")).toBeNull();
  }, { before: [mount], after: [unmount] });

  await assertUICase("FR-RUNTIME-008: a request that exceeded the input limit does not label its owner as failed", async () => {
    const [first, second] = usage().attempts;
    const client = { loadTask: vi.fn(async () => usage({
      attempts: [
        { ...first!, start: { ...first!.start!, status: "failed", reasonCode: "PERSISTENT_BACKEND_PROVIDER_REQUEST_TOO_LARGE" } },
        { ...second!, trigger: "retry", start: first!.start },
      ],
      retries: { usedWithoutSubmission: 0, limit: 2 },
    })), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-1" client={client} />); });
    await settle();
    const ledger = container.querySelector(".task-usage__attempts")!;
    expect(ledger.textContent).toContain("Agent retries 0 of 2");
    expect(ledger.textContent).toContain("Model request too large");
    expect(ledger.textContent).toContain("Continued with fresh context");
    expect(ledger.textContent).not.toMatch(/Start failed|Retried|PROVIDER_REQUEST_TOO_LARGE/);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-347: the Task shows its budget ring, spend, token mix and a chart of its turns by attempt", async () => {
    const client = { loadTask: vi.fn(async () => usage({ cost: { costUsd: "0.034000", costProvenance: "unknown" } })),
      continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-1" client={client} />); });
    await settle();
    expect(container.querySelector(".usage-ring__center")?.textContent).toBe("1Mof 1M");
    expect(container.querySelector(".task-usage__cost")?.textContent).toBe("$0.03Partial: some turns report no cost");
    expect(container.querySelector(".task-usage__mix .usage-share")).not.toBeNull();
    expect(container.querySelectorAll(".task-usage__chart .usage-chart__column")).toHaveLength(2);
    expect([...container.querySelectorAll(".task-usage__chart .usage-legend li")].map((item) => item.textContent)).toEqual(["Attempt 1", "Attempt 2"]);
    const frame = container.querySelector<HTMLElement>(".task-usage__chart .usage-chart__frame")!;
    await act(async () => { frame.focus(); frame.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    expect(container.querySelector(".task-usage__chart [aria-live=polite]")?.textContent).toContain("Turn 1");
    const unpriced = { loadTask: vi.fn(async () => usage()), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-2" client={unpriced} />); });
    await settle();
    expect(container.querySelector(".task-usage__cost"), "no spend line without the service's cost").toBeNull();
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-256: an off budget, no turns and a failed load are explicit", async () => {
    const off = { loadTask: vi.fn(async () => usage({ budget: { limit: null, granted: 0, spent: 0, remaining: null, reached: false },
      totals: { ...counts(0), measurements: 0 }, turns: [], attempts: [], retries: null })), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-1" client={off} />); });
    await settle();
    expect(container.textContent).toContain("Budget off");
    expect(container.textContent).toContain("No measured turns yet.");
    const failing = { loadTask: vi.fn(async () => { throw new Error("refused"); }), continueTask: vi.fn(), loadSettings: vi.fn(), saveSettings: vi.fn() };
    await act(async () => { root.render(<TaskUsagePanel projectId="project-1" taskId="task-2" client={failing} />); });
    await settle();
    expect(container.textContent).toContain("Token usage could not be loaded.");
  }, { before: [mount], after: [unmount] });

  await assertUICase("FR-COST-003: project controls use exact cents, guard a reset and explain unpriced usage", async () => {
    const scope = { projectName: "Sample", projectId: "p", organization: "local", environment: "test",
      dataClassification: "internal", authorizationGeneration: "one" };
    const view = { projectId: "p", tokenLimit: 500, costLimitCents: 100, tokens: 500, microUsd: 2000, unpriced: 1,
      reached: true, startedAt: "2026-11-15T00:00:00.000Z", version: 1 };
    const client = {
      loadProjectBudget: vi.fn(async () => view),
      saveProjectBudget: vi.fn(async (_projectId: string, version: number, tokenLimit: number | null, costLimitCents: number | null, reset: boolean) =>
        ({ ...view, version: version + 1, tokenLimit, costLimitCents, tokens: reset ? 0 : 500, reached: !reset })),
    };
    await act(async () => { root.render(<SettingsProjectBudget scope={scope} client={client} />); });
    await settle();
    expect(container.textContent).toContain("Shared budget · Sample");
    expect(container.textContent).toContain("Project budget reached");
    expect(container.textContent).toContain("1 usage report has no price");
    const button = (label: string) => [...container.querySelectorAll("button")].find(item => item.textContent === label)!;
    const input = container.querySelector<HTMLInputElement>("input[inputmode=decimal]")!;
    const setValue = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await setValue("0.005");
    expect(button("Save project budget").disabled).toBe(true);
    await setValue("1.15");
    expect(button("Reset period…").disabled).toBe(true);
    await act(async () => button("Save project budget").click());
    await settle();
    expect(client.saveProjectBudget).toHaveBeenCalledWith("p", 1, 500, 115, false);
    await act(async () => button("Reset period…").click());
    expect(client.saveProjectBudget).toHaveBeenCalledTimes(1);
    await act(async () => button("Start new period").click());
    await settle();
    expect(client.saveProjectBudget).toHaveBeenLastCalledWith("p", 2, 500, 115, true);
    expect(container.textContent).toContain("New budget period started");
    expect(container.textContent).not.toContain("Project budget reached");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-256: the token limit is user-configurable, bounded and can be switched off", async () => {
    const view = (taskTokenLimit: number | null, version: number): TaskTokenBudgetSettingsView => ({ version, taskTokenLimit,
      defaultTaskTokenLimit: 1_000_000, minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1 });
    const client = { loadSettings: vi.fn(async () => view(1_000_000, 0)),
      saveSettings: vi.fn(async (_version: number, limit: number | null) => view(limit, 1)) };
    await act(async () => { root.render(<SettingsTokenBudget client={client} />); });
    await settle();
    const input = container.querySelector<HTMLInputElement>("input[inputmode=numeric]")!;
    expect(input.value).toBe("1000000");
    const setValue = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setValue("5");
    expect(container.textContent).toContain("Enter a whole number from 10,000");
    expect(container.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    await setValue("2,500,000");
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(client.saveSettings).toHaveBeenCalledWith(0, 2_500_000);
    expect(container.textContent).toContain("Tasks pause when they reach this limit");
    await act(async () => { container.querySelector<HTMLInputElement>("input[type=checkbox]")!.click(); });
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await settle();
    expect(client.saveSettings).toHaveBeenLastCalledWith(1, null);
    expect(container.textContent).toContain("per-execution token limit is off");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-303: request settings load, validate, save and switch off alongside tokens", async () => {
    let saved: TaskTokenBudgetSettingsView = { version: 4, taskTokenLimit: 1_000_000,
      defaultTaskTokenLimit: 1_000_000, minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1,
      executionRequestLimit: 200, defaultExecutionRequestLimit: 200, minimumExecutionRequestLimit: 1, maximumExecutionRequestLimit: 10_000 };
    const client = { loadSettings: vi.fn(async () => saved),
      saveSettings: vi.fn(async (version: number, taskTokenLimit: number | null, executionRequestLimit?: number | null) =>
        (saved = { ...saved, version: version + 1, taskTokenLimit, executionRequestLimit })) };
    await act(async () => { root.render(<SettingsTokenBudget client={client} />); });
    await settle();
    const input = container.querySelector<HTMLInputElement>("fieldset input[inputmode=numeric]")!;
    const setRequests = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = async () => { await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); await settle(); };
    expect(input.value).toBe("200");
    for (const invalid of ["0", "1.5", "10,001", "bad"]) {
      await setRequests(invalid);
      expect(container.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
    }
    await setRequests("350");
    await submit();
    expect(client.saveSettings).toHaveBeenLastCalledWith(4, 1_000_000, 350);
    await act(async () => { container.querySelector<HTMLInputElement>("fieldset input[type=checkbox]")!.click(); });
    await submit();
    expect(client.saveSettings).toHaveBeenLastCalledWith(5, 1_000_000, null);
    expect(input.disabled).toBe(true);
    client.saveSettings.mockRejectedValueOnce(new Error("stale version"));
    await act(async () => { container.querySelector<HTMLInputElement>("fieldset input[type=checkbox]")!.click(); });
    await submit();
    expect(container.textContent).toContain("could not be saved");
    expect(input.disabled, "failed saves reload the persisted off value").toBe(true);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-334/UI-157: request controls select the file default or explicit Settings and explain when changes apply", async () => {
    let saved: TaskTokenBudgetSettingsView = { version: 4, taskTokenLimit: 10_000_000,
      defaultTaskTokenLimit: 10_000_000, minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1,
      executionRequestLimit: 700, defaultExecutionRequestLimit: 500, minimumExecutionRequestLimit: 1, maximumExecutionRequestLimit: 10_000,
      useDefaultExecutionRequestLimit: false };
    const client = { loadSettings: vi.fn(async () => saved),
      saveSettings: vi.fn(async (version: number, taskTokenLimit: number | null, executionRequestLimit?: number | null, useDefault?: boolean) =>
        (saved = { ...saved, version: version + 1, taskTokenLimit,
          executionRequestLimit: useDefault ? 900 : executionRequestLimit, useDefaultExecutionRequestLimit: useDefault === true })) };
    await act(async () => { root.render(<SettingsTokenBudget client={client} />); });
    await settle();
    expect(container.textContent).toContain("Default 500");
    expect(container.textContent).toContain("Default 10,000,000");
    expect(container.textContent).toContain("without restarting the app");
    expect(container.textContent).toContain("File edits apply after an app restart");
    expect(container.textContent).toContain("retry the Task or start a new Agent turn");
    const input = container.querySelector<HTMLInputElement>("fieldset input[inputmode=numeric]")!;
    const source = container.querySelector<HTMLInputElement>("fieldset input[type=checkbox]")!;
    const submit = async () => { await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    }); await settle(); };
    await act(async () => { source.click(); });
    expect(input.disabled).toBe(true);
    await submit();
    expect(client.saveSettings).toHaveBeenLastCalledWith(4, 10_000_000, undefined, true);
    expect(input.value).toBe("900");
    expect(source.checked).toBe(true);
    await act(async () => {
      source.click();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "500");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await submit();
    expect(client.saveSettings).toHaveBeenLastCalledWith(5, 10_000_000, 500);
    expect(source.checked).toBe(false);
    expect(input.disabled).toBe(false);
  }, { before: [mount], after: [unmount] });
}
