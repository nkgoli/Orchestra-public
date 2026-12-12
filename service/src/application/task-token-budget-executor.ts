/** ADR-308: every automatic path into a Task turn checks its execution budget; an explicit retry creates a fresh assignment. */
import type { ManagedWorkExecutorPort } from "../ports/index.js";
import type { ProjectBudgetService } from "./project-budget.js";
import type { TaskTokenBudgetService } from "./task-token-budget-service.js";

/** The budget reads the executor needs; kept narrow so tests can supply a fake. */
export type TaskTokenBudgetGate = Pick<TaskTokenBudgetService, "assertAvailable">;

/**
 * Wrap an executor so execute, continue and recover refuse with the typed
 * TASK_TOKEN_BUDGET_REACHED outcome (`recovery: "none"`). An explicit retry
 * preflight renews the per-execution budget only. The project allowance survives
 * retries. Recovery may reattach to existing work, but all new ACP prompts pass
 * the shared project check at dispatch.
 * Every other member
 * is forwarded unchanged, bound to the original executor.
 */
export function withTaskTokenBudget<T extends ManagedWorkExecutorPort>(executor: T, budget: TaskTokenBudgetGate, tenantId: string,
  projectBudget?: Pick<ProjectBudgetService, "assertAvailable">): T {
  const scope = (projectId: string, taskId: string) => ({ tenantId, projectId, taskId });
  const guarded: Partial<ManagedWorkExecutorPort> = {
    execute: async (input) => {
      await projectBudget?.assertAvailable(scope(input.projectId, input.workItemId));
      await budget.assertAvailable(scope(input.projectId, input.workItemId));
      return executor.execute(input);
    },
    ...(executor.continue === undefined ? {} : {
      continue: async (input: Parameters<NonNullable<ManagedWorkExecutorPort["continue"]>>[0]) => {
        await projectBudget?.assertAvailable(scope(input.projectId, input.workItemId));
        await budget.assertAvailable(scope(input.projectId, input.workItemId));
        return executor.continue!(input);
      },
    }),
    ...(executor.recover === undefined ? {} : {
      recover: async (input: Parameters<NonNullable<ManagedWorkExecutorPort["recover"]>>[0]) => {
        await budget.assertAvailable(scope(input.projectId, input.workItem.id));
        return executor.recover!(input);
      },
    }),
    ...(executor.prepareRetry === undefined ? {} : {
      prepareRetry: async (input: Parameters<NonNullable<ManagedWorkExecutorPort["prepareRetry"]>>[0]) => {
        await projectBudget?.assertAvailable(scope(input.projectId, input.workItem.id));
        return executor.prepareRetry!(input);
      },
    }),
  };
  return new Proxy(executor, {
    get(target, property) {
      if (typeof property === "string" && Object.hasOwn(guarded, property)) return guarded[property as keyof ManagedWorkExecutorPort];
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
