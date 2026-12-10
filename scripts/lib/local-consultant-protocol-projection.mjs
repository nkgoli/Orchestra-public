/** Observe the acceptance fixture’s one-Feature/one-consultant-Task topology; these counts are test expectations, not product limits. */

export const LOCAL_CONSULTANT_PROTOCOL_FEATURE_MARKER =
  "ORCHESTRA_LOCAL_CONSULTANT_PROTOCOL";
export const LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER =
  "ORCHESTRA_TASK_COMPLETION_PASS";

/**
 * Classifies only committed Jira and Project Chat facts. The acceptance runner
 * never infers success from runtime completion or model prose alone.
 */
export function observeLocalConsultantProtocol(
  cockpit,
  {
    consultantAgentId,
    managerAgentId,
    submissionMarker = LOCAL_CONSULTANT_PROTOCOL_SUBMISSION_MARKER,
  },
) {
  const items = Array.isArray(cockpit?.jira?.items) ? cockpit.jira.items : [];
  const features = items.filter((item) => item?.level === "feature");
  if (features.length === 0) return { state: "pending", stage: "feature" };
  if (features.length !== 1) {
    return { state: "failed", code: "LOCAL_PROTOCOL_FEATURE_COUNT_INVALID" };
  }
  const feature = features[0];
  if (feature.assignedTo?.kind !== "agent") {
    return { state: "failed", code: "LOCAL_PROTOCOL_FEATURE_UNASSIGNED" };
  }
  if (feature.assignedTo.id !== managerAgentId) {
    return { state: "failed", code: "LOCAL_PROTOCOL_FEATURE_NOT_MANAGER_OWNED" };
  }

  const children = items.filter(
    (item) => item?.level === "task" && item.parentId === feature.id,
  );
  const managerOwnedChild = children.find(
    (item) => item.assignedTo?.kind === "agent" &&
      item.assignedTo.id === managerAgentId,
  );
  if (managerOwnedChild !== undefined) {
    return { state: "failed", code: "LOCAL_PROTOCOL_MANAGER_TAKEOVER" };
  }
  if (children.length === 0) return { state: "pending", stage: "childTask" };
  if (children.length !== 1) {
    return { state: "failed", code: "LOCAL_PROTOCOL_CHILD_COUNT_INVALID" };
  }
  const child = children[0];
  if (
    child.assignedTo?.kind !== "agent" ||
    child.assignedTo.id !== consultantAgentId
  ) {
    return { state: "failed", code: "LOCAL_PROTOCOL_WRONG_CHILD_OWNER" };
  }
  const submission = Array.isArray(child.submissions)
    ? child.submissions.find(
        ({ summary }) =>
          typeof summary === "string" && summary.includes(submissionMarker),
      )
    : undefined;
  if (submission === undefined) {
    if (["BLOCKED", "CLOSED"].includes(child.state)) {
      return {
        state: "failed",
        code: "LOCAL_PROTOCOL_SUBMISSION_MISSING",
      };
    }
    return { state: "pending", stage: "submission" };
  }
  if (!["VERIFYING", "RESOLVED", "CLOSED"].includes(child.state)) {
    return { state: "failed", code: "LOCAL_PROTOCOL_CHILD_NOT_VALIDATED" };
  }
  const publicHandoff = Array.isArray(cockpit?.committed) &&
    cockpit.committed.some(
      (message) =>
        message?.kind === "message" &&
        message.author?.kind === "agent" &&
        message.author.attribution?.logicalAgentId === consultantAgentId &&
        typeof message.body === "string" &&
        message.body.includes(submissionMarker),
    );
  if (!publicHandoff) return { state: "pending", stage: "publicHandoff" };
  return {
    state: "passed",
    feature,
    child,
    submission,
    jiraPosition: cockpit.jira.asOfPosition,
  };
}
