/** ADR-256/P10TOKENS-01: server-authored token usage for one Task — totals, each measured turn and the budget position. The client renders it; it never re-derives counts. */
import {
  CACHE_READ_BUDGET_WEIGHT,
  isSignInContinuation,
  isTaskTokenBudgetContinueAssignment,
  weightedUsageTokens,
  type AssignmentGeneration,
  type JsonObject,
  type TaskTokenBudgetStatus,
  type UsageTelemetryRecord,
} from "../domain/index.js";
import { executionFailureRetryable, preservesRetryAllowance, requiresProviderSignIn, type ExecutionFailure } from "../ports/index.js";
import { activationFailureCause } from "./human-task-retry.js";
import { totals as usageTotals, type UsageCostProvenance } from "./usage-dashboard-projection.js";

/** Token counts by kind; `weightedTokens` is what the budget spends. Mirrors the task-usage.v1 wire schema. */
export interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly weightedTokens: number;
  readonly measurements: number;
}

/** One measured turn (or, for records predating turn IDs, one attempt). */
export interface TurnUsage {
  readonly turnId: string | null;
  readonly attemptId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly firstMeasuredAt: string;
  readonly lastMeasuredAt: string;
  readonly usage: TokenCounts;
}

/** How an assignment generation began. */
export type TaskAttemptTrigger = "dispatch" | "retry" | "humanContinue" | "handover";

/** The durable start-admission record of one generation (ADR-202 activation journal). */
export interface TaskAttemptStart {
  readonly status: "pending" | "retry" | "completed" | "failed";
  readonly startAttempts: number;
  readonly maximumStartAttempts: number;
  readonly executionStarted: boolean;
  readonly reasonCode?: string;
  readonly retryable?: boolean;
}

/** One row of the Task's attempt ledger: an assignment generation and what it spent. */
export interface TaskAttempt {
  readonly generation: number;
  readonly ownerId: string;
  readonly trigger: TaskAttemptTrigger;
  readonly assignedAt: string;
  readonly active: boolean;
  readonly start: TaskAttemptStart | null;
  readonly usage: TokenCounts;
}

/** The server-authored usage view of one Task (task-usage.v1). */
export interface TaskUsageProjection {
  readonly version: 1;
  readonly projectId: string;
  readonly taskId: string;
  readonly generatedAt: string;
  readonly cacheReadWeight: number;
  readonly budget: TaskTokenBudgetStatus;
  readonly totals: TokenCounts;
  readonly turns: readonly TurnUsage[];
  readonly turnsTruncated: boolean;
  readonly attempts: readonly TaskAttempt[];
  readonly retries: { readonly usedWithoutSubmission: number; readonly limit: number } | null;
  readonly resume?: "resumed" | "running" | "notResumable";
  readonly workItemVersion?: number;
  /** ADR-347: what the Task's measured turns cost, labeled as the dashboard labels spend; absent before the first measurement. */
  readonly cost?: { readonly costUsd: string | null; readonly costProvenance: UsageCostProvenance };
}

/** The most recent turns a view carries; older turns stay in the totals. */
export const TASK_USAGE_TURN_LIMIT = 500;

/** Group one Task's increments by turn (records predating turn IDs group by attempt) and add them up. */
export function buildTaskUsage(input: {
  readonly projectId: string;
  readonly taskId: string;
  readonly records: readonly UsageTelemetryRecord[];
  readonly budget: TaskTokenBudgetStatus;
  readonly now: string;
  /** The Task's assignment generations, oldest first; absent when the Task could not be read. */
  readonly assignments?: readonly AssignmentGeneration[];
  /** The latest activation-journal observation per generation. */
  readonly starts?: ReadonlyMap<number, JsonObject>;
  readonly retries?: { readonly usedWithoutSubmission: number; readonly limit: number };
}): TaskUsageProjection {
  const turns = new Map<string, { turnId: string | null; attemptId: string | null; provider: string; model: string;
    firstMeasuredAt: string; lastMeasuredAt: string; usage: MutableCounts }>();
  const totals = emptyCounts();
  const ordered = [...input.records].sort((left, right) => left.measuredAt.localeCompare(right.measuredAt) || left.id.localeCompare(right.id));
  for (const record of ordered) {
    add(totals, record);
    const turnId = record.turnId ?? null;
    const key = JSON.stringify([record.attemptId, turnId]);
    let turn = turns.get(key);
    if (turn === undefined) {
      turn = { turnId, attemptId: record.attemptId, provider: record.provider, model: record.model,
        firstMeasuredAt: record.measuredAt, lastMeasuredAt: record.measuredAt, usage: emptyCounts() };
      turns.set(key, turn);
    }
    turn.lastMeasuredAt = record.measuredAt;
    add(turn.usage, record);
  }
  const all: TurnUsage[] = [...turns.values()].map(turn => ({ ...turn, usage: { ...turn.usage } }));
  const spend = usageTotals(ordered);
  return {
    version: 1,
    projectId: input.projectId,
    taskId: input.taskId,
    generatedAt: input.now,
    cacheReadWeight: CACHE_READ_BUDGET_WEIGHT,
    budget: { ...input.budget },
    totals: { ...totals },
    turns: all.slice(-TASK_USAGE_TURN_LIMIT),
    turnsTruncated: all.length > TASK_USAGE_TURN_LIMIT,
    attempts: taskAttemptLedger(input.assignments ?? [], input.starts ?? new Map(), ordered),
    retries: input.retries === undefined ? null : { ...input.retries },
    ...(ordered.length === 0 ? {} : { cost: { costUsd: spend.costUsd, costProvenance: spend.costProvenance } }),
  };
}

/** The most generations a view carries. */
export const TASK_ATTEMPT_LIMIT = 256;

/**
 * ADR-257: the Task's attempt ledger, rebuilt from durable records on each read.
 * Each assignment generation is a row; its trigger follows from the previous
 * owner and the responsibility marker, its start record from the activation
 * journal, and its tokens are the increments measured from its assignment until
 * the next one.
 */
export function taskAttemptLedger(
  assignments: readonly AssignmentGeneration[],
  starts: ReadonlyMap<number, JsonObject>,
  records: readonly UsageTelemetryRecord[],
): TaskAttempt[] {
  const generations = [...assignments].sort((left, right) => left.generation - right.generation);
  const ledger = generations.map((assignment, index): TaskAttempt & { usage: MutableCounts } => {
    const previous = generations[index - 1];
    const sameOwner = previous !== undefined && previous.owner.kind === assignment.owner.kind && previous.owner.id === assignment.owner.id;
    // Older sign-in continuations have only the failed start receipt. A new owner is still a handover.
    const afterSignIn = sameOwner && (isSignInContinuation(assignment.responsibilityAssignmentId) ||
      requiresProviderSignIn(activationFailureCause(starts.get(previous.generation))));
    const trigger: TaskAttemptTrigger = previous === undefined ? "dispatch"
      : afterSignIn || isTaskTokenBudgetContinueAssignment(assignment.responsibilityAssignmentId) ? "humanContinue"
        : sameOwner ? "retry" : "handover";
    return { generation: assignment.generation, ownerId: assignment.owner.id, trigger, assignedAt: assignment.assignedAt,
      active: assignment.active, start: startRecord(starts.get(assignment.generation)), usage: emptyCounts() };
  });
  for (const record of records) {
    const row = ledger.findLast(candidate => candidate.assignedAt <= record.measuredAt) ?? ledger[0];
    if (row !== undefined) add(row.usage, record);
  }
  return ledger.slice(-TASK_ATTEMPT_LIMIT).map(row => ({ ...row, usage: { ...row.usage } }));
}

/** Read the bounded fields of an activation-journal observation. */
function startRecord(observation: JsonObject | undefined): TaskAttemptStart | null {
  if (observation === undefined) return null;
  const status = observation["status"];
  const attempts = observation["attempt"];
  const maximum = observation["maximumAttempts"];
  if ((status !== "pending" && status !== "retry" && status !== "completed" && status !== "failed") ||
      !Number.isSafeInteger(attempts) || !Number.isSafeInteger(maximum)) return null;
  const saved = observation["failure"];
  const failure = saved && typeof saved === "object" && !Array.isArray(saved) ? saved as unknown as ExecutionFailure : undefined;
  const reasonCode = failure && preservesRetryAllowance(failure.cause) ? failure.cause : observation["reasonCode"];
  return {
    status, startAttempts: attempts as number, maximumStartAttempts: maximum as number,
    executionStarted: observation["executionStarted"] === true,
    ...(typeof reasonCode === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(reasonCode) ? { reasonCode } : {}),
    ...(failure ? { retryable: executionFailureRetryable(failure) } : {}),
  };
}

type MutableCounts = { -readonly [K in keyof TokenCounts]: TokenCounts[K] };

/** Zeroed counts for an accumulator. */
function emptyCounts(): MutableCounts {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, weightedTokens: 0, measurements: 0 };
}

/** Add one increment; an unmeasured count adds nothing. */
function add(counts: MutableCounts, record: UsageTelemetryRecord): void {
  counts.inputTokens += record.inputTokens ?? 0;
  counts.outputTokens += record.outputTokens ?? 0;
  counts.cacheReadTokens += record.cacheReadTokens ?? 0;
  counts.cacheWriteTokens += record.cacheWriteTokens ?? 0;
  counts.reasoningTokens += record.reasoningTokens ?? 0;
  counts.weightedTokens += weightedUsageTokens(record);
  counts.measurements += 1;
}
