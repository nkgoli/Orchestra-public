/** ADR-256: the user's Task token budget — event-backed settings and human grants, spend read from usage telemetry, and one admission check every automatic layer uses. */
import {
  TASK_TOKEN_BUDGET_REACHED,
  DEFAULT_EXECUTION_REQUEST_LIMIT,
  DEFAULT_TASK_TOKEN_LIMIT,
  FORMER_DEFAULT_EXECUTION_REQUEST_LIMIT,
  FORMER_DEFAULT_TASK_TOKEN_LIMIT,
  defaultTaskTokenBudgetSettings,
  parseTaskTokenGrant,
  parseTaskTokenLimit,
  parseExecutionRequestLimit,
  taskTokenBudgetStatus,
  weightedUsageTokens,
  type JsonObject,
  type TaskTokenBudgetSettings,
  type TaskTokenBudgetStatus,
} from "../domain/index.js";
import { ExecutionFailureError } from "../ports/index.js";
import type { ClockPort, EventStorePort, IdGeneratorPort, UsageTelemetryStorePort } from "../ports/index.js";

const SETTINGS_AGGREGATE = "task_token_budget_settings";
/** ADR-353: a Task's grants record no feed position; their IDs start with the project's, so an archive finds them by prefix. */
export const TASK_TOKEN_GRANT_AGGREGATE_TYPE = "task_token_budget";
const GRANT_AGGREGATE = TASK_TOKEN_GRANT_AGGREGATE_TYPE;

/** Coordinates of one Task's budget. */
export interface TaskTokenBudgetScope {
  readonly tenantId: string;
  readonly projectId: string;
  readonly taskId: string;
}

/** A human command's identity and replay fence. */
export interface TaskTokenBudgetCommand {
  readonly subjectId: string;
  readonly correlationId: string;
  readonly idempotencyKey: string;
}

/** Tracks spend within one running turn so the budget can act before the turn ends. */
export interface TaskTokenTurnGuard {
  /** Tokens left when the turn started; null when the budget is off. */
  readonly remainingAtStart: number | null;
  /** Add one measured increment; true once the Task has reached its budget. */
  add(usage: {
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens?: number | null | undefined;
  }): boolean;
}

/** The user's budget. Only a human command changes the limit or grants tokens; no agent path does. */
export class TaskTokenBudgetService {
  /** Settings belong to the local human owner; spend comes from the per-Task telemetry. */
  constructor(private readonly deps: {
    readonly events: EventStorePort;
    readonly usage: Pick<UsageTelemetryStorePort, "readTask">;
    readonly clock: ClockPort;
    readonly ids: IdGeneratorPort;
    readonly settingsOwner: { readonly tenantId: string; readonly subjectId: string };
    /** Current durable assignment boundary; an explicit retry creates a fresh execution budget. */
    readonly executionStartedAt?: (scope: TaskTokenBudgetScope) => Promise<string | null>;
    /** ADR-334: the admitted limits.json value, or the standard request default. */
    readonly defaultExecutionRequestLimit?: () => number;
  }) {}

  /** The limit in force, with its settings version for optimistic updates. */
  async settings(): Promise<TaskTokenBudgetSettings> {
    const [latest] = await this.deps.events.loadAggregate({ tenantId: this.deps.settingsOwner.tenantId,
      aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId, limit: 1 });
    const defaultRequests = parseExecutionRequestLimit(this.deps.defaultExecutionRequestLimit?.() ?? DEFAULT_EXECUTION_REQUEST_LIMIT);
    if (latest === undefined) return { ...defaultTaskTokenBudgetSettings(), executionRequestLimit: defaultRequests };
    const payload = latest.payload as { taskTokenLimit?: unknown; executionRequestLimit?: unknown; useDefaultExecutionRequestLimit?: unknown;
      useDefaultTaskTokenLimit?: unknown };
    // ADR-338: a record from before the token flag saved whatever defaults the form showed, so those former defaults follow
    // today's; any other value the person chose, and off, stays.
    const earlier = typeof payload.useDefaultTaskTokenLimit !== "boolean";
    const useDefaultTaskTokenLimit = payload.useDefaultTaskTokenLimit === true ||
      earlier && payload.taskTokenLimit === FORMER_DEFAULT_TASK_TOKEN_LIMIT;
    const useDefaultExecutionRequestLimit = payload.useDefaultExecutionRequestLimit === true || payload.executionRequestLimit === undefined ||
      earlier && payload.executionRequestLimit === FORMER_DEFAULT_EXECUTION_REQUEST_LIMIT;
    return { version: latest.aggregate.sequence,
      taskTokenLimit: useDefaultTaskTokenLimit ? DEFAULT_TASK_TOKEN_LIMIT
        : parseTaskTokenLimit(payload.taskTokenLimit === undefined ? null : payload.taskTokenLimit),
      executionRequestLimit: useDefaultExecutionRequestLimit ? defaultRequests : parseExecutionRequestLimit(payload.executionRequestLimit),
      useDefaultExecutionRequestLimit };
  }

  /** Replace the limit (null switches the budget off) under the settings version fence. */
  async updateSettings(command: TaskTokenBudgetCommand & { readonly expectedVersion: number; readonly taskTokenLimit: unknown;
    readonly executionRequestLimit?: unknown; readonly useDefaultExecutionRequestLimit?: unknown }): Promise<TaskTokenBudgetSettings> {
    const taskTokenLimit = parseTaskTokenLimit(command.taskTokenLimit);
    // ADR-338, as ADR-327 does for Limits: a token limit at today's default follows the default, so a later default reaches it.
    const useDefaultTaskTokenLimit = taskTokenLimit === DEFAULT_TASK_TOKEN_LIMIT;
    if (command.useDefaultExecutionRequestLimit !== undefined && typeof command.useDefaultExecutionRequestLimit !== "boolean" ||
        command.useDefaultExecutionRequestLimit === true && command.executionRequestLimit !== undefined) {
      throw Object.assign(new Error("EXECUTION_REQUEST_LIMIT_SOURCE_INVALID"), { statusCode: 400 });
    }
    const current = await this.settings();
    // Older clients omit the new field; preserve the saved value and their original replay fingerprint.
    const requestUpdate = command.executionRequestLimit === undefined ? {} : { executionRequestLimit: parseExecutionRequestLimit(command.executionRequestLimit) };
    const executionRequestLimit = command.executionRequestLimit === undefined
      ? current.executionRequestLimit : parseExecutionRequestLimit(command.executionRequestLimit);
    const useDefaultExecutionRequestLimit = command.useDefaultExecutionRequestLimit ??
      (command.executionRequestLimit === undefined && current.useDefaultExecutionRequestLimit === true);
    const requestSourceUpdate = command.useDefaultExecutionRequestLimit === undefined ? {} :
      { useDefaultExecutionRequestLimit: command.useDefaultExecutionRequestLimit };
    const result = await this.deps.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: JSON.stringify({ taskTokenLimit, expectedVersion: command.expectedVersion, ...requestUpdate, ...requestSourceUpdate }),
      expectedVersion: command.expectedVersion,
      event: {
        id: this.deps.ids.nextId(), schema: "orchestra.taskTokenBudgetSettings.event.v1",
        tenantId: this.deps.settingsOwner.tenantId, aggregateType: SETTINGS_AGGREGATE, aggregateId: this.deps.settingsOwner.subjectId,
        occurredAt: this.deps.clock.now(), actor: { kind: "human", id: command.subjectId }, correlationId: command.correlationId,
        classification: ["internal"],
        payload: { taskTokenLimit, executionRequestLimit, useDefaultExecutionRequestLimit, useDefaultTaskTokenLimit } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("TASK_TOKEN_BUDGET_SETTINGS_CHANGED"), { statusCode: 409 });
    }
    return this.settings();
  }

  /** Record a human grant of additional tokens for one Task; a replayed command is idempotent. */
  async grant(scope: TaskTokenBudgetScope, command: TaskTokenBudgetCommand & { readonly tokens: unknown }): Promise<TaskTokenBudgetStatus> {
    const tokens = parseTaskTokenGrant(command.tokens);
    const aggregateId = grantAggregateId(scope);
    const history = await this.deps.events.loadAggregate({ tenantId: scope.tenantId, aggregateType: GRANT_AGGREGATE, aggregateId, limit: 1 });
    const result = await this.deps.events.append({
      idempotencyKey: command.idempotencyKey,
      idempotencyFingerprint: JSON.stringify({ ...scope, tokens }),
      expectedVersion: history[0]?.aggregate.sequence ?? 0,
      event: {
        id: this.deps.ids.nextId(), schema: "orchestra.taskTokenBudgetGrant.event.v1",
        tenantId: scope.tenantId, aggregateType: GRANT_AGGREGATE, aggregateId,
        occurredAt: this.deps.clock.now(), actor: { kind: "human", id: command.subjectId }, correlationId: command.correlationId,
        classification: ["internal"], payload: { taskId: scope.taskId, tokens } as unknown as JsonObject,
      },
    });
    if (result.status !== "appended" && result.status !== "deduplicated") {
      throw Object.assign(new Error("TASK_TOKEN_BUDGET_GRANT_CONFLICT"), { statusCode: 409 });
    }
    return this.status(scope);
  }

  /** The current execution's budget position; historical usage remains in the Task usage view. */
  async status(scope: TaskTokenBudgetScope): Promise<TaskTokenBudgetStatus> {
    const [settings, grants, records, startedAt] = await Promise.all([
      this.settings(),
      this.deps.events.loadAggregate({ tenantId: scope.tenantId, aggregateType: GRANT_AGGREGATE, aggregateId: grantAggregateId(scope) }),
      this.deps.usage.readTask(scope),
      this.deps.executionStartedAt?.(scope) ?? Promise.resolve(null),
    ]);
    const granted = grants.reduce((sum, event) => sum + Number((event.payload as { tokens?: unknown }).tokens ?? 0), 0);
    const spent = records.reduce((sum, record) => sum + (startedAt === null || record.measuredAt >= startedAt ? weightedUsageTokens(record) : 0), 0);
    return taskTokenBudgetStatus({ limit: settings.taskTokenLimit, granted, spent });
  }

  /** Refuse to start a turn for a Task at its budget, with a typed failure no automatic layer retries. */
  async assertAvailable(scope: TaskTokenBudgetScope): Promise<TaskTokenBudgetStatus> {
    const status = await this.status(scope);
    if (status.reached) throw budgetReached(scope.taskId, "admission");
    return status;
  }

  /** Start tracking a running turn from the Task's current position. */
  async turnGuard(scope: TaskTokenBudgetScope): Promise<TaskTokenTurnGuard> {
    const status = await this.status(scope);
    let spentInTurn = 0;
    return {
      remainingAtStart: status.remaining,
      add(usage) {
        if (status.remaining === null) return false;
        spentInTurn += weightedUsageTokens({ ...usage, cacheWriteTokens: usage.cacheWriteTokens ?? null });
        return spentInTurn >= status.remaining;
      },
    };
  }
}

/** The typed pause outcome. `recovery: "none"` keeps every automatic layer from retrying or resuming it. */
export function budgetReached(taskId: string, stage: "admission" | "execution"): ExecutionFailureError {
  return new ExecutionFailureError({
    version: 1,
    cause: TASK_TOKEN_BUDGET_REACHED,
    stage,
    effect: stage === "admission" ? "notStarted" : "uncertain",
    recovery: "none",
    identity: { taskId },
  });
}

/** One grant aggregate per project Task. */
function grantAggregateId(scope: TaskTokenBudgetScope): string {
  return `${scope.projectId}:${scope.taskId}`;
}

