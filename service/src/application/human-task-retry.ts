/** ADR-413: explicit human retry of one current failed Task execution, retaining its authored owner and work. */
import type { JsonObject, WorkItemState } from "../domain/index.js";
import { providerRequestTooLarge, type ManagerJiraAction } from "../ports/index.js";
import type { ManagerHierarchyCommandState } from "./manager-hierarchy-command-journal-service.js";

export interface HumanTaskRetryDecision {
  readonly kind: "taskRetry";
  readonly intent: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly expectedAgentId: string;
  readonly expectedAttemptId: string;
  readonly clientRef: string;
  readonly memoryWrites?: undefined;
  readonly consultantResponses?: undefined;
}

export interface HumanTaskRetryCapability {
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly agentId: string;
  readonly agentAttemptId: string;
  readonly requestTooLarge?: true;
}

/** Only the local authenticated human command parser admits this vocabulary. */
export function parseHumanTaskRetry(value: unknown): HumanTaskRetryDecision | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || (value as { kind?: unknown }).kind !== "taskRetry") return undefined;
  const record = value as Record<string, unknown>;
  const keys = ["kind", "intent", "workItemId", "expectedVersion", "expectedAgentId", "expectedAttemptId", "clientRef"];
  if (Object.keys(record).length !== keys.length || Object.keys(record).some(key => !keys.includes(key)) ||
      typeof record["intent"] !== "string" || record["intent"].trim().length === 0 || record["intent"].length > 4096 ||
      !Number.isSafeInteger(record["expectedVersion"]) || Number(record["expectedVersion"]) < 1 ||
      ["workItemId", "expectedAgentId", "expectedAttemptId", "clientRef"].some(key => typeof record[key] !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(String(record[key])))) {
    throw new Error("HUMAN_PROJECT_COMMAND_INVALID");
  }
  return record as unknown as HumanTaskRetryDecision;
}

/** Failed execution evidence must name the current assignment's exact finished attempt; legacy unbound failures have no button. */
export function humanTaskRetryCapability(state: WorkItemState | undefined, execution: JsonObject | undefined): HumanTaskRetryCapability | undefined {
  const owner = state?.assignments.findLast(assignment => assignment.active)?.owner;
  if (!state || owner?.kind !== "agent" || state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" ||
      state.reconciliationRequired || !state.planTask || state.kind === "epic" || state.kind === "feature" ||
      !state.executionContract || state.executionContract.remoteExecution || execution?.["status"] !== "failed" ||
      execution["executionStarted"] !== true || typeof execution["finishedAt"] !== "string" ||
      typeof execution["executionAttemptId"] !== "string" || execution["executionAttemptId"].length === 0) return undefined;
  return { workItemId: state.id, expectedVersion: state.version, agentId: owner.id, agentAttemptId: execution["executionAttemptId"],
    ...(providerRequestTooLarge(activationFailureCause(execution)) ? { requestTooLarge: true } : {}) };
}

/** Reuse the ordinary same-owner handover. The human cannot supply a contract, model, path or completion-policy override. */
export function humanTaskRetryAction(state: WorkItemState | undefined, decision: HumanTaskRetryDecision, execution: JsonObject | undefined): ManagerJiraAction {
  const capability = humanTaskRetryCapability(state, execution);
  if (!state || !capability || capability.workItemId !== decision.workItemId || capability.expectedVersion !== decision.expectedVersion ||
      capability.agentId !== decision.expectedAgentId || capability.agentAttemptId !== decision.expectedAttemptId) throw new Error("TASK_RETRY_NOT_CURRENT");
  return { ...structuredClone(state.executionContract!), clientRef: decision.clientRef, action: "handover", workItemId: state.id,
    expectedVersion: state.version, agentId: capability.agentId, kind: state.kind, taskAction: state.executionContract!.action,
    reason: "The human requested a retry of the failed execution with the same owner and saved work." } as unknown as ManagerJiraAction;
}

/** Read only terminal, typed activation failures. Older receipts may have only a reason code. */
export function activationFailureCause(execution: JsonObject | undefined): string | undefined {
  if (execution?.["status"] !== "failed") return undefined;
  const failure = execution["failure"];
  const cause = failure && typeof failure === "object" && "cause" in failure ? failure["cause"] : execution["reasonCode"];
  return typeof cause === "string" ? cause : undefined;
}

/** Select the current attempt per assignment, including newer pending starts that supersede failures. */
export function latestTaskActivations(states: readonly ManagerHierarchyCommandState[], projectId?: string): ReadonlyMap<string, ManagerHierarchyCommandState> {
  const latest = new Map<string, ManagerHierarchyCommandState>();
  for (const state of states) {
    if (projectId !== undefined && state.projectId !== projectId) continue;
    const command = state.command;
    if (command["commandKind"] !== "managedActivation" || typeof command["workItemId"] !== "string" ||
        !Number.isSafeInteger(command["assignmentGeneration"]) || !Number.isSafeInteger(command["attempt"])) continue;
    const key = `${command["workItemId"]}:${command["assignmentGeneration"]}`;
    const previous = latest.get(key);
    if (previous === undefined || Number(previous.command["attempt"]) < Number(command["attempt"]) ||
        (previous.command["attempt"] === command["attempt"] && previous.version < state.version)) latest.set(key, state);
  }
  return latest;
}

/** Read activation evidence from the cockpit's already cached journal snapshots. */
export function taskRetryObservations(states: readonly ManagerHierarchyCommandState[]): ReadonlyMap<string, JsonObject> {
  return new Map([...latestTaskActivations(states)].map(([key, state]) => [key, {
    ...(state.result ?? { status: "pending" }), executionStarted: state.completedStepIds.some(step => step === "execution" || step.startsWith("execution:")),
    ...(state.completedAt === undefined ? {} : { finishedAt: state.completedAt }),
    ...((id) => id === undefined ? {} : { executionAttemptId: id.slice("execution:".length) })(state.completedStepIds.find(step => step.startsWith("execution:"))),
  }]));
}
