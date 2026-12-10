/**
 * ADR-312 and the that execution is explicit: how a phase's status, a task's execution state and a phase's
 * run line read. The service states the execution; these only word it.
 */

import type { WorkPlanNode, WorkPlanPhase, WorkPlanProjection } from "../core/project-plan.js";

export type ExecutionState = NonNullable<WorkPlanNode["execution"]>["state"];

/** How each phase status reads on the board. */
export const PHASE_LABELS: Record<WorkPlanPhase["status"], string> = {
  done: "Done", active: "Active", inReview: "Waiting on you", next: "Next", later: "Later",
};

/** How each execution state reads. */
export const EXECUTION_LABELS: Record<ExecutionState, string> = {
  notStarted: "Not started", queued: "Queued", running: "Running", inReview: "In review",
  waitingOnYou: "Waiting on you", failed: "Failed", done: "Done", stopped: "Stopped",
};

/** Phase numbers in reading order: "1", "1 and 2", "1, 2 and 3". */
function numbers(values: readonly number[]): string {
  return values.length < 2 ? values.join("") : `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
}

/**
 * ADR-359: the phases a phase comes after, as "After Phase 1" or "After Phases 1 and 2"; Phase 0
 * when it waits only for the plan's approval. Undefined for Phase 0 and for an older service.
 */
export function phaseAfterLine(plan: WorkPlanProjection, phase: WorkPlanPhase): string | undefined {
  if (phase.after === undefined) return undefined;
  const after = phase.after.map((id) => plan.phases.find((candidate) => candidate.id === id)?.number)
    .filter((number): number is number => number !== undefined);
  if (after.length === 0) return `After Phase ${plan.phases[0]?.number ?? 0}`;
  return `After Phase${after.length > 1 ? "s" : ""} ${numbers(after)}`;
}

/** What a phase is running, or what it starts after, from the projected summary. */
export function phaseRunLine(phase: WorkPlanPhase): string {
  const execution = phase.execution;
  if (phase.status === "done") return "Done";
  if (phase.status === "inReview") return phase.gate === "human" ? "Waiting for your approval" : "In review";
  if (execution?.startsAfter !== undefined) {
    // ADR-359: a phase may wait for several phases at once.
    const waiting = execution.startsAfter.phases ?? [execution.startsAfter.phase];
    return `Starts when ${waiting.length > 1 ? "Phases" : "Phase"} ${numbers(waiting)} ${waiting.length > 1 ? "are" : "is"} ${
      execution.startsAfter.approval ? "approved" : "done"}`;
  }
  if (execution === undefined) return PHASE_LABELS[phase.status];
  const counts = (Object.keys(EXECUTION_LABELS) as ExecutionState[])
    .flatMap((state) => execution.counts[state] === undefined ? [] : [`${execution.counts[state]} ${EXECUTION_LABELS[state].toLowerCase()}`]);
  return counts.length === 0 ? "Running now" : counts.join(" · ");
}
