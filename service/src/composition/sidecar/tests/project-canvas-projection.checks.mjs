// Verifies the contextual project canvas projection assembled by the sidecar.
import assert from "node:assert/strict";
import { projectCanvasProjections } from "../../../../dist/composition/sidecar/project-canvas-projection.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {

  // Builds a coherent requirement, plan, Jira, and runtime projection fixture.
  function fixture() {
    const requirementVersion = {
      id: "requirement-version-2",
      ordinal: 2,
      contentHash: "sha256:requirement-2",
      content: {
        desiredOutcome: "Ship a reviewable planning experience",
        functionalRequirements: [{ key: "REQ-1", text: "Show the plan", sourceKeys: ["source-1"], priority: "P1", priorityRationale: "Core" }],
        nonfunctionalRequirements: [],
        constraints: [],
        exclusions: [],
        priorities: [],
        assumptions: [],
        openQuestions: [{ key: "Q-1", text: "Which launch date?", sourceKeys: ["source-1"], blocking: true, status: "open", affectsDecision: "Release date" }],
        acceptanceCriteria: [{ key: "AC-1", text: "Plan is visible", sourceKeys: ["source-1"], requirementKeys: ["REQ-1"], verifierKind: "human", evidenceSchemaId: "evidence-v1" }],
        risks: [],
        dependencies: [],
        sources: [{ key: "source-1", kind: "chatMessage", ref: "message-1", required: true }],
        extension: { kind: "managerAuthored", version: "managerAuthored-v1", categories: [] },
      },
    };
    const requirementSets = [{
      id: "requirement-set-1",
      tenantId: "tenant-1",
      projectId: "project-1",
      version: 4,
      headGeneration: 2,
      versions: [requirementVersion],
      standings: [{ versionId: requirementVersion.id, lifecycle: "accepted" }],
      acceptedHead: { requirementSetId: "requirement-set-1", versionId: requirementVersion.id, ordinal: 2, contentHash: requirementVersion.contentHash },
      acceptances: [],
      requirementsOutdatedPlanVersionIds: [],
    }];
    const planVersion = {
      id: "plan-version-1",
      ordinal: 1,
      contentHash: "sha256:plan-1",
      requirementSetBinding: { requirementSetId: "requirement-set-1", requirementSetVersionId: requirementVersion.id },
      content: {
        objectiveRef: "objective-1",
        templateKind: "managerAuthored",
        templateVersion: "manager-authored-v1",
        milestones: [{ milestoneId: "milestone-1", titleRef: "Milestone one", title: "Milestone one", featureIds: ["feature-1"] }],
        features: [{ featureId: "feature-1", milestoneId: "milestone-1", titleRef: "Feature one", title: "Feature one", taskIds: ["task-1"] }],
        tasks: [{ taskId: "task-1", taskKey: "TASK-1", taskHash: "sha256:task-1", milestoneId: "milestone-1", featureId: "feature-1", kind: "implementation", titleRef: "Build canvas", title: "Build canvas", descriptionRef: "description-1", requirementKeys: ["REQ-1"], acceptanceCriterionKeys: ["AC-1"], assignedAgentId: "C1", dependsOnTaskIds: ["task-0"] }],
        assumptions: [],
        openQuestions: [],
      },
    };
    const planVersions = [{
      id: "plan-1",
      tenantId: "tenant-1",
      projectId: "project-1",
      version: 2,
      versions: [planVersion],
      acceptedHead: { versionId: planVersion.id, ordinal: 1, contentHash: planVersion.contentHash },
    }];
    const consultations = [{
      id: "consultation-1",
      tenantId: "tenant-1",
      projectId: "project-1",
      version: 2,
      status: "needsDecision",
      specification: {
        purpose: "Challenge the launch plan",
        question: "Is the launch safe?",
        requirementSetVersionId: requirementVersion.id,
        participants: [{ logicalAgentId: "C2" }, { logicalAgentId: "C3" }],
      },
      responses: [{ findings: [{ evidenceRefs: ["evidence:consultation-1"] }], risks: [], openQuestions: [] }],
      failures: [{ participantId: "C3" }],
    }];
    const workItems = [{
      id: "work-item-1",
      version: 3,
      lifecycle: "IN_PROGRESS",
      planTask: { planVersionId: planVersion.id, taskId: "task-1" },
      checks: [],
      evidence: [{ id: "evidence-1" }],
    }];
    return { requirementSets, planVersions, consultations, workItems };
  }

  await assertContractCase("UI-150/UI-151/UI-152/UI-153/UI-156: publishes exact Vision and Blueprint projections at one boundary", () => {
    const input = {
      tenantId: "tenant-1",
      projectId: "project-1",
      asOfPosition: "event-42",
      asOfInstant: "2026-08-13T12:00:00.000Z",
      ...fixture(),
    };
    const first = projectCanvasProjections(input);
    const second = projectCanvasProjections(structuredClone(input));

    assert.deepEqual(first, second);
    assert.deepEqual(first.map(({ envelope }) => envelope.projectionName), [
      "ProjectVisionCanvas",
      "ProjectBlueprintCanvas",
    ]);
    assert.ok(first.every(({ envelope }) => envelope.asOf === "2026-08-13T12:00:00.000Z"));
    assert.ok(first.every(({ envelope }) => envelope.snapshotGeneration === "project-feed:event-42"));
    assert.equal(first[0].envelope.viewModel.kind, "vision");
    assert.equal(first[0].envelope.viewModel.groups[1].facts[0].stateLabel, "Blocking");
    assert.equal(first[0].envelope.viewModel.groups[2].facts[0].stateLabel, "Manager decision needed");
    assert.equal(first[0].envelope.viewModel.groups[2].facts[0].detail, "2 of 2 specialists finished · 1 response · 1 failure");
    assert.ok(first[0].envelope.evidenceCoordinates.includes("evidence:consultation-1"));
    assert.equal(first[1].envelope.viewModel.kind, "blueprint");
    const task = first[1].envelope.viewModel.groups[0].facts.find(({ factId }) => factId === "task:task-1");
    assert.equal(task.state, "observed");
    assert.equal(task.stateLabel, "IN_PROGRESS");
    assert.ok(task.sourceCoordinates.includes("work-item:work-item-1@3"));
    assert.ok(task.evidenceCoordinates.includes("evidence:evidence-1"));
  });

  await assertContractCase("UI-152: chat-like labels cannot fabricate completion and an unaccepted plan has no Blueprint", () => {
    const data = fixture();
    data.workItems[0].titleRef = "Done according to chat";
    data.planVersions[0].acceptedHead = undefined;
    const projections = projectCanvasProjections({
      tenantId: "tenant-1",
      projectId: "project-1",
      asOfPosition: "event-43",
      asOfInstant: "2026-08-13T12:01:00.000Z",
      ...data,
    });

    assert.deepEqual(projections.map(({ envelope }) => envelope.viewKind), ["vision"]);
    assert.equal(projections[0].envelope.viewModel.groups[0].facts[0].state, "observed");
  });

  await assertContractCase("UI-151/UI-152: Vision prefers the proposed successor and Blueprint excludes unrelated work", () => {
    const data = fixture();
    const successor = structuredClone(data.requirementSets[0].versions[0]);
    successor.id = "requirement-version-3";
    successor.ordinal = 3;
    successor.contentHash = "sha256:requirement-3";
    successor.content.desiredOutcome = "Ship the revised outcome";
    data.requirementSets[0].versions.push(successor);
    data.requirementSets[0].standings.push({
      versionId: successor.id,
      lifecycle: "proposed",
    });
    data.workItems.push({
      id: "unrelated-work-item",
      version: 99,
      lifecycle: "CLOSED",
      planTask: { planVersionId: "other-plan", taskId: "other-task" },
      checks: [],
      evidence: [],
    });

    const projections = projectCanvasProjections({
      tenantId: "tenant-1",
      projectId: "project-1",
      asOfPosition: "event-44",
      asOfInstant: "2026-08-13T12:02:00.000Z",
      ...data,
    });

    assert.equal(projections[0].envelope.viewModel.desiredOutcome, "Ship the revised outcome");
    assert.ok(!projections[1].envelope.subjectIds.includes("unrelated-work-item"));
    assert.ok(!projections[1].envelope.invalidationSubjects.includes("work-item:unrelated-work-item"));
  });
}
