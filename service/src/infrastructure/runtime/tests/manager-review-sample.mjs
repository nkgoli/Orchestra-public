/** Provides one exact review subject and equivalent Manager command fixtures for every handoff route. */

export const consolidatedReview = {
  kind: "consolidatedReview",
  subjectWorkItemId: "task:implementation",
  subjectVersion: 7,
  authorizationRef: "human-message:review-request",
  fullArtifactRoute: "artifact:full-review-report",
};

/** Embeds the supplied review contract into project-work, plan, Feature, and Task decisions without altering it. */
export function managerReviewDecisions(reviewTask = consolidatedReview) {
  const execution = {
    agentId: "agent:reviewer",
    artifactPolicy: "evidenceOnly",
    title: "Consolidated review",
    description: "Review the exact declared subject and return one report.",
    kind: "review",
    acceptanceCriteria: ["Submit all material findings once."],
    evidenceRequirements: ["Return the full review report."],
    stopCondition: "Submit one consolidated report.",
    reviewTask,
  };
  const envelope = { intent: "I will assign the authorized review.", reply: "The review is assigned." };
  const feature = { clientRef: "review", action: "work", requirementRefs: ["review"], ...execution };
  return {
    projectWork: {
      ...envelope,
      kind: "projectWork",
      iteration: { title: "Review", description: "Authorized independent review." },
      requirements: {
        desiredOutcome: "Independent review of the exact subject.",
        requirements: [{ clientRef: "review", text: "Review the subject.", priority: "P1", priorityRationale: "The human requires review." }],
        assumptions: [], openQuestions: [],
      },
      features: [feature],
    },
    planActions: {
      ...envelope,
      kind: "planActions",
      actions: [{
        action: "propose",
        requirementSetId: "requirements:review",
        requirementSetVersionId: "requirements-version:review",
        expectedRequirementSetVersion: 3,
        plan: {
          templateKind: "managerAuthored", templateVersion: "managerAuthored-v1",
          iterations: [{ clientRef: "review-cycle", title: "Review", description: "Authorized review." }],
          features: [{ ...feature, iterationRef: "review-cycle", acceptanceCriterionRefs: ["AC-1"], dependsOn: [], expectedArtifacts: [], riskRefs: [] }],
          assumptions: [], openQuestions: [], risks: [],
        },
      }],
    },
  };
}
