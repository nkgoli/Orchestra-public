/** Checks human-designated Project Lead authority, replacement lineage, and bounded decision context. */

import assert from "node:assert/strict";
import {
  ProjectLeadGateError,
  createConsultationSpecification,
  createProjectStatusView,
  designateProjectLead,
  endProjectLead,
  evaluateProjectLeadTurn,
  projectLeadAttention,
  projectLeadPayload,
  replaceProjectLead,
  replayProjectLeadBinding,
  validateForecastScenario,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies designation and turn fences, exact consultation participants, common status boundaries, and forecast evidence. */
export async function verifyContract() {
  const human = { kind: "user", id: "user:owner" };
  const agent = { kind: "agent", id: "agent:lead" };
  const firstAssignment = {
    logicalAgentId: "agent:lead-1",
    assignmentId: "assignment:lead-1",
    assignmentGeneration: 2,
    responsibilityAssignmentId: "responsibility:lead-1",
    responsibilityGeneration: 3,
    roleVersion: "role:pm:v1",
    grantGeneration: 4,
  };
  const secondAssignment = {
    ...firstAssignment,
    logicalAgentId: "agent:lead-2",
    assignmentId: "assignment:lead-2",
    responsibilityAssignmentId: "responsibility:lead-2",
    roleVersion: "role:pm:v2",
  };

  /** Creates the first human-authorized Lead binding, optionally attaching an active attempt for cutover cases. */
  function designate(options = {}) {
    return designateProjectLead({
      tenantId: "tenant-1",
      projectId: "project-1",
      assignment: firstAssignment,
      designatedBy: human,
      designationReasonRef: "decision:lead-1",
      responsibilityCatalogVersion: "catalog:v1",
      scopeVersion: "scope:v1",
      policyVersion: "policy:v1",
      activatedAt: "2026-07-26T01:00:00.000Z",
      ...options,
    });
  }

  await assertContractCase("PM-101/102: human designation creates one project-scoped binding", () => {
    const event = designate();
    assert.equal(event.state.currentGeneration, 1);
    assert.equal(projectLeadAttention("project-1").status, "needsProjectLead");
    assert.deepEqual(projectLeadAttention("project-1", event.state), {
      status: "active",
      projectId: "project-1",
      bindingGeneration: 1,
      logicalAgentId: "agent:lead-1",
    });
    assert.throws(
      () => designate({ designatedBy: agent }),
      ProjectLeadGateError,
    );
  });

  await assertContractCase("PM-108: replacement is one generation with predecessor lineage", () => {
    const first = designate({ currentAttemptId: "attempt:lead-1" });
    const replacement = replaceProjectLead(first.state, {
      assignment: secondAssignment,
      designatedBy: human,
      designationReasonRef: "decision:lead-2",
      responsibilityCatalogVersion: "catalog:v1",
      scopeVersion: "scope:v1",
      policyVersion: "policy:v1",
      activatedAt: "2026-07-26T01:05:00.000Z",
      successorAttemptId: "attempt:lead-2",
      staffingTransitionId: "transition:lead-2",
    });
    assert.equal(replacement.state.currentGeneration, 2);
    assert.equal(replacement.state.bindings[0].replacedAt, "2026-07-26T01:05:00.000Z");
    assert.equal(replacement.state.bindings[1].predecessorGeneration, 1);
    assert.equal(replacement.state.bindings[1].currentAttemptId, "attempt:lead-2");
  });

  await assertContractCase("PM-108: an active replacement without a staffing cutover fails closed", () => {
    const first = designate({ currentAttemptId: "attempt:lead-1" });
    assert.throws(
      () =>
        replaceProjectLead(first.state, {
          assignment: secondAssignment,
          designatedBy: human,
          designationReasonRef: "decision:lead-2",
          responsibilityCatalogVersion: "catalog:v1",
          scopeVersion: "scope:v1",
          policyVersion: "policy:v1",
          activatedAt: "2026-07-26T01:05:00.000Z",
        }),
      /atomic staffing cutover/,
    );
  });

  await assertContractCase("PM-101: ending a binding renders needsProjectLead without choosing a successor", () => {
    const first = designate();
    const ended = endProjectLead(first.state, {
      endedBy: human,
      endedAt: "2026-07-26T01:05:00.000Z",
      reasonRef: "decision:end",
    });
    assert.equal(
      projectLeadAttention("project-1", ended.state).status,
      "needsProjectLead",
    );
    assert.equal(ended.state.bindings[0].endedBy.id, human.id);
  });

  await assertContractCase("PM-108: replay reconstructs exact Lead lineage", () => {
    const first = designate();
    const replacement = replaceProjectLead(first.state, {
      assignment: secondAssignment,
      designatedBy: human,
      designationReasonRef: "decision:lead-2",
      responsibilityCatalogVersion: "catalog:v1",
      scopeVersion: "scope:v1",
      policyVersion: "policy:v1",
      activatedAt: "2026-07-26T01:05:00.000Z",
    });
    assert.deepEqual(
      replayProjectLeadBinding(
        [first, replacement].map((event) => ({
          payload: projectLeadPayload(event),
        })),
      ),
      replacement.state,
    );
  });

  await assertContractCase("PM-102/108: Lead turns require every current authority and receipt coordinate", () => {
    const state = designate({ currentAttemptId: "attempt:lead-1" }).state;
    const turn = {
      bindingGeneration: 1,
      logicalAgentId: firstAssignment.logicalAgentId,
      assignmentId: firstAssignment.assignmentId,
      assignmentGeneration: firstAssignment.assignmentGeneration,
      responsibilityAssignmentId:
        firstAssignment.responsibilityAssignmentId,
      responsibilityGeneration:
        firstAssignment.responsibilityGeneration,
      grantGeneration: firstAssignment.grantGeneration,
      attemptId: "attempt:lead-1",
      contextReceiptId: "receipt:1",
      contextReceiptHash: "sha256:receipt",
    };
    assert.equal(
      evaluateProjectLeadTurn(state, turn, true).status,
      "admitted",
    );
    assert.deepEqual(
      evaluateProjectLeadTurn(
        state,
        { ...turn, assignmentGeneration: 1 },
        true,
      ),
      { status: "refused", reason: "STALE_ASSIGNMENT" },
    );
    assert.deepEqual(evaluateProjectLeadTurn(state, turn, false), {
      status: "refused",
      reason: "INVALID_CONTEXT_RECEIPT",
    });
  });

  await assertContractCase("PM-103–106: consultation is relevant, bounded, and never auto-staffs", () => {
    const input = {
      consultationId: "consultation:1",
      projectId: "project-1",
      purpose: "review-plan",
      requirementSetVersionId: "requirements:v1",
      planVersionId: "plan:v1",
      templateKind: "softwareDelivery",
      question: "What risks and constraints should shape this plan?",
      requiredPerspectives: ["security", "ux"],
      participants: [
        {
          logicalAgentId: "agent:security",
          assignmentId: "assignment:security",
          assignmentGeneration: 1,
          responsibilityGeneration: 1,
          perspectives: ["security"],
        },
        {
          logicalAgentId: "agent:ux",
          assignmentId: "assignment:ux",
          assignmentGeneration: 1,
          responsibilityGeneration: 1,
          perspectives: ["ux"],
        },
      ],
      evidenceRequirements: ["stable evidence references for material claims"],
      outputSchemaId: "schema:consultation:v1",
      evidenceSchemaId: "schema:evidence:v1",
      bounds: {
        maxParticipants: 2,
        maxRounds: 2,
        maxTokens: 2000,
        maxCostMinor: 100,
        maxWallTimeMs: 60_000,
      },
      policyBounds: {
        maxParticipants: 4,
        maxRounds: 3,
        maxTokens: 5000,
        maxCostMinor: 500,
        maxWallTimeMs: 120_000,
      },
      stopCondition: "required perspectives responded",
      independentCommitRequired: true,
      createdAt: "2026-07-26T01:00:00.000Z",
    };
    const ready = createConsultationSpecification(input);
    assert.equal(ready.status, "ready");
    assert.deepEqual(
      ready.specification.participants.map(({ logicalAgentId }) => logicalAgentId),
      ["agent:security", "agent:ux"],
    );
    assert.throws(() => createConsultationSpecification({
      ...input,
      participants: [
        ...input.participants,
        {
          logicalAgentId: "agent:unrelated",
          assignmentId: "assignment:unrelated",
          assignmentGeneration: 1,
          responsibilityGeneration: 1,
          perspectives: ["marketing"],
        },
      ],
    }), /consultation participant bound exceeded/u);
    const gap = createConsultationSpecification({
      ...input,
      participants: input.participants.slice(0, 1),
    });
    assert.deepEqual(gap, {
      status: "gap",
      reason: "NO_ELIGIBLE_ASSIGNMENT",
      missingPerspectives: ["ux"],
    });
  });

  await assertContractCase("PM-107: status facts share one evidence-bearing as-of boundary", () => {
    assert.deepEqual(
      createProjectStatusView("project-1", "project-feed:10", [
        {
          key: "work-complete",
          kind: "completion",
          valueRef: "projection:work-1",
          evidenceRef: "event:work-1:8",
          asOf: "project-feed:10",
        },
      ]).asOf,
      "project-feed:10",
    );
    assert.throws(() =>
      createProjectStatusView("project-1", "project-feed:10", [
        {
          key: "work-complete",
          kind: "completion",
          valueRef: "projection:work-1",
          evidenceRef: "event:work-1:8",
          asOf: "project-feed:9",
        },
      ]),
    );
  });

  await assertContractCase("PM-107: forecasts require ranges, assumptions, and invalidation subjects", () => {
    const scenario = {
      scenarioId: "forecast:1",
      version: 1,
      projectId: "project-1",
      inputBoundary: "project-feed:10",
      affectedWorkRefs: ["work:1"],
      assumptions: ["capacity remains stable"],
      excludedUncertainties: ["vendor outage"],
      methodVersion: "method:v1",
      confidenceClass: "medium",
      range: {
        earliest: "2026-08-01T00:00:00.000Z",
        latest: "2026-08-15T00:00:00.000Z",
      },
      budgetInputRef: "budget:1",
      capacityInputRef: "capacity:1",
      dependencyInputRefs: ["dependency:1"],
      riskRefs: ["risk:1"],
      invalidationSubjects: ["capacity:1", "dependency:1"],
    };
    assert.deepEqual(validateForecastScenario(scenario), scenario);
    assert.throws(() =>
      validateForecastScenario({ ...scenario, assumptions: [] }),
    );
  });
}
