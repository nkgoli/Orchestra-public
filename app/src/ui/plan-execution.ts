/** Combine saved plan states with the live activity snapshot used by Chat and Work. */
import type { WorkPlanNode, WorkPlanPhase, WorkPlanProjection } from "../core/project-plan.js";
import type { WorkHierarchyItem } from "../core/work-hierarchy.js";
import type { AgentActivityTask } from "../core/agent-activity.js";
import { taskExecutionGroup, taskLine, taskStatus } from "./task-execution.js";

type SavedState = NonNullable<WorkPlanNode["execution"]>["state"];
export type ExecutionState = SavedState | ReturnType<typeof taskExecutionGroup> | "inProgress";

export function phaseLabel(phase: WorkPlanPhase): string {
  if (phase.status === "inReview") return phase.gate === "human" ? "Waiting on you" : "In review";
  return { done: "Done", active: "Active", next: "Next", later: "Later" }[phase.status];
}

export const EXECUTION_LABELS: Record<ExecutionState, string> = {
  waitingOnYou: "Waiting on you", retry: "Retry available", paused: "Paused", blocked: "Blocked",
  notStarted: "Not started", assigned: "Assigned", queued: "Queued", starting: "Starting",
  running: "Running", inProgress: "In progress", recovering: "Recovering", waiting: "Waiting",
  inReview: "In review", stopping: "Stopping", failed: "Failed", stopped: "Stopped", done: "Done",
};

export const EXECUTION_STATES = Object.keys(EXECUTION_LABELS) as ExecutionState[];

/** The lifecycle alone never proves there is a running turn. */
export function workExecution(item: WorkHierarchyItem, task: AgentActivityTask | undefined): ExecutionState {
  if (item.state === "CANCELLED") return "stopped";
  if (item.state === "CLOSED") {
    if (item.latestResolution?.code === "FAILED") return "failed";
    return item.latestResolution == null || ["COMPLETED", "FIXED", "VERIFIED"].includes(item.latestResolution.code) ? "done" : "stopped";
  }
  if (item.takeover !== undefined || item.recovery === "needsYou") return "waitingOnYou";
  if (task !== undefined) return taskExecutionGroup(task);
  if (item.waitKind === "USER_INPUT" || item.waitKind === "APPROVAL") return "waitingOnYou";
  if (item.attention === "BLOCKED" || item.reconciliationRequired) return "blocked";
  if (item.waitKind !== "NONE" && item.waitKind !== "") return "waiting";
  if (item.state === "VERIFYING" || item.state === "RESOLVED") return "inReview";
  if (item.state === "IN_PROGRESS") return "inProgress";
  return item.assignedTo === null ? "notStarted" : "assigned";
}

interface Execution {
  readonly state: ExecutionState;
  readonly label?: string;
  readonly since?: string;
  readonly step?: string | undefined;
}

/** Use current owner activity for open Tasks. A lifecycle timestamp is not a running turn's start time. */
export function nodeExecution(node: WorkPlanNode, item: WorkHierarchyItem | undefined, phase: WorkPlanPhase,
  activityFor: ((item: WorkHierarchyItem) => AgentActivityTask | undefined) | undefined): Execution {
  // The saved plan derives "running" from IN_PROGRESS, even before a subagent starts.
  const saved = node.execution?.state === "running" ? { ...node.execution, state: "inProgress" as const } : node.execution;
  if (item === undefined) return saved ??
    { state: node.done !== undefined ? "done" : node.owner === "you" && phase.status === "active" ? "waitingOnYou" : "notStarted" };
  if (item.state === "CLOSED" || item.state === "CANCELLED") {
    return node.execution !== undefined && ["done", "stopped", "failed"].includes(node.execution.state)
      ? node.execution : { state: workExecution(item, undefined) };
  }
  const task = activityFor?.(item);
  if (task !== undefined) return { state: workExecution(item, task), label: taskStatus(task), step: taskLine(task) };
  if (saved !== undefined && (saved.state !== "inProgress" || workExecution(item, undefined) === "inProgress")) return saved;
  return { state: workExecution(item, undefined) };
}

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
export function phaseRunLine(phase: WorkPlanPhase, states: readonly ExecutionState[]): string {
  const execution = phase.execution;
  if (phase.status === "done") return "Done";
  if (phase.status === "inReview") return phase.gate === "human" ? "Waiting for your approval" : "In review";
  if (execution?.startsAfter !== undefined) {
    // ADR-359: a phase may wait for several phases at once.
    const waiting = execution.startsAfter.phases ?? [execution.startsAfter.phase];
    return `Starts when ${waiting.length > 1 ? "Phases" : "Phase"} ${numbers(waiting)} ${waiting.length > 1 ? "are" : "is"} ${
      execution.startsAfter.approval ? "approved" : "done"}`;
  }
  const totals: Partial<Record<ExecutionState, number>> = {};
  for (const state of states) totals[state] = (totals[state] ?? 0) + 1;
  const counts = EXECUTION_STATES.flatMap(state => totals[state] ? [`${totals[state]} ${EXECUTION_LABELS[state].toLowerCase()}`] : []);
  return counts.length === 0 ? "No activity reported" : counts.join(" · ");
}
