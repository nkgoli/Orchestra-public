/** Validate optional timing coverage independently of older, unprofiled turns. */
import valid from "./task-execution.v1.validator.mjs";

/** Missing groups may come from a truncated trace. Group durations count
 * individual calls, including overlaps, so they need not add up to toolOpenMs. */
function validActivity(turns, activity, partial) {
  const { profiledTurns, toolOpenMs, foregroundMs, backgroundMs, unresolvedMs, parallelMs, peakTools,
    trackedCalls, unfinished, oldestOpenMs, backgroundCalls, groups } = activity;
  if (profiledTurns > turns.count || toolOpenMs > turns.toolWaitMs ||
      (profiledTurns === turns.count && toolOpenMs !== turns.toolWaitMs) ||
      foregroundMs + backgroundMs + unresolvedMs !== toolOpenMs || parallelMs > toolOpenMs ||
      (parallelMs && peakTools < 2) || peakTools > trackedCalls || !!peakTools !== !!trackedCalls ||
      unfinished > trackedCalls || backgroundCalls > trackedCalls || (!unfinished && oldestOpenMs) ||
      (!trackedCalls && toolOpenMs) || (backgroundMs && !backgroundCalls) ||
      groups.length > 9 || new Set(groups.map(row => row.name)).size !== groups.length) return false;
  let calls = 0, open = 0, background = 0;
  for (const row of groups) {
    if (!row.calls || row.failed + row.unfinished > row.calls || row.backgroundCalls > row.calls ||
        row.longestMs > row.activeMs || row.activeMs > row.calls * row.longestMs) return false;
    calls += row.calls;
    open += row.unfinished;
    background += row.backgroundCalls;
  }
  const missing = trackedCalls - calls;
  return missing >= 0 && (!missing || partial) && open <= unfinished && background <= backgroundCalls &&
    unfinished - open <= missing && backgroundCalls - background <= missing;
}

/** Match both identities before revealing timing or helper details in a Task. */
export function parseTaskExecution(value, projectId, taskId) {
  if (!valid(value) || value.projectId !== projectId || value.taskId !== taskId) throw new Error("TASK_EXECUTION_INVALID");
  const { turns, agentMs, overlapMs, observedMs } = value;
  if ((overlapMs !== undefined && (agentMs === undefined || overlapMs > agentMs ||
      (observedMs !== undefined && agentMs - overlapMs > observedMs))) ||
      (turns?.toolActivity && !validActivity(turns, turns.toolActivity, value.partial))) {
    throw new Error("TASK_EXECUTION_INVALID");
  }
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
