/** ADR-256/P10TOKENS-01: authenticated client for a Task's token usage, the user's token budget and the human Continue. Responses are parsed by the shared wire contract; the client never derives counts. */
import type { ConnectionBootstrap } from "../shell/ports.js";
import { parseProjectBudget, parseTaskTokenBudgetSettings, parseTaskUsage, type TaskTokenBudgetSettingsView, type TaskUsageProjection } from "@orchestra/schemas/wire/task-usage";
import { parseTaskAgentToolCalls, type TaskAgentToolCallsView } from "@orchestra/schemas/wire/agent-tools";
import { parseTaskDetail, type TaskDetailView } from "@orchestra/schemas/wire/task-detail";
import type { ProjectBudgetClientPort, TaskUsageClientPort } from "../core/task-usage-port.js";
export type { TaskUsageClientPort } from "../core/task-usage-port.js";
import { serviceRequestFailure } from "./service-request-error.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;

/** Loopback HTTP implementation of the usage and budget client. */
export class TaskUsageClient implements TaskUsageClientPort, ProjectBudgetClientPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Retain the service bootstrap and injected HTTP implementation. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Read one page of complete project history without retrieving Task bodies or Git files. */
  async loadReliability(projectId: string, offset: number, signal?: AbortSignal) {
    if (!IDENTIFIER.test(projectId) || !Number.isSafeInteger(offset) || offset < 0) throw new Error("PROJECT_RELIABILITY_INVALID");
    const { parseProjectReliability } = await import("@orchestra/schemas/wire/project-reliability");
    const path = "/projects/" + encodeURIComponent(projectId) + "/reliability?offset=" + offset;
    return parseProjectReliability(await this.#request("GET", path, undefined, signal), projectId, offset);
  }

  async loadExecution(projectId: string, taskId: string, signal?: AbortSignal) {
    const { parseTaskExecution } = await import("@orchestra/schemas/wire/task-execution");
    return parseTaskExecution(await this.#request("GET", taskPath(projectId, taskId, "execution"), undefined, signal), projectId, taskId);
  }

  async loadTask(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskUsageProjection> {
    return parseTaskUsage(await this.#request("GET", taskPath(projectId, taskId, "usage"), undefined, signal));
  }

  /** ADR-346: the Task's calls to the agents' own MCP servers, for that Task only. */
  async loadAgentToolCalls(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskAgentToolCallsView> {
    return parseTaskAgentToolCalls(await this.#request("GET", taskPath(projectId, taskId, "agent-tool-calls"), undefined, signal), taskId);
  }

  /** ADR-375: the complete item of a Task the cockpit carries as a summary, read when its tab opens. */
  async loadTaskDetail(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskDetailView> {
    return parseTaskDetail(await this.#request("GET", taskPath(projectId, taskId, ""), undefined, signal), taskId);
  }

  async continueTask(projectId: string, taskId: string, tokens: number): Promise<TaskUsageProjection> {
    return parseTaskUsage(await this.#request("POST", taskPath(projectId, taskId, "token-budget/continue"),
      { idempotencyKey: crypto.randomUUID(), tokens }));
  }

  async loadProjectBudget(projectId: string, signal?: AbortSignal) {
    return parseProjectBudget(await this.#request("GET", budgetPath(projectId), undefined, signal), projectId);
  }

  async saveProjectBudget(projectId: string, expectedVersion: number, tokenLimit: number | null, costLimitCents: number | null, reset: boolean) {
    return parseProjectBudget(await this.#request("PUT", budgetPath(projectId),
      { expectedVersion, idempotencyKey: crypto.randomUUID(), tokenLimit, costLimitCents, reset }), projectId);
  }

  async loadSettings(signal?: AbortSignal): Promise<TaskTokenBudgetSettingsView> {
    return parseTaskTokenBudgetSettings(await this.#request("GET", "/settings/token-budget", undefined, signal));
  }

  async saveSettings(expectedVersion: number, taskTokenLimit: number | null, executionRequestLimit?: number | null,
    useDefaultExecutionRequestLimit?: boolean): Promise<TaskTokenBudgetSettingsView> {
    return parseTaskTokenBudgetSettings(await this.#request("PUT", "/settings/token-budget",
      { expectedVersion, idempotencyKey: crypto.randomUUID(), taskTokenLimit,
        ...(executionRequestLimit === undefined ? {} : { executionRequestLimit }),
        ...(useDefaultExecutionRequestLimit === undefined ? {} : { useDefaultExecutionRequestLimit }) }));
  }

  /** Send one authenticated request, refusing redirects and caching. */
  async #request(method: "GET" | "POST" | "PUT", path: string, body?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: "application/json",
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": String(body["idempotencyKey"]) }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, "TASK_USAGE_REFUSED");
    return response.json();
  }
}

function budgetPath(projectId: string): string {
  if (!IDENTIFIER.test(projectId) || projectId === "." || projectId === "..") throw new Error("PROJECT_BUDGET_TARGET_INVALID");
  return `/projects/${encodeURIComponent(projectId)}/budget`;
}

/** Build a validated project Task path. */
function taskPath(projectId: string, taskId: string, suffix: string): string {
  if (!IDENTIFIER.test(projectId) || !IDENTIFIER.test(taskId)) throw new Error("TASK_USAGE_TARGET_INVALID");
  return `/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}${suffix === "" ? "" : `/${suffix}`}`;
}
