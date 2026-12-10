/**
 * ADR-319: the human's answer on a takeover card; the service decides what it changes. ADR-356: "agent" hands
 * the Task to a fresh subagent of the Agent instead, from the card or from the Agent work list.
 */
export interface TaskTakeoverDecision {
  readonly taskId: string;
  /** The Task version the card showed; a Task that changed since refuses the answer. */
  readonly expectedVersion: number;
  readonly decision: "allow" | "decline" | "agent";
}
