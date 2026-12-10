/** ADR-308: a user-set ceiling on the budget-weighted tokens one Task execution may spend. It is a safety limit, never an estimate, and only a human changes it. */

/** The default ceiling in budget-weighted tokens (cache reads count at a tenth). */
export const DEFAULT_TASK_TOKEN_LIMIT = 10_000_000;
/** Bounds for a user-set limit or grant, so a typo cannot mean "unlimited" or "zero". */
export const MIN_TASK_TOKEN_LIMIT = 10_000;
export const MAX_TASK_TOKEN_LIMIT = 10_000_000_000;

/** ADR-303: human-set model requests per execution; null explicitly disables the ceiling. */
export const DEFAULT_EXECUTION_REQUEST_LIMIT = 500;
export const MIN_EXECUTION_REQUEST_LIMIT = 1;
export const MAX_EXECUTION_REQUEST_LIMIT = 10_000;
/**
 * ADR-338: the defaults before 2026-10-02. Earlier Token budget saves stored the numbers the form showed, so a record from
 * before ADR-338 holding one of these follows today's default instead.
 */
export const FORMER_DEFAULT_TASK_TOKEN_LIMIT = 1_000_000;
export const FORMER_DEFAULT_EXECUTION_REQUEST_LIMIT = 200;

/** User settings: `taskTokenLimit: null` switches the budget off. */
export interface TaskTokenBudgetSettings {
  readonly version: number;
  readonly taskTokenLimit: number | null;
  readonly executionRequestLimit: number | null;
  /** ADR-334: resolve the request ceiling from limits.json/default instead of a saved override. */
  readonly useDefaultExecutionRequestLimit?: boolean;
}

/** A Task's position against its budget. */
export interface TaskTokenBudgetStatus {
  /** The user's limit when the Task is measured; null when the budget is off. */
  readonly limit: number | null;
  /** Tokens humans granted this Task beyond the limit. */
  readonly granted: number;
  /** Budget-weighted tokens spent in the current assignment execution. */
  readonly spent: number;
  /** Tokens left before the Task pauses; null when the budget is off. */
  readonly remaining: number | null;
  readonly reached: boolean;
}

/** The reason every automatic layer refuses to start or continue a Task over budget. */
export const TASK_TOKEN_BUDGET_REACHED = "TASK_TOKEN_BUDGET_REACHED";

/** Settings in force when nothing has been saved. */
export function defaultTaskTokenBudgetSettings(): TaskTokenBudgetSettings {
  return { version: 0, taskTokenLimit: DEFAULT_TASK_TOKEN_LIMIT, executionRequestLimit: DEFAULT_EXECUTION_REQUEST_LIMIT,
    useDefaultExecutionRequestLimit: true };
}

/** Validate the human's inference-request ceiling independently of the token budget. */
export function parseExecutionRequestLimit(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_EXECUTION_REQUEST_LIMIT || value > MAX_EXECUTION_REQUEST_LIMIT) {
    throw Object.assign(new Error("EXECUTION_REQUEST_LIMIT_INVALID"), { statusCode: 400 });
  }
  return value;
}

/** Validate a user-supplied limit: a bounded integer, or null for off. */
export function parseTaskTokenLimit(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_TASK_TOKEN_LIMIT || value > MAX_TASK_TOKEN_LIMIT) {
    throw Object.assign(new Error("TASK_TOKEN_BUDGET_LIMIT_INVALID"), { statusCode: 400 });
  }
  return value;
}

/** Validate a human grant of additional tokens. */
export function parseTaskTokenGrant(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < MIN_TASK_TOKEN_LIMIT || value > MAX_TASK_TOKEN_LIMIT) {
    throw Object.assign(new Error("TASK_TOKEN_BUDGET_GRANT_INVALID"), { statusCode: 400 });
  }
  return value;
}

/** Combine the limit, human grants and spend into the Task's budget position. */
export function taskTokenBudgetStatus(input: {
  readonly limit: number | null;
  readonly granted: number;
  readonly spent: number;
}): TaskTokenBudgetStatus {
  if (input.limit === null) return { limit: null, granted: input.granted, spent: input.spent, remaining: null, reached: false };
  const remaining = Math.max(0, input.limit + input.granted - input.spent);
  return { limit: input.limit, granted: input.granted, spent: input.spent, remaining, reached: remaining === 0 };
}

const CONTINUE_ASSIGNMENT_MARKER = ":token-budget-continue:";

/** The responsibility ID of a human budget Continue, so Manager retry accounting starts fresh after it. */
export function taskTokenBudgetContinueAssignmentId(workItemId: string, agentId: string, commandId: string): string {
  return `responsibility:${workItemId}:${agentId}${CONTINUE_ASSIGNMENT_MARKER}${commandId}`;
}

/** True for an assignment a human budget Continue created. */
export function isTaskTokenBudgetContinueAssignment(responsibilityAssignmentId: string): boolean {
  return responsibilityAssignmentId.includes(CONTINUE_ASSIGNMENT_MARKER);
}
