/**
 * ADR-319: the Agent's request to hand a stalled Task to a fresh subagent. It waits for the
 * human on the Task itself, as an APPROVAL wait whose reason names the profile the Agent chose,
 * so the request lives and ends with the Task's own versioned state. Pure.
 */
import type { WorkItemState } from "./work-item.js";

const PREFIX = "takeover@";
const REQUEST = /^takeover@([^:]+):(.*)$/su;

/** The wait reason that records a takeover request. The profile is URI-encoded so the first ':' ends it, and display drops the prefix. */
export function taskTakeoverReasonRef(profileId: string, reason: string): string {
  return `${PREFIX}${encodeURIComponent(profileId)}:${reason}`;
}

/** The takeover the Agent asked the human for, while the in-progress Task still waits on that answer. */
export function taskTakeoverRequest(state: Pick<WorkItemState, "lifecycle" | "waitKind" | "waitReasonRef">):
  { readonly profileId: string; readonly reason: string } | undefined {
  if (state.lifecycle !== "IN_PROGRESS" || state.waitKind !== "APPROVAL") return undefined;
  const match = REQUEST.exec(state.waitReasonRef ?? "");
  if (match === null) return undefined;
  try {
    return { profileId: decodeURIComponent(match[1]!), reason: match[2]! };
  } catch {
    return undefined;
  }
}

/**
 * ADR-356: whether the human may hand this Task to a fresh subagent of the Agent now. It is an
 * in-progress Task with a contract, run on this machine by an agent, waiting on nothing but a
 * takeover answer. A running turn does not prevent it: the handover stops that turn first.
 */
export function agentTakeoverAvailable(state: Pick<WorkItemState, "kind" | "lifecycle" | "waitKind" | "waitReasonRef" |
  "reconciliationRequired" | "executionContract" | "assignments">): boolean {
  const owner = state.assignments.findLast(({ active }) => active)?.owner;
  return state.kind !== "epic" && state.kind !== "feature" && state.lifecycle === "IN_PROGRESS" && !state.reconciliationRequired &&
    owner?.kind === "agent" && state.executionContract !== undefined && state.executionContract.remoteExecution === undefined &&
    (state.waitKind === "NONE" || taskTakeoverRequest(state) !== undefined);
}
