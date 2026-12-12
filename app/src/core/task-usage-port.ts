/** Authenticated Task token usage and budget operations supplied to presentation views. */
import type { ProjectBudgetView, TaskTokenBudgetSettingsView, TaskUsageProjection } from "@orchestra/schemas/wire/task-usage";
import type { TaskAgentToolCallsView } from "@orchestra/schemas/wire/agent-tools";
import type { TaskDetailView } from "@orchestra/schemas/wire/task-detail";

export interface ProjectBudgetClientPort {
  loadProjectBudget(projectId: string, signal?: AbortSignal): Promise<ProjectBudgetView>;
  saveProjectBudget(projectId: string, expectedVersion: number, tokenLimit: number | null,
    costLimitCents: number | null, reset: boolean): Promise<ProjectBudgetView>;
}

export interface TaskUsageClientPort {
  /** Read retained timing only after the human opens the breakdown. */
  loadExecution?(projectId: string, taskId: string, signal?: AbortSignal): Promise<import("@orchestra/schemas/wire/task-execution").TaskExecutionView>;
  /** Read one Task's turns, totals and budget position. */
  loadTask(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskUsageProjection>;
  /** ADR-346: one Task's calls to the agents' own MCP servers, by server and tool. */
  loadAgentToolCalls?(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskAgentToolCallsView>;
  /** ADR-375: one Task's complete Work view item; the cockpit may carry the Task as a summary. */
  loadTaskDetail?(projectId: string, taskId: string, signal?: AbortSignal): Promise<TaskDetailView>;
  /** Grant tokens and resume a Task paused at its budget. */
  continueTask(projectId: string, taskId: string, tokens: number): Promise<TaskUsageProjection>;
  /** Read the per-Task token limit. */
  loadSettings(signal?: AbortSignal): Promise<TaskTokenBudgetSettingsView>;
  /** Replace the limit (`null` switches the budget off) under the settings version. */
  saveSettings(expectedVersion: number, taskTokenLimit: number | null, executionRequestLimit?: number | null,
    useDefaultExecutionRequestLimit?: boolean): Promise<TaskTokenBudgetSettingsView>;
}
