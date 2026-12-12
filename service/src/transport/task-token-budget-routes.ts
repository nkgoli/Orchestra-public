/** ADR-256: the human's Task token budget over HTTP — the configurable limit, a Task's usage and budget position, and the human-only Continue that grants tokens and resumes the same owner. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  CACHE_READ_BUDGET_WEIGHT,
  DEFAULT_TASK_TOKEN_LIMIT,
  MAX_TASK_TOKEN_LIMIT,
  MIN_TASK_TOKEN_LIMIT,
  DEFAULT_EXECUTION_REQUEST_LIMIT,
  MIN_EXECUTION_REQUEST_LIMIT,
  MAX_EXECUTION_REQUEST_LIMIT,
  type TaskTokenBudgetSettings,
} from "../domain/index.js";
import type { TaskUsageProjection } from "@orchestra/schemas/wire/task-usage";
import type { AuthenticatedSubject } from "./auth.js";

/** The outcome of a human Continue: tokens are granted, then the paused Task is resumed when it is not already running. */
export interface TaskTokenBudgetContinueResult {
  /** `resumed`: a same-owner retry was committed; `running`: the live turn keeps going; `notResumable`: the Task is not an in-progress agent Task. */
  readonly resume: NonNullable<TaskUsageProjection["resume"]>;
  readonly workItemVersion?: number;
}

export interface TaskTokenBudgetRouteDependencies {
  readonly projectBudget?: Pick<import("../application/index.js").ProjectBudgetService, "read" | "set">;
  readonly budget: {
    settings(): Promise<TaskTokenBudgetSettings>;
    updateSettings(command: { readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string;
      readonly expectedVersion: number; readonly taskTokenLimit: unknown; readonly executionRequestLimit?: unknown;
      readonly useDefaultExecutionRequestLimit?: unknown }): Promise<TaskTokenBudgetSettings>;
  };
  /** The service-authored usage and budget view for one Task. */
  taskUsage(scope: { readonly tenantId: string; readonly projectId: string; readonly taskId: string }): Promise<TaskUsageProjection>;
  taskExecution(projectId: string, taskId: string): Promise<import("@orchestra/schemas/wire/task-execution").TaskExecutionView>;
  /** Grant tokens and resume the exact paused Task under the human's authority. */
  continueTask(input: { readonly projectId: string; readonly workItemId: string; readonly tokens: unknown;
    readonly subjectId: string; readonly correlationId: string; readonly idempotencyKey: string }): Promise<TaskTokenBudgetContinueResult>;
  /** Local human session only; a project, when named, must be registered. */
  authorize(subject: AuthenticatedSubject, projectId?: string): boolean | Promise<boolean>;
}

/** Register the budget settings, per-Task usage and Continue routes. */
export function registerTaskTokenBudgetRoutes(server: FastifyInstance, dependencies: TaskTokenBudgetRouteDependencies): void {
  /** Require the local human session; agent endpoint credentials never change a budget. */
  const authorize = async (request: FastifyRequest, projectId?: string): Promise<void> => {
    if (request.orchestraAuth.method !== "localSession" || !await dependencies.authorize(request.orchestraAuth, projectId)) {
      throw failure(projectId === undefined ? "TASK_TOKEN_BUDGET_AUTHORITY_REQUIRED" : "TASK_TOKEN_BUDGET_NOT_FOUND", projectId === undefined ? 403 : 404);
    }
  };
  /** Settings plus the bounds and weighting the client renders. */
  const settingsView = (settings: TaskTokenBudgetSettings) => ({
    ...settings,
    defaultTaskTokenLimit: DEFAULT_TASK_TOKEN_LIMIT,
    minimumTaskTokenLimit: MIN_TASK_TOKEN_LIMIT,
    maximumTaskTokenLimit: MAX_TASK_TOKEN_LIMIT,
    cacheReadWeight: CACHE_READ_BUDGET_WEIGHT,
    defaultExecutionRequestLimit: DEFAULT_EXECUTION_REQUEST_LIMIT,
    minimumExecutionRequestLimit: MIN_EXECUTION_REQUEST_LIMIT,
    maximumExecutionRequestLimit: MAX_EXECUTION_REQUEST_LIMIT,
  });
  const projectBudget = dependencies.projectBudget;
  if (projectBudget) {
    const projectScope = async (request: FastifyRequest) => {
      const { projectId } = object(request.params);
      if (!identifier(projectId) || Object.keys(object(request.query ?? {})).length) throw invalid();
      await authorize(request, projectId as string);
      return { tenantId: request.orchestraAuth.tenantId, projectId: projectId as string };
    };
    server.get("/projects/:projectId/budget", async request => projectBudget.read(await projectScope(request)));
    server.put("/projects/:projectId/budget", async request => {
      const scope = await projectScope(request);
      const body = object(request.body);
      keys(body, ["expectedVersion", "idempotencyKey", "tokenLimit", "costLimitCents", "reset"]);
      if (!Number.isSafeInteger(body.expectedVersion) || typeof body.reset !== "boolean") throw invalid();
      return projectBudget.set(scope, { subjectId: request.orchestraAuth.subjectId, idempotencyKey: replayKey(request, body),
        expectedVersion: body.expectedVersion as number, tokenLimit: body.tokenLimit,
        costLimitCents: body.costLimitCents, reset: body.reset });
    });
  }
  server.get("/settings/token-budget", async (request) => {
    await authorize(request);
    return settingsView(await dependencies.budget.settings());
  });
  server.put("/settings/token-budget", async (request) => {
    await authorize(request);
    const body = object(request.body);
    keys(body, ["expectedVersion", "idempotencyKey", "taskTokenLimit", "executionRequestLimit", "useDefaultExecutionRequestLimit"]);
    if (!Number.isSafeInteger(body["expectedVersion"]) || Number(body["expectedVersion"]) < 0 || !("taskTokenLimit" in body)) throw invalid();
    if (body["useDefaultExecutionRequestLimit"] !== undefined && typeof body["useDefaultExecutionRequestLimit"] !== "boolean") throw invalid();
    return settingsView(await dependencies.budget.updateSettings({ subjectId: request.orchestraAuth.subjectId,
      correlationId: request.orchestraCorrelationId, idempotencyKey: replayKey(request, body),
      expectedVersion: Number(body["expectedVersion"]), taskTokenLimit: body["taskTokenLimit"],
      ...(body["executionRequestLimit"] === undefined ? {} : { executionRequestLimit: body["executionRequestLimit"] }),
      ...(body["useDefaultExecutionRequestLimit"] === undefined ? {} : { useDefaultExecutionRequestLimit: body["useDefaultExecutionRequestLimit"] }) }));
  });
  server.get("/projects/:projectId/tasks/:workItemId/execution", async (request) => {
    const { projectId, workItemId } = taskParams(request);
    await authorize(request, projectId);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return dependencies.taskExecution(projectId, workItemId);
  });
  server.get("/projects/:projectId/tasks/:workItemId/usage", async (request) => {
    const { projectId, workItemId } = taskParams(request);
    await authorize(request, projectId);
    if (Object.keys(object(request.query ?? {})).length > 0) throw invalid();
    return dependencies.taskUsage({ tenantId: request.orchestraAuth.tenantId, projectId, taskId: workItemId });
  });
  server.post("/projects/:projectId/tasks/:workItemId/token-budget/continue", async (request) => {
    const { projectId, workItemId } = taskParams(request);
    await authorize(request, projectId);
    const body = object(request.body);
    keys(body, ["idempotencyKey", "tokens"]);
    const result = await dependencies.continueTask({ projectId, workItemId, tokens: body["tokens"], subjectId: request.orchestraAuth.subjectId,
      correlationId: request.orchestraCorrelationId, idempotencyKey: replayKey(request, body) });
    const usage = await dependencies.taskUsage({ tenantId: request.orchestraAuth.tenantId, projectId, taskId: workItemId });
    return { ...usage, resume: result.resume, ...(result.workItemVersion === undefined ? {} : { workItemVersion: result.workItemVersion }) };
  });
}

/** Read and validate the project and Task path parameters. */
function taskParams(request: FastifyRequest): { readonly projectId: string; readonly workItemId: string } {
  const params = object(request.params);
  keys(params, ["projectId", "workItemId"]);
  if (!identifier(params["projectId"]) || !identifier(params["workItemId"])) throw invalid();
  return { projectId: params["projectId"] as string, workItemId: params["workItemId"] as string };
}

/** The header and body replay keys must match. */
function replayKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const key = body["idempotencyKey"];
  if (typeof key !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(key) || request.headers["idempotency-key"] !== key) throw invalid();
  return key;
}

/** Require a JSON object. */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

/** Reject unrecognized fields. */
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid();
}

/** A bounded identifier. */
function identifier(value: unknown): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value);
}

/** Typed request failure. */
function failure(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { statusCode });
}

/** Malformed budget requests are client errors. */
function invalid(): Error {
  return failure("TASK_TOKEN_BUDGET_REQUEST_INVALID", 400);
}
