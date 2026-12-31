import valid from "./task-execution.v1.validator.mjs";

/** Match both identities before revealing timing or helper details in a Task. */
export function parseTaskExecution(value, projectId, taskId) {
  if (!valid(value) || value.projectId !== projectId || value.taskId !== taskId) throw new Error("TASK_EXECUTION_INVALID");
  const turns = value.turns;
  if (turns && ((turns.providerWaitMs ?? 0) + (turns.firstActivityMs ?? 0) > turns.quietMs ||
      (turns.measuredProviderTurns !== undefined && turns.providerWaitMs === undefined) ||
      (turns.firstActivityMs !== undefined) !== (turns.firstActivityTurns !== undefined) ||
      (turns.measuredProviderTurns ?? (turns.providerWaitMs !== undefined ? 1 : 0)) + (turns.firstActivityTurns ?? 0) > turns.count ||
      ((turns.outputMs !== undefined || turns.reasoningMs !== undefined) && turns.outputMs + turns.reasoningMs !== turns.modelMs) ||
      (turns.timeouts && turns.timeouts.model + turns.timeouts.tool + turns.timeouts.compaction > turns.count))) {
    throw new Error("TASK_EXECUTION_INVALID");
  }
  return structuredClone(value);
}
