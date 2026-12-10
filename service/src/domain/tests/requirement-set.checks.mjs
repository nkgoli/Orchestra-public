/** Checks immutable requirement versions, explicit acceptance, and exact downstream Plan bindings. */

import assert from "node:assert/strict";
import {
  RequirementSetGateError,
  acceptRequirementVersion,
  computeRequirementSemanticDiff,
  createRequirementSet,
  projectDiscovery,
  proposeRequirementVersion,
  replayRequirementSet,
  requirementCheckpointReferences,
  requirementSetPayload,
  reviseRequirementSet,
  validatePlanRequirementBinding,
} from "../../../dist/domain/index.js";
import { FakeRequirementSetFactory } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies replay, blocking questions, semantic impact, supersession holds, and discovery of explicit gaps. */
export async function verifyContract() {
  const agent = { kind: "agent", id: "agent:lead" };
  const human = { kind: "human", id: "user:owner" };
  const contentFactory = new FakeRequirementSetFactory();

  /** Creates the agent-authored first version with stable provenance and caller-selected content. */
  function create(content = contentFactory.content()) {
    return createRequirementSet({
      requirementSetId: "requirements-1",
      tenantId: "tenant-1",
      projectId: "project-1",
      versionId: "requirements-v1",
      contentHash: "sha256:requirements-v1",
      content,
      authoredBy: agent,
      contextReceiptId: "context-1",
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      policyVersion: "policy-1",
      createdAt: "2026-07-26T00:00:00.000Z",
    });
  }

  /** Builds an impact assessment matching the diff materiality, with explicit effects supplied by each case. */
  function impact(diff, overrides = {}) {
    return {
      id: "impact-1",
      impactHash: "sha256:impact",
      semanticDiffHash: "sha256:diff",
      asOf: "project-feed:1",
      materiality: diff.materiality,
      affectedPlanVersionIds: [],
      affectedPlanTaskIds: [],
      affectedWorkItemIds: [],
      affectedAttemptIds: [],
      affectedCheckIds: [],
      affectedEvidenceIds: [],
      scheduleEffects: [],
      budgetEffects: [],
      reworkRefs: [],
      riskRefs: [],
      approvalRefs: [],
      safeBoundaryHolds: [],
      unknownCategories: [],
      ...overrides,
    };
  }

  /** Computes the diff against the accepted head and supplies matching acceptance evidence before applying case overrides. */
  function accept(state, versionId, actor = human, overrides = {}) {
    const version = state.versions.find(({ id }) => id === versionId);
    const current = state.acceptedHead
      ? state.versions.find(({ id }) => id === state.acceptedHead.versionId)
      : undefined;
    const diff = computeRequirementSemanticDiff(current, version);
    return acceptRequirementVersion(state, {
      versionId,
      expectedContentHash: version.contentHash,
      ...(state.acceptedHead
        ? { parentAcceptedVersionId: state.acceptedHead.versionId }
        : {}),
      semanticDiff: diff,
      semanticDiffHash: "sha256:diff",
      expectedSemanticDiffHash: "sha256:diff",
      impact: impact(diff),
      expectedImpactHash: "sha256:impact",
      actionHash: "sha256:action",
      expectedActionHash: "sha256:action",
      policyVersion: "policy-1",
      approvalVersion: "approval-1",
      requiredApprovalsSatisfied: true,
      policyHold: false,
      missingRequiredSourceKeys: [],
      invalidCriterionKeys: [],
      unknownImpactBlocks: true,
      actor,
      acceptedAt: "2026-07-26T00:01:00.000Z",
      reasonRef: "decision:user-1",
      ...overrides,
    });
  }

  await assertContractCase("REQ-101/102: immutable versions and lifecycle reconstruct from events", () => {
    const created = create();
    const proposed = proposeRequirementVersion(
      created.state,
      "requirements-v1",
      agent,
      "2026-07-26T00:00:30.000Z",
    );
    const accepted = accept(proposed.state, "requirements-v1");
    const replayed = replayRequirementSet(
      [created, proposed, accepted].map((event) => ({
        payload: requirementSetPayload(event),
      })),
    );

    assert.deepEqual(replayed, accepted.state);
    assert.equal(replayed.acceptedHead.versionId, "requirements-v1");
    assert.equal(replayed.versions.length, 1);
    assert.equal(replayed.headGeneration, 1);
  });

  await assertContractCase("PM-123/REQ-101: Manager-authored requirements are a generic typed template", () => {
    const content = contentFactory.content({
      extension: {
        kind: "managerAuthored",
        version: "managerAuthored-v1",
        categories: ["customer-outcome"],
      },
    });
    assert.equal(
      create(content).state.versions[0].content.extension.kind,
      "managerAuthored",
    );
    assert.throws(
      () => create({
        ...content,
        extension: { ...content.extension, categories: [""] },
      }),
      /managerAuthored\.category/u,
    );
  });

  await assertContractCase("REQ-103/104: acceptance is human-only and blocking questions fail closed", () => {
    const blocked = create(
      contentFactory.content({
        openQuestions: [
          {
            key: "Q-1",
            text: "Which supported release channel?",
            sourceKeys: ["source:user-1"],
            blocking: true,
            status: "open",
            affectsDecision: "release-plan",
          },
        ],
      }),
    );
    const proposed = proposeRequirementVersion(
      blocked.state,
      "requirements-v1",
      agent,
      "2026-07-26T00:00:30.000Z",
    );
    assert.throws(
      () => accept(proposed.state, "requirements-v1", agent),
      RequirementSetGateError,
    );
    assert.throws(
      () => accept(proposed.state, "requirements-v1"),
      /blocking question remains open/,
    );
  });

  await assertContractCase("REQ-105: semantic diff is deterministic and independent of narrative", () => {
    const created = create();
    const changedContent = contentFactory.content({
      desiredOutcome: "Ship the accepted Orchestra experience.",
    });
    const revised = reviseRequirementSet(created.state, {
      versionId: "requirements-v2",
      parentVersionId: "requirements-v1",
      contentHash: "sha256:requirements-v2",
      content: changedContent,
      authoredBy: agent,
      contextReceiptId: "context-2",
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      policyVersion: "policy-1",
      createdAt: "2026-07-26T00:02:00.000Z",
    });
    const first = computeRequirementSemanticDiff(
      revised.state.versions[0],
      revised.state.versions[1],
    );
    const second = computeRequirementSemanticDiff(
      revised.state.versions[0],
      revised.state.versions[1],
    );
    assert.deepEqual(first, second);
    assert.equal(first.materiality, "material");
    assert.deepEqual(first.materialReasons, ["desiredOutcome"]);
  });

  await assertContractCase("REQ-105: material replacement supersedes one head and holds affected dispatch", () => {
    const initial = proposeRequirementVersion(
      create().state,
      "requirements-v1",
      agent,
      "2026-07-26T00:00:30.000Z",
    );
    const acceptedV1 = accept(initial.state, "requirements-v1");
    const impactAssessment = {
      scheduleEffects: ["Replace the delivery cycle."],
      budgetEffects: [],
      reworkRefs: ["feature:closed-v1"],
      riskRefs: ["risk:replacement"],
      approvalRefs: ["approval:owner"],
      safeBoundaryHolds: ["run:1"],
      unknownCategories: [],
    };
    const revised = reviseRequirementSet(acceptedV1.state, {
      versionId: "requirements-v2",
      parentVersionId: "requirements-v1",
      contentHash: "sha256:requirements-v2",
      content: contentFactory.content({
        desiredOutcome: "Ship a materially revised Orchestra experience.",
      }),
      authoredBy: agent,
      contextReceiptId: "context-2",
      classification: ["internal"],
      retentionPolicyId: "retention-1",
      policyVersion: "policy-1",
      createdAt: "2026-07-26T00:02:00.000Z",
      impactAssessment,
    });
    impactAssessment.reworkRefs[0] = "feature:mutated";
    const proposed = proposeRequirementVersion(
      revised.state,
      "requirements-v2",
      agent,
      "2026-07-26T00:02:30.000Z",
    );
    const version = proposed.state.versions[1];
    const diff = computeRequirementSemanticDiff(
      proposed.state.versions[0],
      version,
    );
    const replaced = accept(proposed.state, "requirements-v2", human, {
      impact: impact(diff, {
        affectedPlanVersionIds: ["plan-v1"],
        safeBoundaryHolds: ["run:1"],
      }),
    });

    assert.equal(replaced.state.acceptedHead.versionId, "requirements-v2");
    assert.equal(replaced.state.headGeneration, 2);
    assert.deepEqual(replaced.state.requirementsOutdatedPlanVersionIds, [
      "plan-v1",
    ]);
    assert.deepEqual(replaced.state.dispatchHolds, ["run:1"]);
    assert.deepEqual(version.impactAssessment.reworkRefs, ["feature:closed-v1"]);
    assert.equal(replaced.state.versions[0].id, "requirements-v1");
    assert.equal(
      replaced.state.standings.find(
        ({ versionId }) => versionId === "requirements-v1",
      ).lifecycle,
      "superseded",
    );
  });

  await assertContractCase("REQ-106/111: Plan and checkpoint resolve the exact accepted binding", () => {
    const proposed = proposeRequirementVersion(
      create().state,
      "requirements-v1",
      agent,
      "2026-07-26T00:00:30.000Z",
    );
    const state = accept(proposed.state, "requirements-v1").state;
    const binding = {
      tenantId: "tenant-1",
      projectId: "project-1",
      requirementSetId: "requirements-1",
      requirementSetVersionId: "requirements-v1",
      requirementSetOrdinal: 1,
      requirementSetContentHash: "sha256:requirements-v1",
    };
    const decision = validatePlanRequirementBinding(state, {
      binding,
      taskMappings: [
        {
          taskKey: "TASK-1",
          requirementKeys: ["REQ-101"],
          acceptanceCriterionKeys: ["AC-REQ-001"],
        },
      ],
      allowHistoricalAcceptedVersion: false,
    });
    assert.equal(decision.status, "accepted");
    assert.equal(
      validatePlanRequirementBinding(state, {
        binding: {
          ...binding,
          requirementSetContentHash: "sha256:wrong",
        },
        taskMappings: [],
        allowHistoricalAcceptedVersion: false,
      }).status,
      "hashMismatch",
    );
    assert.deepEqual(
      requirementCheckpointReferences(state, {
        planVersionId: "plan-v1",
        planVersionHash: "sha256:plan-v1",
        binding,
      }),
      {
        requirementSetId: "requirements-1",
        acceptedVersionId: "requirements-v1",
        acceptedVersionOrdinal: 1,
        acceptedContentHash: "sha256:requirements-v1",
        boundPlanVersionId: "plan-v1",
        boundPlanVersionHash: "sha256:plan-v1",
        dispatchHeld: false,
      },
    );
  });

  await assertContractCase("REQ-103: discovery exposes only explicit decision-affecting gaps", () => {
    const state = create(
      contentFactory.content({
        openQuestions: [
          {
            key: "Q-1",
            text: "Which channel?",
            sourceKeys: ["source:user-1"],
            blocking: false,
            status: "open",
            affectsDecision: "release-plan",
          },
        ],
      }),
    ).state;
    const projection = projectDiscovery(state, "requirements-v1");
    assert.equal(projection.blockingQuestions.length, 0);
    assert.deepEqual(
      projection.nonBlockingQuestions.map(({ key }) => key),
      ["Q-1"],
    );
  });
}
