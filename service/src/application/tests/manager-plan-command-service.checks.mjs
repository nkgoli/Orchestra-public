/** Manager Plan proposal contracts over fixed Requirement Set state and recording Plan persistence. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ManagerPlanCommandService } from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact accepted-requirement binding, assigned ownership, Git coordinates and Task hashes without creating Jira work. */
export async function verifyContract() {
  const requirementVersion = {
    id: "requirements-version-1",
    ordinal: 1,
    contentHash: `sha256:${"1".repeat(64)}`,
  };
  const requirementState = {
    id: "requirements-1",
    tenantId: "tenant-1",
    projectId: "project-1",
    version: 3,
    versions: [requirementVersion],
    acceptedHead: { versionId: requirementVersion.id },
  };
  const content = {
    templateKind: "managerAuthored",
    templateVersion: "managerAuthored-v1",
    iterations: [{ clientRef: "delivery", title: "Delivery", description: "Ship the outcome" }],
    features: [{
      clientRef: "owned-outcome",
      iterationRef: "delivery",
      kind: "implementation",
      action: "work",
      title: "Owned outcome",
      description: "A bounded implementation",
      agentId: "agent-eli",
      requirementRefs: ["FR-1"],
      acceptanceCriterionRefs: ["AC-1"],
      acceptanceCriteria: ["The result is observable"],
      evidenceRequirements: ["Focused test evidence"],
      stopCondition: "Submit, block, or stop at the boundary.",
      dependsOn: [],
      expectedArtifacts: ["artifact:result"],
      riskRefs: ["RISK-1"],
      supersedesFeatureId: "feature:closed-v1",
    }],
    assumptions: ["The accepted environment is available."],
    openQuestions: [],
    risks: ["RISK-1: environment availability"],
  };
  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "agent", id: "manager-1" },
    correlationId: "correlation-1",
    classification: ["internal"],
    permissions: ["planVersion:write"],
  };

  /** Create a Plan command service with selectable requirements and digest, recording proposals only. */
  function fixture(state = requirementState, digest = () => "f".repeat(64)) {
    const proposed = [];
    let next = 0;
    const service = new ManagerPlanCommandService({
      plans: {

        /** Reject unexpected Plan reads or return the selected Requirement Set state. */
        async load() { throw new Error("unexpected load"); },

        /** Capture the authored Plan proposal without materializing Jira hierarchy. */
        async propose(command) {
          proposed.push(command);
          return { appendStatus: "appended", requestedState: {} };
        },
      },
      requirementSets: { /** Reject unexpected Plan reads or return the selected Requirement Set state. */
      async load() { return state; } },
      digest,
      uuid: () => `00000000-0000-4000-8000-${String(next += 1).padStart(12, "0")}`,
    });
    return { service, proposed };
  }

  await assertContractCase("FR-GIT-001/004, REQ-106: reviewable Plan content retains exact Git coordinates", async () => {
    const integration = { repositoryId: "repository:1", repositoryGeneration: 2, baseCommit: "a".repeat(40),
      operation: "integration", sourceCandidates: [{ candidateId: "candidate:1", commitSha: "b".repeat(40) }],
      targetRef: "refs/heads/main", expectedTargetCommit: "a".repeat(40) };
    for (const git of [integration, { repositoryId: integration.repositoryId, repositoryGeneration: 2,
      baseCommit: integration.baseCommit, operation: "work", historyPolicy: "rewrite" }]) {
    const context = fixture();
    await context.service.apply({ projectId: "project-1", sourceMessageId: "message-1",
      contextReceiptId: "receipt-1", eligibleAgentIds: new Set(["agent-eli"]), authority,
      actions: [{ clientRef: "plan-git", action: "propose", requirementSetId: "requirements-1",
        requirementSetVersionId: requirementVersion.id, expectedRequirementSetVersion: 3,
        content: { ...content, features: [{ ...content.features[0], artifactPolicy: "workspaceChanges", git }] } }] });
    assert.deepEqual(context.proposed[0].content.features[0].git, git);
    assert.deepEqual(context.proposed[0].content.tasks[0].git, git);
    assert.notEqual(context.proposed[0].content.tasks[0].git, git, "the committed contract is a snapshot");
    }
  });

  await assertContractCase("P10INTREFRESH-03/REQ-106: exact refresh grants survive Plan authoring and bind the Task hash", async () => {
    const grant = { repositoryId: "repository:1", repositoryGeneration: 2, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:plan" };
    const hashes = new Set();
    for (const gitUpstreamRefresh of [grant, { ...grant, repositoryId: "repository:2" }, { ...grant, repositoryGeneration: 3 },
      { ...grant, sourceRef: "refs/heads/main" }, { ...grant, expectedSourceCommit: "c".repeat(40) },
      { ...grant, expectedSourceVersion: 1 }, { ...grant, refreshKey: "refresh:other" }]) {
      const context = fixture(requirementState, (value) => createHash("sha256").update(value, "utf8").digest("hex"));
      await context.service.apply({ projectId: "project-1", sourceMessageId: "message-refresh-plan",
        contextReceiptId: "receipt-1", eligibleAgentIds: new Set(["agent-eli"]), authority,
        actions: [{ clientRef: "plan-refresh", action: "propose", requirementSetId: "requirements-1",
          requirementSetVersionId: requirementVersion.id, expectedRequirementSetVersion: 3,
          content: { ...content, features: [{ ...content.features[0], artifactPolicy: "evidenceOnly", gitUpstreamRefresh }] } }] });
      const proposed = context.proposed[0].content;
      for (const entry of [proposed.features[0], proposed.tasks[0]]) {
        assert.deepEqual(entry.gitUpstreamRefresh, gitUpstreamRefresh);
        assert.notEqual(entry.gitUpstreamRefresh, gitUpstreamRefresh);
        assert.equal(entry.git, undefined);
      }
      hashes.add(proposed.tasks[0].taskHash);
    }
    assert.equal(hashes.size, 7, "every exact granted coordinate belongs to the authored Task hash");
  });

  await assertContractCase("REQ-105/106 PM-104: Manager-authored Plan binds exact accepted requirements without Jira", async () => {
    const context = fixture();
    await context.service.apply({
      projectId: "project-1",
      sourceMessageId: "message-1",
      contextReceiptId: "receipt-1",
      eligibleAgentIds: new Set(["agent-eli"]),
      authority,
      actions: [{
        clientRef: "plan-v1",
        action: "propose",
        requirementSetId: "requirements-1",
        requirementSetVersionId: requirementVersion.id,
        expectedRequirementSetVersion: 3,
        content,
      }],
    });

    assert.equal(context.proposed.length, 1);
    const command = context.proposed[0];
    assert.equal(command.requirementSetBinding.requirementSetVersionId, requirementVersion.id);
    assert.equal(command.content.features[0].assignedAgentId, "agent-eli");
    assert.deepEqual(command.content.tasks[0].requirementKeys, ["FR-1"]);
    assert.deepEqual(command.content.tasks[0].acceptanceCriterionKeys, ["AC-1"]);
    assert.deepEqual(command.content.tasks[0].evidenceRequirements, ["Focused test evidence"]);
    assert.equal(command.content.features[0].supersedesFeatureId, "feature:closed-v1");
  });

  await assertContractCase("REQ-105/PM-104: Plan proposal refuses stale binding and service-selected ownership", async () => {
    const context = fixture();
    const input = {
      projectId: "project-1",
      sourceMessageId: "message-1",
      contextReceiptId: "receipt-1",
      eligibleAgentIds: new Set(["agent-other"]),
      authority,
      actions: [{
        clientRef: "plan-v1",
        action: "propose",
        requirementSetId: "requirements-1",
        requirementSetVersionId: requirementVersion.id,
        expectedRequirementSetVersion: 3,
        content,
      }],
    };
    await assert.rejects(context.service.apply(input), /MANAGER_PLAN_OWNER_INVALID/u);

    await assert.rejects(fixture().service.apply({
      ...input,
      eligibleAgentIds: new Set(["agent-eli"]),
      actions: [{ ...input.actions[0], expectedRequirementSetVersion: 2 }],
    }), /MANAGER_PLAN_REQUIREMENT_BINDING_INVALID/u);
  });
}
