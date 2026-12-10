/** Provides a bounded assigned Task and resolved requirement context for instruction and deduplication checks. */

/** Creates fresh Task and resolved-context objects with caller-selected action and artifact policy. */
export function taskInstructionFixture(operation = "work", artifactPolicy = "workspaceChanges") {
  return {
    task: {
      workItemId: "task:bounded-outcome", workItemKey: "TASK-1", lifecycle: "IN_PROGRESS", workItemVersion: 4,
      assignmentGeneration: 2, outcomeRef: "outcome:bounded-outcome",
      scope: { tenantId: "tenant-1", projectId: "project-1", journeyId: "journey-1",
        planVersionId: "plan-1", taskId: "task-1", workKind: "implementation" },
      requirementRefs: ["requirement:human-outcome"], acceptanceCriteriaRefs: ["criterion:usable"],
      dependencyWorkItemIds: ["task:accepted-input"], decisionAndSourceRefs: ["message:human-1"],
      expectedArtifactKinds: ["reviewable-result"], requiredCheckKeys: ["acceptance"],
      constraints: ["Use only the assigned workspace."], escalationRef: "@manager",
      executionContract: { action: operation, artifactPolicy,
        acceptanceCriteria: ["The requested result works and is usable.", "Report any failed checks without concealing them."],
        evidenceRequirements: ["Provide the actual selected artifacts and check results."],
        stopCondition: "Submit the checked result, or report a concrete blocker or question." },
    },
    resolved: { objective: "Deliver the bounded outcome requested by the human.",
      requirements: ["Keep the user's stated requirements unchanged."],
      acceptanceCriteria: ["The requested result works and is usable."],
      decisionsAndSources: ["message:human-1"] },
  };
}
