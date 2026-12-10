/** Human-only operator retry vocabulary. Manager/native decisions and automatic journal replay do not accept it. */
import type { WorkItemState } from "../domain/index.js";
import type { ManagerJiraAction } from "../ports/index.js";

export interface HumanOperatorRetryDecision {
  readonly kind: "operatorRetry";
  readonly intent: string;
  readonly workItemId: string;
  readonly expectedVersion: number;
  readonly clientRef: string;
  readonly memoryWrites?: undefined;
  readonly consultantResponses?: undefined;
}

/** Recognize only the closed explicit human command, with no caller path, owner, contract, model or receipt data. */
export function parseHumanOperatorRetry(value: unknown): HumanOperatorRetryDecision | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || (value as { kind?: unknown }).kind !== "operatorRetry") return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 5 || Object.keys(record).some(key => !["kind", "intent", "workItemId", "expectedVersion", "clientRef"].includes(key)) ||
      typeof record["intent"] !== "string" || record["intent"].trim().length === 0 || record["intent"].length > 4096 ||
      !Number.isSafeInteger(record["expectedVersion"]) || Number(record["expectedVersion"]) < 1 ||
      [record["workItemId"], record["clientRef"]].some(value => typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(value))) {
    throw new Error("HUMAN_PROJECT_COMMAND_INVALID");
  }
  return record as unknown as HumanOperatorRetryDecision;
}

/** Derive an exact same-owner handover from the current authored contract; no operator substitutes an owner or completion policy. */
export function humanOperatorRetryAction(state: WorkItemState | undefined, decision: HumanOperatorRetryDecision): ManagerJiraAction {
  const owner = state?.assignments.findLast(assignment => assignment.active)?.owner;
  const contract = state?.executionContract;
  if (!state || state.id !== decision.workItemId || state.version !== decision.expectedVersion || owner?.kind !== "agent" ||
      state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "NONE" || state.reconciliationRequired || !state.planTask ||
      state.kind === "epic" || state.kind === "feature" || !contract || contract.remoteExecution) {
    throw new Error("TASK_OPERATOR_CONTINUATION_NOT_ADMITTED");
  }
  return { ...structuredClone(contract), clientRef: decision.clientRef, action: "handover", workItemId: state.id,
    expectedVersion: state.version, agentId: owner.id, kind: state.kind, taskAction: contract.action,
    reason: "The human authorized continuation of retained work without replaying unknown operations." } as unknown as ManagerJiraAction;
}
