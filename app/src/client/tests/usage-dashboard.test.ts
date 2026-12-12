/** REQ-1/FR-COST-003: the dashboard client must bind the browser fetch receiver before the first authenticated read. */
import { expect, it, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { UsageDashboardClient } from "../usage-dashboard.js";
import { TaskUsageClient } from "../task-usage.js";
import { ProjectAgentToolsClient } from "../agent-tools.js";


const bootstrap = {
  serviceBaseUrl: "http://127.0.0.1:49152/",
  sessionAuthorization: "session-token",
  contractVersion: "1.0.0",
  serviceVersion: "0.0.1",
  instanceId: "instance-1",
};

const dashboard = {
  version: 1,
  range: "24h",
  generatedAt: "2026-09-20T12:00:00.000Z",
  summary: {
    requestCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    costProvenance: "unknown",
    unknownCostRequestCount: 0,
    estimatedCostRequestCount: 0,
    providerReportedCostRequestCount: 0,
    localZeroCostRequestCount: 0,
  },
  trends: [],
  providers: [{
    provider: "openrouter",
    requestCount: 1,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costUsd: null,
    costProvenance: "unknown",
    unknownCostRequestCount: 1,
    estimatedCostRequestCount: 0,
    providerReportedCostRequestCount: 0,
    localZeroCostRequestCount: 0,
  }],
  models: [{
    provider: "openrouter",
    model: "example/model",
    requestCount: 1,
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
    costUsd: null,
    costProvenance: "unknown",
    unknownCostRequestCount: 1,
    estimatedCostRequestCount: 0,
    providerReportedCostRequestCount: 0,
    localZeroCostRequestCount: 0,
    pricing: null,
    contextLength: null,
    capabilities: [],
    metadataSource: null,
    metadataUpdatedAt: null,
  }],
};

it("UsageDashboardClient", async () => {
  await assertUICase("binds the default fetch implementation to globalThis", async () => {
    const fetchStub = vi.fn(function (this: typeof globalThis, input: RequestInfo | URL, init?: RequestInit) {
      void input;
      void init;
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(Response.json(dashboard, { headers: { "content-type": "application/json" } }));
    });
    vi.stubGlobal("fetch", fetchStub);

    const result = await new UsageDashboardClient(bootstrap).load("project:one", "24h");

    expect(result.summary.requestCount).toBe(0);
    expect(result.providers[0]?.unknownCostRequestCount).toBe(1);
    expect(result.models[0]?.unknownCostRequestCount).toBe(1);
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(fetchStub.mock.calls[0]?.[1]?.headers).toMatchObject({
      Accept: "application/json",
      "X-Orchestra-Session": "session-token",
    });
  }, { before: [], after: [() => vi.unstubAllGlobals()] });
  await verifyTaskUsageClient();
});

/** Cases merged from task-usage.test.ts to keep the scenario budget: ADR-256/P10TOKENS-01: the Task usage client sends authenticated, replay-keyed commands and admits only wire-valid views. */
async function verifyTaskUsageClient() {
  const bootstrap = { serviceBaseUrl: "http://127.0.0.1:49152/", sessionAuthorization: "session-token",
    contractVersion: "1.0.0", serviceVersion: "0.0.1", instanceId: "instance-1" };
  const view = { version: 1, projectId: "p", taskId: "t", generatedAt: "now", cacheReadWeight: 0.1,
    budget: { limit: 1_000_000, granted: 0, spent: 0, remaining: 1_000_000, reached: false },
    totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, weightedTokens: 0, measurements: 0 },
    turns: [], turnsTruncated: false, attempts: [], retries: null };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const NO_FIXTURES = { before: [], after: [] };
  await assertUICase("FR-COST-003: Task measurements are local, cancellable and bound to both project and Task", async () => {
    const body = { projectId: "p", taskId: "task:1", partial: false, helpers: [] };
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) => json(body));
    const client = new TaskUsageClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    const signal = new AbortController().signal;
    expect(await client.loadExecution("p", "task:1", signal)).toEqual(body);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:49152/projects/p/tasks/task%3A1/execution");
    expect(init?.signal).toBe(signal);
    expect((init?.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
    await expect(client.loadExecution("p", "task:2")).rejects.toThrow("TASK_EXECUTION_INVALID");
    await expect(client.loadExecution("other", "task:1")).rejects.toThrow("TASK_EXECUTION_INVALID");
  }, NO_FIXTURES);

  await assertUICase("FR-COST-003: project budget reads bind the project and edits carry a versioned replay key", async () => {
    const summary = { projectId: "p:one", version: 3, tokenLimit: 10_000, costLimitCents: null, tokens: 500,
      microUsd: 1_000, unpriced: 1, startedAt: "2026-11-15T00:00:00.000Z", reached: false };
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) => json(summary));
    const client = new TaskUsageClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    expect(await client.loadProjectBudget("p:one")).toEqual(summary);
    await expect(client.loadProjectBudget("p:other")).rejects.toThrow("PROJECT_BUDGET_INVALID");
    await client.saveProjectBudget("p:one", 3, 50_000, 100, true);
    const [url, init] = fetch.mock.calls[2]!;
    const body = JSON.parse(String(init!.body));
    expect(String(url)).toBe("http://127.0.0.1:49152/projects/p%3Aone/budget");
    expect(body).toMatchObject({ expectedVersion: 3, tokenLimit: 50_000, costLimitCents: 100, reset: true });
    expect((init!.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.idempotencyKey);
    expect((init!.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
  }, NO_FIXTURES);
  await assertUICase("ADR-303: request settings use the authenticated versioned token-budget endpoint", async () => {
    const settings = { version: 2, taskTokenLimit: 1_000_000, defaultTaskTokenLimit: 1_000_000,
      minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1,
      executionRequestLimit: null, defaultExecutionRequestLimit: 200, minimumExecutionRequestLimit: 1, maximumExecutionRequestLimit: 10_000 };
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) => json(settings));
    const client = new TaskUsageClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    expect((await client.saveSettings(1, 1_000_000, null)).executionRequestLimit).toBeNull();
    const [url, init] = fetch.mock.calls[0]!;
    const body = JSON.parse(String(init!.body));
    expect(String(url)).toBe("http://127.0.0.1:49152/settings/token-budget");
    expect(body).toMatchObject({ expectedVersion: 1, taskTokenLimit: 1_000_000, executionRequestLimit: null });
    expect((init!.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.idempotencyKey);
    expect((init!.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
    await client.saveSettings(2, 1_000_000, undefined, true);
    const useFile = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    expect(useFile.useDefaultExecutionRequestLimit).toBe(true);
    expect(useFile).not.toHaveProperty("executionRequestLimit");
  }, NO_FIXTURES);
  await assertUICase("reads a Task's usage and continues it with a matching replay key", async () => {
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) => json(view));
    const client = new TaskUsageClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    expect((await client.loadTask("p", "t")).budget.remaining).toBe(1_000_000);
    expect(String(fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:49152/projects/p/tasks/t/usage");
    fetch.mockResolvedValueOnce(json({ ...view, resume: "resumed" }));
    expect((await client.continueTask("p", "t", 1_000_000)).resume).toBe("resumed");
    const [url, init] = fetch.mock.calls[1]!;
    expect(String(url)).toBe("http://127.0.0.1:49152/projects/p/tasks/t/token-budget/continue");
    const body = JSON.parse(String(init!.body));
    expect(body.tokens).toBe(1_000_000);
    expect((init!.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.idempotencyKey);
    expect((init!.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
  }, NO_FIXTURES);
  await assertUICase("P10TOOLCALLS-01/ADR-346: a Task's own-tool calls are read for that Task only and parsed by the shared contract", async () => {
    const calls = { workItemId: "t", truncated: false, calls: [{ server: "github", tool: "create_issue", calls: 2, failed: 1,
      lastAt: "2026-10-03T12:03:00.000Z", lastOutcome: "failed", lastReasonCode: "TOOL_NOT_FOUND", blocked: true }] };
    const fetch = vi.fn(async (_url: URL, _init?: RequestInit) => json(calls));
    const client = new TaskUsageClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    expect(await client.loadAgentToolCalls("p", "t")).toEqual(calls);
    expect(String(fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:49152/projects/p/tasks/t/agent-tool-calls");
    expect((fetch.mock.calls[0]![1]!.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
    for (const body of [{ ...calls, workItemId: "other" }, { ...calls, extra: true },
      { ...calls, calls: [{ ...calls.calls[0], failed: 3 }] }, { ...calls, calls: [{ ...calls.calls[0], server: "bad name" }] },
      { ...calls, calls: Array.from({ length: 101 }, (_, index) => ({ ...calls.calls[0], tool: `tool_${index}` })) }]) {
      const bad = new TaskUsageClient(bootstrap, vi.fn(async () => json(body)) as unknown as typeof globalThis.fetch);
      await expect(bad.loadAgentToolCalls("p", "t")).rejects.toThrow("TASK_AGENT_TOOL_CALLS_INVALID");
    }
    await expect(client.loadAgentToolCalls("../p", "t")).rejects.toThrow("TASK_USAGE_TARGET_INVALID");
  }, NO_FIXTURES);
  await assertUICase("P10TOOLCALLS-01/ADR-346/NFR-SEC-001: the blocked servers load and save under their version and name only typed refusals", async () => {
    const view = { version: 1, blocked: [], servers: [{ name: "github", firstSeenAt: "2026-10-03T12:00:00.000Z", blocked: false }],
      limits: { blocked: 64, name: 128 } };
    const fetch = vi.fn(async (_url: URL, init?: RequestInit) => json(init?.method === "PUT"
      ? { ...view, version: 2, blocked: ["github"], servers: [{ ...view.servers[0], blocked: true }] } : view));
    const client = new ProjectAgentToolsClient(bootstrap, fetch as unknown as typeof globalThis.fetch);
    expect(await client.load("project:one")).toEqual(view);
    expect(String(fetch.mock.calls[0]![0])).toBe("http://127.0.0.1:49152/projects/project%3Aone/agent-tools");
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", cache: "no-store" });
    expect((await client.save("project:one", 1, ["github"])).blocked).toEqual(["github"]);
    const [, init] = fetch.mock.calls[1]!;
    const body = JSON.parse(String(init!.body));
    expect(body).toMatchObject({ expectedVersion: 1, blocked: ["github"] });
    expect((init!.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.idempotencyKey);
    for (const [status, response, code] of [[400, { code: "AGENT_TOOLS_NAME_RESERVED" }, "AGENT_TOOLS_NAME_RESERVED"],
      [409, { code: "AGENT_TOOLS_CHANGED" }, "AGENT_TOOLS_CHANGED"], [400, { code: "SOMETHING_ELSE" }, "AGENT_TOOLS_REFUSED"],
      [500, "private payload", "AGENT_TOOLS_REFUSED"]] as const) {
      const refused = new ProjectAgentToolsClient(bootstrap, vi.fn(async () => typeof response === "string" ? new Response(response, { status })
        : json(response, status)) as unknown as typeof globalThis.fetch);
      await expect(refused.save("project:one", 1, [])).rejects.toThrow(code);
    }
    for (const bad of [{ ...view, version: -1 }, { ...view, blocked: ["github"] }, { ...view, extra: true },
      { ...view, servers: [view.servers[0], view.servers[0]] }]) {
      await expect(new ProjectAgentToolsClient(bootstrap, vi.fn(async () => json(bad)) as unknown as typeof globalThis.fetch).load("p"))
        .rejects.toThrow("AGENT_TOOLS_INVALID");
    }
  }, NO_FIXTURES);
  await assertUICase("rejects invalid targets, refused requests and malformed views", async () => {
    const client = new TaskUsageClient(bootstrap, vi.fn(async () => json({ ...view, turns: "bad" })) as unknown as typeof globalThis.fetch);
    await expect(client.loadTask("../p", "t")).rejects.toThrow("TASK_USAGE_TARGET_INVALID");
    await expect(client.loadTask("p", "t")).rejects.toThrow("TASK_USAGE_INVALID");
    const refused = new TaskUsageClient(bootstrap, vi.fn(async () => json({}, 409)) as unknown as typeof globalThis.fetch);
    await expect(refused.saveSettings(0, 1_000_000)).rejects.toThrow("TASK_USAGE_REFUSED");
  }, NO_FIXTURES);
}
