/** Manager project-status answer contracts over a fixed Jira projection. */

import assert from "node:assert/strict";
import {
  buildProjectStatusView,
  renderManagerStatusAnswer,
  resolveManagerStatusAnswer,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify observed claims, unavailable facts, forecast bindings and safe rendering of untrusted assumption text. */
export async function verifyContract() {

  /** Build a Jira Task projection with controlled state, risk and ownership overrides. */
  const item = (overrides = {}) => ({
    id: "task-1",
    version: 3,
    key: "TASK-1",
    level: "task",
    title: "Implement the status view",
    description: "",
    kind: "implementation",
    workKind: "implementation",
    priority: "P1",
    state: "IN_PROGRESS",
    waitKind: "NONE",
    attention: "NORMAL",
    waitReason: null,
    reconciliationRequired: false,
    assignedTo: { kind: "agent", id: "agent-1" },
    assignedBy: { kind: "agent", id: "manager-1" },
    parentId: "feature-1",
    iterationId: "iteration-1",
    dependencyWorkItemIds: [],
    hierarchyStatus: "linked",
    progress: { completed: 0, total: 1, percent: 0 },
    executionContract: null,
    checks: [],
    evidence: [],
    submissions: [],
    resolutionProposal: null,
    latestResolution: null,
    ...overrides,
  });

  const jira = {
    asOfPosition: "42",
    truncated: false,
    items: [
      item(),
      item({
        id: "task-2",
        key: "TASK-2",
        version: 5,
        state: "CLOSED",
        assignedTo: null,
      }),
      item({
        id: "task-3",
        key: "TASK-3",
        version: 2,
        waitKind: "USER_INPUT",
        attention: "AT_RISK",
      }),
    ],
  };

  /** Attach the selected status view to the bounded Manager context fixture. */
  const context = (statusView) => ({
    truncated: false,
    jira,
    projectPlans: [],
    requirementSets: [],
    planVersions: [],
    consultations: [],
    materialUpdates: [],
    commandReceipts: [],
    consultantResponseFailures: [],
    managerTurnFailures: [],
    workActivationFailures: [],
    outputFiles: [],
    deliveryPreview: { state: "absent", sessionGeneration: 0 },
    projectMemory: [],
    statusView,
  });

  await assertContractCase("ADR-053/PM-107: one server boundary projects observed status and explicit gaps", () => {
    const statusView = buildProjectStatusView("project-1", jira);
    assert.equal(statusView.asOf, "project-feed:42");
    assert.ok(statusView.claims.every(({ asOf }) => asOf === statusView.asOf));
    assert.ok(statusView.claims.some(({ key }) => key === "work:task-2:completion"));
    assert.ok(statusView.claims.some(({ key }) => key === "work:task-3:risk"));
    assert.ok(statusView.claims.some(({ key }) => key === "work:task-3:next-decision"));
    assert.equal(
      statusView.claims.find(({ key }) => key === "project:budget").valueRef,
      "budget:unavailable:project-status-v1",
    );
  });

  await assertContractCase("ADR-053/PM-107: observed selection and forecast bind only current projected inputs", () => {
    const statusView = buildProjectStatusView("project-1", jira);
    const budget = statusView.claims.find(({ key }) => key === "project:budget");
    const capacity = statusView.claims.find(({ key }) => key === "project:capacity");
    const risk = statusView.claims.find(({ key }) => key === "work:task-3:risk");
    const decision = {
      kind: "statusAnswer",
      reply: "renderFromStatusProjection",
      observedClaimKeys: ["work:task-1:active", "project:budget"],
      forecast: {
        scenarioId: "forecast:release:1",
        version: 1,
        projectId: "project-1",
        inputBoundary: statusView.asOf,
        affectedWorkRefs: ["work-item:task-1:version:3"],
        assumptions: ["[capacity remains](https://untrusted.invalid) stable"],
        excludedUncertainties: ["vendor timing"],
        methodVersion: "project-lead-forecast-v1",
        confidenceClass: "medium",
        range: {
          earliest: "2026-09-01T00:00:00.000Z",
          latest: "2026-09-05T00:00:00.000Z",
        },
        budgetInputRef: budget.valueRef,
        capacityInputRef: capacity.valueRef,
        dependencyInputRefs: [],
        riskRefs: [risk.valueRef],
        invalidationSubjects: [capacity.valueRef, risk.valueRef],
      },
    };

    const resolved = resolveManagerStatusAnswer(decision, context(statusView));
    assert.deepEqual(
      resolved.observedClaims.map(({ key }) => key),
      ["work:task-1:active", "project:budget"],
    );
    const rendered = renderManagerStatusAnswer(resolved, jira);
    assert.ok(rendered.includes("observed as of project\\-feed\\:42"));
    assert.match(rendered, /Forecast .* not an observed fact/u);
    assert.doesNotMatch(rendered, /\]\(https:/u);

    assert.throws(() => resolveManagerStatusAnswer({
      ...decision,
      observedClaimKeys: ["work:task-1:stale-invention"],
    }, context(statusView)), /MANAGER_STATUS_CLAIM_NOT_CURRENT/u);
    assert.throws(() => resolveManagerStatusAnswer({
      ...decision,
      forecast: { ...decision.forecast, budgetInputRef: "budget:invented" },
    }, context(statusView)), /MANAGER_FORECAST_BINDING_INVALID/u);
  });
}
