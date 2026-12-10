/** Task-scoped Git upstream authority contracts over mutable bridge, Task and project fixtures. */

import assert from "node:assert/strict";
import { createTaskGitUpstreamAuthority } from "../../../dist/application/task-git-upstream-authority.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Build one live Lead-authored Task grant and dependencies whose authority can be revoked between checks. */
function fixture() {
  const command = { repositoryId: "repository:project", repositoryGeneration: 1, sourceRef: "refs/heads/main",
    expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:one" };
  const executionContract = { action: "work", artifactPolicy: "evidenceOnly", gitUpstreamRefresh: command };
  const packet = { agentId: "integrator", attemptId: "attempt:one", executorId: "executor:one",
    task: { workItemId: "task:one", assignmentGeneration: 3, executionContractAuthor: "projectManager", executionContract,
      scope: { tenantId: "tenant", projectId: "project" } } };
  const state = { active: true, live: true, task: { id: "task:one", tenantId: "tenant", projectId: "project", kind: "implementation",
    parentId: "feature:one", lifecycle: "IN_PROGRESS", assignmentGeneration: 3, version: 8, classification: ["internal"],
    assignments: [{ active: true, owner: { kind: "agent", id: "integrator", agentAttemptId: "attempt:one", executorId: "executor:one" } }],
    executionContract: structuredClone(executionContract) },
    project: { tenantId: "tenant", registryId: "registry", registryVersion: 5, projectRevision: 2 } };
  const dependencies = {
    bridge: { /** Return a detached execution packet and a live-session fence. */
    captureExecutionSession() { return { packet: structuredClone(packet), /** Reject the captured session after fixture revocation. */
    assertCurrent() { if (!state.live) throw new Error("revoked"); } }; } },
    tasks: { /** Return current Task state unless the fixture marks its packet stale. */
    async validate() { state.onTask?.(); if (state.stale) throw new Error("stale packet"); return structuredClone(state.task); } },

    /** Return current project registry state after any case mutation. */
    async project() { state.onProject?.(); return structuredClone(state.project); },
    isProjectActive: (_projectId, revision) => state.active && revision === state.project?.projectRevision,
  };
  return {
    command,
    packet,
    state,
    /** Resolve upstream refresh authority for the fixture attempt subject. */
    get: () => createTaskGitUpstreamAuthority("agent-attempt:attempt:one", dependencies),
    dependencies,
  };
}

/** Verify exact grant admission, refreshed preconditions and revocation across Task and project changes. */
export async function verifyContract() {
  await assertContractCase("FR-GIT-001/PM-125/ADR-166: only an exact live Lead-authored local work Task can delegate source capture", async () => {
    const f = fixture();
    const authority = await f.get();
    assert.equal(authority.actorId, "integrator"); assert.equal(authority.agentAttemptId, "attempt:one");
    assert.deepEqual(authority.taskFence.command, f.command);
    assert.deepEqual(authority.taskFence.preconditions(), [
      { aggregateType: "workItem", aggregateId: "task:one", expectedVersion: 8 },
      { aggregateType: "project_registry", aggregateId: "registry", expectedVersion: 5 },
    ]);
    f.state.task.version++; f.state.project.registryVersion++;
    await authority.validate();
    assert.deepEqual(authority.taskFence.preconditions().map(({ expectedVersion }) => expectedVersion), [9, 6]);
    const copy = authority.taskFence.preconditions(); copy[0].expectedVersion = 100;
    assert.equal(authority.taskFence.preconditions()[0].expectedVersion, 9);
    assert.equal(await createTaskGitUpstreamAuthority("manager-context:one", f.dependencies), undefined);
    for (const mutate of [
      (value) => { value.packet.task.executionContractAuthor = "consultant"; },
      (value) => { delete value.packet.task.executionContract.gitUpstreamRefresh; },
    ]) { const denied = fixture(); mutate(denied); assert.equal(await denied.get(), undefined); }
    // ADR-267: a flat Task (no parent) holds the same grant.
    const flat = fixture(); delete flat.state.task.parentId;
    await (await flat.get()).validate();
  });

  await assertContractCase("FR-GIT-001/PM-125/126: Task refresh rejects changed scope, assignment, exact grant and project activation", async () => {
    const cases = [
      (f) => { f.packet.task.executionContract.action = "verifyPreview"; },
      (f) => { f.packet.task.executionContract.remoteExecution = {}; },
      (f) => { f.packet.task.executionContract.git = { repositoryId: "other", repositoryGeneration: 1 }; },
      (f) => { f.packet.task.executionContract.gitUpstreamRefresh.extra = "not allowed"; },
      (f) => { f.state.task.id = "other"; }, (f) => { f.state.task.projectId = "other"; },
      (f) => { f.state.task.tenantId = "other"; }, (f) => { f.state.task.kind = "feature"; },
      (f) => { f.state.task.kind = "epic"; }, (f) => { f.state.task.lifecycle = "DONE"; },
      (f) => { f.state.task.assignmentGeneration++; }, (f) => { f.state.task.assignments[0].owner.id = "other"; },
      (f) => { f.state.task.assignments[0].owner.agentAttemptId = "other"; },
      (f) => { f.state.task.assignments[0].owner.executorId = "other"; },
      (f) => { f.state.task.executionContract.remoteExecution = {}; },
      (f) => { f.state.task.executionContract.git = { repositoryId: "other", repositoryGeneration: 1 }; },
      (f) => { f.state.task.executionContract.gitUpstreamRefresh.refreshKey = "different"; },
      (f) => { f.state.task.executionContract.gitUpstreamRefresh.expectedSourceVersion++; },
      (f) => { f.state.task.executionContract.gitUpstreamRefresh.sourceRef = "refs/heads/other"; },
      (f) => { f.state.project = undefined; }, (f) => { f.state.project.tenantId = "other"; },
      (f) => { f.state.active = false; }, (f) => { f.state.live = false; }, (f) => { f.state.stale = true; },
      (f) => { f.state.onTask = () => { f.state.live = false; }; },
      (f) => { f.state.onProject = () => { f.state.live = false; }; },
    ];
    for (const mutate of cases) {
      const f = fixture(); mutate(f);
      await assert.rejects(f.get(), { message: "PROJECT_GIT_UPSTREAM_TASK_AUTHORITY_CHANGED", statusCode: 409 });
    }
    for (const mutate of [(f) => { f.state.live = false; }, (f) => { f.state.active = false; }, (f) => { f.state.project.projectRevision++; }]) {
      const f = fixture(); const authority = await f.get(); mutate(f);
      assert.throws(authority.taskFence.assertCurrent, /TASK_AUTHORITY_CHANGED/);
      await assert.rejects(authority.validate(), /TASK_AUTHORITY_CHANGED/);
    }
    const f = fixture(); const authority = await f.get(); f.state.stale = true;
    await assert.rejects(authority.validate(), /TASK_AUTHORITY_CHANGED/);
    assert.throws(authority.taskFence.preconditions, /TASK_AUTHORITY_CHANGED/, "failed validation must discard the previous checked version");
  });
}
