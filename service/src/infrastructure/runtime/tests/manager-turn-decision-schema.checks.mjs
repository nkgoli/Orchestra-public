/** Manager decision semantic codecs for exact Git grants and bounded optional fields. */

import assert from "node:assert/strict";
import { parseManagerTurnDecision } from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify action-specific refresh authority in the typed decision parser. */
export async function verifyContract() {

  await assertContractCase("P10INTREFRESH-03/PM-125: all authoring codecs preserve capture-only refresh authority", () => {
    const grant = { repositoryId: "repository:1", repositoryGeneration: 2, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:task" };
    const remoteExecution = { executionBackendId: "remote:one", workerNodeId: "worker:one", workerPeerId: "peer:one",
      runtimeId: "runtime:one", capabilityId: "capability:one", contextMode: "fullProject", contextModeReasonRef: "reason:exact",
      readPaths: ["."], writePaths: ["."], baseRevision: "a".repeat(40), selectionExplanation: "Exact owner placement.", policyVersion: "policy:one" };
    const invalidGrants = [null, [], false, "capture", { ...grant, sourceRoot: "private-canary" },
      { ...grant, repositoryId: "x".repeat(513) }, { ...grant, repositoryGeneration: 0 },
      { ...grant, expectedSourceVersion: -1 }, { ...grant, expectedSourceVersion: 0.5 },
      { ...grant, expectedSourceVersion: Number.MAX_SAFE_INTEGER + 1 }, { ...grant, expectedSourceCommit: "HEAD" },
      { ...grant, refreshKey: "x".repeat(129) },
      ...["main", "refs/tags/v1", "refs/heads/a..b", "refs/heads/a//b", "refs/heads/a/", "refs/heads/.hidden",
        "refs/heads/a/.hidden", "refs/heads/a.lock/b", "refs/heads/a./b", "refs/heads/a b", "refs/heads/a\\b"].map((sourceRef) => ({ ...grant, sourceRef }))];
    for (const key of Object.keys(grant)) { const missing = { ...grant }; delete missing[key]; invalidGrants.push(missing); }
    const common = { clientRef: "capture", workItemId: "task:1", expectedVersion: 3,
      parentFeatureId: "feature:1", parentIterationId: "iteration:1", expectedParentVersion: 2,
      agentId: "agent:1", dependencyWorkItemIds: [], taskAction: "work", featureAction: "work", artifactPolicy: "evidenceOnly",
      kind: "implementation", title: "Admit exact source", description: "Capture the Lead-selected local source.",
      priority: "P1", acceptanceCriteria: ["Return the selected receipt."], evidenceRequirements: ["Immutable admission receipt."],
      stopCondition: "Ask @manager to choose continuation after capture.", reason: "The human requested source synchronization." };

    /** Parse a single Jira action through the complete Manager decision envelope. */
    const parseAction = (action) => parseManagerTurnDecision(JSON.stringify({ kind: "jiraActions", intent: "Assign exact capture.", reply: "Assigned.", actions: [action] })).actions[0];
    // ADR-270: Tasks are filed only through delegate_work; the retired creation actions are rejected.
    for (const action of ["createFeature", "createTask"]) {
      assert.throws(() => parseAction({ ...common, action }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
    }
    for (const action of ["update", "start", "handover"]) {
      const input = { ...common, action, gitUpstreamRefresh: grant };
      const parsed = parseAction(input);
      assert.deepEqual(parsed.gitUpstreamRefresh, grant, action);
      assert.equal(parsed.git, undefined, "the permission does not invent a Git work or integration contract");
      assert.deepEqual(parseAction(parsed), parsed, `${action} round-trip`);
      assert.equal(Object.hasOwn(parseAction({ ...common, action }), "gitUpstreamRefresh"), false);
      for (const gitUpstreamRefresh of invalidGrants) assert.throws(() => parseAction({ ...input, gitUpstreamRefresh }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
      for (const mode of ["publishPreview", "verifyPreview"]) assert.throws(() => parseAction({ ...input,
        taskAction: mode, featureAction: mode, artifactPolicy: "projectOutput" }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
      const git = { repositoryId: grant.repositoryId, repositoryGeneration: grant.repositoryGeneration, baseCommit: "a".repeat(40), operation: "work" };
      assert.deepEqual(parseAction({ ...input, git }).gitUpstreamRefresh, grant);
      assert.throws(() => parseAction({ ...input, git: { ...git, repositoryGeneration: 3 } }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
      assert.deepEqual(parseAction({ ...common, action, remoteExecution }).remoteExecution, remoteExecution, "ungranted remote Tasks remain supported");
      assert.throws(() => parseAction({ ...input, remoteExecution }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
    }
    assert.throws(() => parseAction({ action: "update", workItemId: "task:1", expectedVersion: 3,
      gitUpstreamRefresh: grant, reason: "Incomplete replacement." }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
    for (const action of ["assign", "block", "clearBlock", "link", "requestChanges", "reopen", "cancel", "close"]) {
      assert.throws(() => parseAction({ ...common, action, gitUpstreamRefresh: grant }), /MANAGER_TURN_JIRA_ACTIONS_INVALID/u);
    }
    const feature = { ...common, action: "work", iterationRef: "delivery", requirementRefs: ["req-1"], acceptanceCriterionRefs: ["ac-1"], gitUpstreamRefresh: grant };
    const initial = { kind: "projectWork", intent: "Assign exact capture.", reply: "Assigned.",
      requirements: { desiredOutcome: "Synchronize selected source.", requirements: [{ clientRef: "req-1", text: "Synchronize selected source.", priority: "P1", priorityRationale: "Requested." }], assumptions: [], openQuestions: [] },
      iteration: { title: "Delivery", description: "Deliver selected source." }, features: [feature] };
    assert.deepEqual(parseManagerTurnDecision(JSON.stringify(initial)).features[0].gitUpstreamRefresh, grant);
    for (const action of ["propose", "revise"]) {
      const envelope = { kind: "planActions", intent: "Author exact capture.", reply: "Plan recorded.", actions: [{ action,
        clientRef: "capture-plan", requirementSetId: "requirements:1", requirementSetVersionId: "requirements:v1", expectedRequirementSetVersion: 2,
        planId: "plan:1", expectedVersion: 2, parentVersionId: "plan:v1", plan: { templateKind: "managerAuthored", templateVersion: "managerAuthored-v1",
          iterations: [{ clientRef: "delivery", title: "Delivery", description: "Deliver selected source." }], features: [feature], assumptions: [], openQuestions: [], risks: [] } }] };
      assert.deepEqual(parseManagerTurnDecision(JSON.stringify(envelope)).actions[0].content.features[0].gitUpstreamRefresh, grant);
      for (const invalidFeature of [{ ...feature, action: "verifyPreview", artifactPolicy: "projectOutput" },
        { ...feature, gitUpstreamRefresh: null }, { ...feature, remoteExecution }]) {
        const invalid = structuredClone(envelope); invalid.actions[0].plan.features[0] = invalidFeature;
        assert.throws(() => parseManagerTurnDecision(JSON.stringify(invalid)), /MANAGER_TURN_PLAN_ACTIONS_INVALID/u);
      }
    }
  });
}
