import valid from "./task-execution.v1.validator.mjs";

/** Match both identities before revealing timing or helper details in a Task. */
export function parseTaskExecution(value, projectId, taskId) {
  if (!valid(value) || value.projectId !== projectId || value.taskId !== taskId) throw new Error("TASK_EXECUTION_INVALID");
  return structuredClone(value);
}
