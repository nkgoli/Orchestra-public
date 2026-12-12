/** ADR-256/P10TOKENS-01: shared Task usage and token-budget wire parsers. The generated shape check is the only DTO; the client renders what the service authored. */

import projectBudget from './project-budget.v1.validator.mjs';
import taskUsage from './task-usage.v1.validator.mjs';
import tokenBudgetSettings from './token-budget-settings.v1.validator.mjs';

/** Validate one Task's usage projection (or a Continue response) and return a detached copy. */
export function parseTaskUsage(value) {
  if (!taskUsage(value)) throw new Error('TASK_USAGE_INVALID');
  return structuredClone(value);
}

/** Validate the token budget settings view and return a detached copy. */
export function parseTaskTokenBudgetSettings(value) {
  if (!tokenBudgetSettings(value)) throw new Error('TASK_TOKEN_BUDGET_SETTINGS_INVALID');
  return structuredClone(value);
}

/** Refuse an otherwise valid result for a previous project. */
export function parseProjectBudget(value, projectId) {
  if (!projectBudget(value) || value.projectId !== projectId ||
    (value.startedAt !== null && !Number.isFinite(Date.parse(value.startedAt)))) throw new Error('PROJECT_BUDGET_INVALID');
  return structuredClone(value);
}
