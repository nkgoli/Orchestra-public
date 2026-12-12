import type { WorkHierarchyLifecycle } from "../core/work-hierarchy.js";

/** The saved stage is separate from the live execution indicator. */
export const LIFECYCLE_LABELS: Record<WorkHierarchyLifecycle, string> = {
  BACKLOG: "Backlog",
  READY: "Ready",
  CLAIMED: "Claimed",
  IN_PROGRESS: "In progress",
  VERIFYING: "Verifying",
  RESOLVED: "Resolved",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};
