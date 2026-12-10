/** Contract cases for retained checkout custody and the runtime context fakes; no real Git or agent process is started. */

import assert from "node:assert/strict";
import {
  FakeCodingAgentTaskContexts,
  FakeManagerContextBridge,
  FakeProjectReadContextBridge,
  FakeProjectGitWorkspace,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks branch and writer isolation, staged candidate publication, revision admission, and copied context bindings. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-001/004/PM-125: dependency repair fake requires an explicit script and exposes detached historical positive receipts after a writer changes", async () => {
    const custody = new FakeProjectGitWorkspace();
    const binding = await custody.prepareProject({ projectId: "repair", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = { projectId: "repair", workItemId: "task", agentId: "owner", attemptId: "first", fence: 1,
      git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: binding.currentCommit, operation: "work" } };
    const attempt = await custody.allocate(input); await custody.activateAttempt(attempt, async () => {});
    const operation = { ...input, operationId: "repair:one" };
    await assert.rejects(custody.repairTaskDependencies(operation, async () => {}), /FAKE_DEPENDENCY_REPAIR_NOT_SCRIPTED/u);
    assert.equal(await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:one" }), undefined);
    const result = { status: "repaired", previousCommit: binding.currentCommit, commitSha: "a".repeat(40) };
    custody.stageDependencyRepair(operation.operationId, result);
    await assert.rejects(custody.repairTaskDependencies(operation, async () => { throw new Error("REVOKED"); }), /REVOKED/u);
    assert.equal(await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:one" }), undefined);
    assert.deepEqual(await custody.repairTaskDependencies(operation, async () => {}), result);
    const receipt = await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:one" });
    receipt.commitSha = "f".repeat(40);
    const next = await custody.allocate({ ...input, attemptId: "next", fence: 2, retainedWorkspace: attempt });
    await custody.activateAttempt(next, async () => {});
    await assert.rejects(custody.repairTaskDependencies(operation, async () => {}), /WORKSPACE_WRITER_CHANGED/u);
    assert.deepEqual(await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:one" }), { ...result, workItemId: "task" });
    const noChange = { status: "alreadyIntegrated", previousCommit: "b".repeat(40), commitSha: "b".repeat(40) };
    custody.stageDependencyRepair("repair:already", noChange);
    assert.deepEqual(await custody.repairTaskDependencies({ ...input, attemptId: "next", fence: 2, operationId: "repair:already" }, async () => {}), noChange);
    assert.deepEqual(await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:already" }), { ...noChange, workItemId: "task" });
    custody.stageDependencyRepair("repair:dirty", { status: "needsWork", reasonCode: "PROJECT_GIT_WORKSPACE_DIRTY" });
    await custody.repairTaskDependencies({ ...input, attemptId: "next", fence: 2, operationId: "repair:dirty" }, async () => {});
    assert.equal(await custody.readTaskDependencyRepair({ projectId: "repair", operationId: "repair:dirty" }), undefined);
  });
  await assertContractCase("P10TASKBRANCH-02/FR-GIT-001: custody fake retains provisioned and agent-selected work branches", async () => {
    const custody = new FakeProjectGitWorkspace();
    const binding = await custody.prepareProject({ projectId: "branches", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const input = { projectId: "branches", workItemId: "first", agentId: "owner", attemptId: "first", fence: 1,
      git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: binding.currentCommit, operation: "work" } };
    const first = await custody.allocate(input);
    assert.match(first.branch, /^orchestra\/work-[0-9a-z]{19}-[0-9a-z]{19}$/u);
    await custody.activateAttempt(first, async () => {});
    assert.deepEqual(await custody.allocate(input), first);
    const other = await custody.allocate({ ...input, agentId: "owner", workItemId: "other", attemptId: "other" });
    assert.notEqual(other.branch, first.branch);
    assert.notEqual(other.workspace, first.workspace);
    await assert.rejects(custody.restoreAttempt({ ...first, gitDirectory: other.gitDirectory }), /WORKSPACE_MISMATCH/u);
    const shared = await custody.prepareProject({ projectId: "shared", repositoryId: "shared-repo", repositoryGeneration: 1,
      sourceKind: "git", sourceRoot: binding.workspaceRoot, workspaceRoot: binding.workspaceRoot });
    const collision = await custody.allocate({ ...input, projectId: shared.projectId, attemptId: "collision",
      git: { ...input.git, repositoryId: shared.repositoryId, baseCommit: shared.currentCommit } });
    assert.equal(collision.gitCommonDirectory, first.gitCommonDirectory);
    assert.notEqual(collision.branch, first.branch);
    assert.notEqual(collision.workspace, first.workspace);
    const next = await custody.allocate({ ...input, workItemId: "next", attemptId: "next" });
    assert.notEqual(next.workspace, first.workspace);
    assert.notEqual(next.branch, first.branch);
    custody.stageResult("first", { branch: "feature/continuing", commitSha: "b".repeat(40), changedPaths: [] });
    const selected = await custody.allocate({ ...input, agentId: "new-owner", attemptId: "custom", fence: 2, retainedWorkspace: first });
    assert.equal(selected.branch, "feature/continuing");
    assert.equal(selected.gitCommonDirectory, first.gitCommonDirectory);
    assert.equal(other.gitCommonDirectory, first.gitCommonDirectory);
    assert.notEqual(other.gitDirectory, first.gitDirectory);
    await assert.rejects(custody.activateAttempt(selected, async () => { throw new Error("STOP_UNCONFIRMED"); }), /STOP_UNCONFIRMED/u);
    await custody.activateAttempt(selected, async previous => { assert.equal(previous, first.attemptId); });
    await assert.rejects(custody.activateAttempt(first, async () => { assert.fail("stale writer"); }), /WORKSPACE_WRITER_CHANGED/u);
    assert.deepEqual(await custody.readWorkspaceWriter(input.projectId, input.workItemId), selected);
    await assert.rejects(custody.allocate({ ...input, workItemId: "foreign", attemptId: "foreign", retainedWorkspace: first }), /WORKSPACE_CONFLICT/u);
    const resumed = await custody.allocate({ ...input, agentId: "new-owner", attemptId: "last", fence: 3 });
    assert.equal(resumed.branch, selected.branch);
    assert.equal((await custody.readProject("branches")).currentCommit, binding.currentCommit);
  });
  await assertContractCase("UI-106/120: custody fake scripts intermediate setup progress and terminal failure", async () => {
    const custody = new FakeProjectGitWorkspace();
    const observations = [];
    custody.stagePreparation("progress", async (observe) => {
      observe({ stage: "inspecting" });
      observe({ stage: "checking", completedFiles: 1, totalFiles: 2 });
      throw new Error("scripted-stop");
    });
    await assert.rejects(custody.prepareProject({ projectId: "progress", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" },
      (progress) => observations.push(progress)), /scripted-stop/u);
    assert.deepEqual(observations, [{ stage: "inspecting" }, { stage: "checking", completedFiles: 1, totalFiles: 2 }]);
    assert.equal(await custody.readProject("progress"), undefined);
  });
  await assertContractCase("FR-GIT-001/004/PM-125: custody fake distinguishes rewritten work from automatic or history-replacing integration", async () => {
    const custody = new FakeProjectGitWorkspace();
    const binding = await custody.prepareProject({ projectId: "rewrite", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    for (const policy of [undefined, "preserve", "rewrite"]) {
      const input = { projectId: "rewrite", workItemId: "task", agentId: "owner", attemptId: `attempt:${policy ?? "legacy"}`, fence: 1,
        git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: binding.currentCommit, operation: "work",
          ...(policy === undefined ? {} : { historyPolicy: policy }) } };

      const workspace = (await custody.allocate(input)).workspace;
      custody.stageResult(input.attemptId, { commitSha: "b".repeat(40), changedPaths: [], baseIsAncestor: false });
      if (policy !== "rewrite") await assert.rejects(custody.seal({ ...input, workspace }), /BASE_NOT_ANCESTOR/u);
      else {
        const candidate = await custody.seal({ ...input, workspace });
        assert.equal(candidate.baseCommit, binding.currentCommit); assert.equal(candidate.git.historyPolicy, "rewrite");
        assert.deepEqual(await custody.seal({ ...input, workspace }), candidate);
        await assert.rejects(custody.publish({ projectId: input.projectId, candidateId: candidate.candidateId,
          targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit }), /PUBLICATION_CONTRACT_MISMATCH/u);
      }
    }
    assert.equal((await custody.readProject("rewrite")).currentCommit, binding.currentCommit);
  });

  await assertContractCase("FR-GIT-001–004/PM-134: custody fake publishes exact same-Task work, copies receipts and rejects stale fences", async () => {
    const custody = new FakeProjectGitWorkspace();
    const binding = await custody.prepareProject({ projectId: "project", repositoryId: "repo", repositoryGeneration: 1, sourceKind: "empty" });
    const work = { projectId: "project", workItemId: "task", agentId: "agent", attemptId: "attempt", fence: 1,
      git: { repositoryId: "repo", repositoryGeneration: 1, baseCommit: binding.currentCommit, operation: "work" } };
    const attempt = await custody.allocate(work);
    await custody.activateAttempt(attempt, async () => { assert.fail("no previous writer"); });
    await assert.rejects(custody.seal({ ...work, workspace: attempt.workspace }), /PROJECT_GIT_FAKE_RESULT_NOT_SCRIPTED/u);
    const scripted = { branch: "feature/café", commitSha: "b".repeat(40), changedPaths: ["result.txt"], files: { "result.txt": "result\n" } };
    custody.stageResult("attempt", scripted);
    const candidate = await custody.seal({ ...work, workspace: attempt.workspace });
    assert.equal(candidate.branch, "feature/café");
    assert.notEqual(candidate.branch, attempt.branch);
    custody.stageResult("attempt", { ...scripted, branch: "feature/renamed" });
    await assert.rejects(custody.seal({ ...work, workspace: attempt.workspace }), /CANDIDATE_BRANCH_CONFLICT/u);
    for (const branch of ["HEAD", "../invalid", "-option", "name.lock"]) {
      custody.stageResult("attempt", { ...scripted, branch });
      await assert.rejects(custody.seal({ ...work, workspace: attempt.workspace }), /ATTEMPT_BRANCH_REQUIRED/u);
    }
    custody.stageResult("attempt", scripted);
    candidate.changedPaths.push("caller mutation");
    assert.deepEqual((await custody.readCandidate("project", candidate.candidateId)).changedPaths, ["result.txt"]);
    await assert.rejects(custody.readCandidateChanges("project", candidate.candidateId), /FAKE_CHANGESET_NOT_SCRIPTED/u);
    await assert.rejects(custody.readCandidateDiff("project", candidate.candidateId), /FAKE_DIFF_NOT_SCRIPTED/u);
    const changes = { filesChanged: 1, additions: 1, deletions: 0, binaryFiles: 0,
      files: [{ path: "result.txt", status: "added", additions: 1, deletions: 0, binary: false }] };
    custody.stageCandidateChanges(candidate.candidateId, changes);
    custody.stageCandidateDiff(candidate.candidateId, "+result\n");
    custody.stageCandidateDiff(candidate.candidateId, "+file-only\n", "result.txt");
    changes.files[0].additions = 999;
    const observedChanges = await custody.readCandidateChanges("project", candidate.candidateId);
    assert.equal(observedChanges.files[0].additions, 1);
    observedChanges.files[0].additions = 888;
    assert.equal((await custody.readCandidateChanges("project", candidate.candidateId)).files[0].additions, 1);
    assert.equal((await custody.readCandidateDiff("project", candidate.candidateId)).patch, "+result\n");
    assert.equal((await custody.readCandidateDiff("project", candidate.candidateId, "result.txt")).patch, "+file-only\n");
    await assert.rejects(custody.readCandidateChanges("foreign", candidate.candidateId), /CANDIDATE_MISSING/u);
    custody.failNext("readCandidateDiff", "PROJECT_GIT_DIFF_LIMIT");
    await assert.rejects(custody.readCandidateDiff("project", candidate.candidateId), /DIFF_LIMIT/u);
    await assert.rejects(custody.seal({ ...work, fence: 2, workspace: attempt.workspace }), /PROJECT_GIT_ATTEMPT_FENCE_MISMATCH/u);
    const publish = { projectId: "project", candidateId: candidate.candidateId, targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit };
    await assert.rejects(custody.publish(publish), /PROJECT_GIT_PUBLICATION_CONTRACT_MISMATCH/u);
    const integration = { ...work, workItemId: "integration", attemptId: "integration", git: { ...work.git,
      targetRef: binding.integrationRef, expectedTargetCommit: binding.currentCommit,
      sourceCandidates: [{ candidateId: candidate.candidateId, commitSha: candidate.commitSha }] } };
    const integrate = await custody.allocate(integration);
    custody.stageResult("integration", { commitSha: "c".repeat(40), changedPaths: ["result.txt"], files: { "result.txt": "result\n" } });
    await assert.rejects(custody.seal({ ...integration, workspace: integrate.workspace }), /PROJECT_GIT_SOURCE_NOT_INTEGRATED/u);
    custody.stageResult("integration", { commitSha: "c".repeat(40), changedPaths: ["result.txt"], files: { "result.txt": "result\n" }, mergedCandidateIds: [candidate.candidateId] });
    const integrated = await custody.seal({ ...integration, workspace: integrate.workspace });
    assert.equal((await custody.publish({ ...publish, candidateId: integrated.candidateId })).status, "applied");
    assert.equal((await custody.publish({ ...publish, candidateId: integrated.candidateId })).status, "alreadyApplied");
    assert.equal(Buffer.from(await custody.readFile("project", integrated.commitSha, "result.txt")).toString(), "result\n");
    assert.equal((await custody.readTree("project")).entries[0].path, "result.txt");
    assert.equal((await custody.readTree("project", binding.initialCommit)).commitSha, binding.initialCommit);
    custody.stageUpstream("project", { status: "connected", refs: [{ sourceRef: "refs/heads/main", commitSha: "d".repeat(40) }] });
    custody.stageRevisionFiles("project", "d".repeat(40), { "source.txt": "source\n" });
    const receipt = await custody.refreshUpstream({ projectId: "project", receiptId: "source:1", sourceRef: "refs/heads/main", expectedSourceCommit: "d".repeat(40), sourceVersion: 1 });
    await assert.rejects(custody.readFile("project", receipt.commitSha, "source.txt"), /REVISION_UNAVAILABLE/u);
    const proof = { receiptId: receipt.receiptId, commitSha: receipt.commitSha };
    assert.equal(Buffer.from(await custody.readFile("project", receipt.commitSha, "source.txt", proof)).toString(), "source\n");
    await assert.rejects(custody.readFile("project", candidate.commitSha, "source.txt", proof), /REVISION_UNAVAILABLE/u);
    await assert.rejects(custody.readTree("project", receipt.commitSha, undefined, { ...proof, receiptId: "missing" }), /REVISION_UNAVAILABLE/u);
    custody.failNext("readProject", "PROJECT_GIT_UNAVAILABLE");
    await assert.rejects(custody.readProject("project"), /PROJECT_GIT_UNAVAILABLE/u);
    assert.equal((await custody.readProject("project")).currentCommit, integrated.commitSha);
  });
  await assertContractCase("ADR-234: consultation read fake isolates bindings and records revocation", () => {
    const bridge = new FakeProjectReadContextBridge();
    const binding = { projectId: "project:1", agentId: "reader:1" };
    const first = bridge.provision(binding);
    binding.projectId = "changed";
    assert.equal(bridge.observations[0].binding.projectId, "project:1");
    assert.notEqual(bridge.provision(binding).subjectId, first.subjectId);
    bridge.revoke(first.subjectId);
    assert.deepEqual(bridge.observations.at(-1), { operation: "revoke", subjectId: first.subjectId });
  });
  await assertContractCase("ADR-151: Manager context fake records isolated provisioning and exact turn lifecycle", async () => {
    const bridge = new FakeManagerContextBridge();
    const binding = { projectId: "project:1", projectRevision: 1, agentId: "lead:1" };
    const session = bridge.provision(binding);
    binding.agentId = "changed";
    assert.equal(bridge.observations[0].binding.agentId, "lead:1");
    const turn = { attemptId: "turn:1", sourceMessageId: "message:1", contextReceiptId: "receipt:1" };
    await bridge.activate(session.subjectId, turn);
    turn.contextReceiptId = "changed";
    assert.equal(bridge.observations[1].turn.contextReceiptId, "receipt:1");
    bridge.deactivate(session.subjectId, "turn:1");
    bridge.revoke(session.subjectId);
    assert.deepEqual(bridge.observations.map(({ operation }) => operation), ["provision", "activate", "deactivate", "revoke"]);
  });

  await assertContractCase("coding-agent task-context fake snapshots its requests", async () => {
    const taskContexts = new FakeCodingAgentTaskContexts({
      objective: "Objective",
      requirements: [],
      acceptanceCriteria: [],
      decisionsAndSources: [],
    });
    const context = { workItemId: "work-item-1" };
    assert.equal((await taskContexts.resolve(context)).objective, "Objective");
    context.workItemId = "mutated";
    assert.equal(taskContexts.requests[0].workItemId, "work-item-1");
  });
}
