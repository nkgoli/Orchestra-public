/** Shares command-specific lifecycle eligibility between guards and agent provisioning. These state sets do not replace authorization, evidence or concurrency checks. */
import type { WorkItemLifecycle } from "./work-item.js";

/** Freezes each lifecycle tuple so shared command guards cannot mutate their eligibility sets. */
function states<const T extends readonly WorkItemLifecycle[]>(...values: T): Readonly<T> {
  return Object.freeze(values);
}

/**
 * Selected existing command facts, not the generic lifecycle adjacency matrix.
 * Both command guards and agent provisioning consume these values (ADR-156).
 * Additional authority, evidence, version and fence checks remain at their
 * existing boundaries; membership here is never permission to execute.
 */
export const WORK_ITEM_COMMAND_STATE = Object.freeze({
  submitCandidate: Object.freeze({
    from: states("IN_PROGRESS"), to: "VERIFYING" as const,
  }),
  requestChanges: Object.freeze({
    from: states("VERIFYING"), to: "IN_PROGRESS" as const,
  }),
  handover: Object.freeze({
    from: states("CLAIMED", "IN_PROGRESS", "VERIFYING"), to: "unchanged" as const,
  }),
  reopen: Object.freeze({
    from: states("RESOLVED", "CLOSED"), to: states("READY", "IN_PROGRESS"),
  }),
  closeTask: Object.freeze({
    from: states("IN_PROGRESS", "VERIFYING", "RESOLVED", "CANCELLED"),
    to: "CLOSED" as const,
  }),
  closeParent: Object.freeze({
    from: states("CLAIMED", "IN_PROGRESS", "VERIFYING", "RESOLVED"),
    to: "CLOSED" as const,
  }),
});

/** Checks only whether the command accepts this lifecycle; additional command guards remain mandatory. */
export function commandAcceptsLifecycle<C extends keyof typeof WORK_ITEM_COMMAND_STATE>(
  command: C,
  state: WorkItemLifecycle,
): state is (typeof WORK_ITEM_COMMAND_STATE)[C]["from"][number] {
  const allowed: readonly WorkItemLifecycle[] = WORK_ITEM_COMMAND_STATE[command].from;
  return allowed.includes(state);
}
