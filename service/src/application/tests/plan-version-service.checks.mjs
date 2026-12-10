// Verifies Plan Version proposal, immutable requirement binding, acceptance, and replay.
import assert from "node:assert/strict";
import {
  PlanVersionAuthorizationError,
  PlanVersionNotFoundError,
  PlanVersionService,
} from "../../../dist/application/index.js";
import {
  FakeEventStore,
  FakeRequirementHasher,
  FakeRequirementSetBindingStore,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run Plan Version authority and content-integrity contracts. */
export async function verifyContract() {
  const binding = {
    tenantId: "tenant-1",
    projectId: "project-1",
    requirementSetId: "requirements-1",
    requirementSetVersionId: "requirements-v1",
    requirementSetOrdinal: 1,
    requirementSetContentHash: `sha256:${"1".repeat(64)}`,
  };

  const task = {
    taskId: "task-1",
    taskKey: "TASK-1",
    taskHash: `sha256:${"2".repeat(64)}`,
    milestoneId: "milestone-1",
    featureId: "feature-1",
    kind: "implementation",
    titleRef: "title:task-1",
    descriptionRef: "description:task-1",
    requirementKeys: ["REQ-101"],
    acceptanceCriterionKeys: ["AC-101"],
  };

  const content = {
    objectiveRef: "message:user-objective",
    templateKind: "softwareDelivery",
    templateVersion: "software-delivery-v1",
    milestones: [
      {
        milestoneId: "milestone-1",
        titleRef: "title:milestone-1",
        featureIds: ["feature-1"],
      },
    ],
    features: [
      {
        featureId: "feature-1",
        milestoneId: "milestone-1",
        titleRef: "title:feature-1",
        taskIds: [task.taskId],
      },
    ],
    tasks: [task],
    assumptions: [],
    openQuestions: [],
  };

  const agentAuthority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "agent", id: "agent:project-lead" },
    correlationId: "correlation:plan-proposal",
    classification: ["internal"],
    permissions: ["planVersion:write"],
  };

  const humanAuthority = {
    ...agentAuthority,
    actor: { kind: "human", id: "user:owner" },
    correlationId: "correlation:plan-acceptance",
    permissions: ["planVersion:write", "planVersion:accept"],
  };

  /** Build the service with an optionally accepted Requirement Set binding. */
  function fixture(events = new FakeEventStore(), accepted = true) {
    const requirementSets = new FakeRequirementSetBindingStore();
    if (accepted) {
      requirementSets.accept(binding, [
        {
          taskKey: task.taskKey,
          requirementKeys: task.requirementKeys,
          acceptanceCriterionKeys: task.acceptanceCriterionKeys,
        },
      ]);
    }
    let eventId = 0;
    return {
      events,
      requirementSets,
      service: new PlanVersionService({
        events,
        clock: { now: () => "2026-07-26T16:00:00.000Z" },
        eventIds: { nextId: () => `event:plan:${eventId += 1}` },
        hasher: new FakeRequirementHasher(),
        requirementSets,
      }),
    };
  }

  /** Create the canonical first-version proposal command. */
  function proposal() {
    return {
      planId: "plan-1",
      versionId: "plan-v1",
      ordinal: 1,
      requirementSetBinding: binding,
      content,
      contextReceiptId: "receipt:project-lead-turn-1",
      policyVersion: "policy:v1",
      idempotencyKey: "plan-propose-1",
      idempotencyFingerprint: "plan-propose-1-fingerprint",
      expectedVersion: 0,
    };
  }

  await assertContractCase("FR-GIT-001/004, REQ-106: Plan aggregates validate Git Tasks without widening legacy omission", async () => {
    const git = { repositoryId: "repository:1", repositoryGeneration: 1, baseCommit: "a".repeat(40), operation: "work" };
    const context = fixture();
    const input = { ...proposal(), content: { ...content, tasks: [{ ...task, git }] } };
    const proposed = await context.service.propose(input, agentAuthority);
    assert.deepEqual(proposed.requestedState.versions[0].content.tasks[0].git, git);
    const replayed = await context.service.load("tenant-1", "plan-1");
    assert.deepEqual(replayed.versions[0].content.tasks[0].git, git);
    for (const target of ["tasks", "features"]) {
      const invalidContent = structuredClone(content);
      invalidContent[target][0].git = { ...git, branch: "manager-invented" };
      await assert.rejects(fixture().service.propose({ ...proposal(), content: invalidContent }, agentAuthority),
        /Plan task execution contract is invalid|Plan hierarchy is not closed/u);
    }
  });

  await assertContractCase("P10INTREFRESH-03/REQ-106: Plan grants remain exact, local and work-only across replay", async () => {
    const grant = { repositoryId: "repository:1", repositoryGeneration: 2, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:plan" };
    for (const target of ["tasks", "features"]) {
      const admitted = structuredClone(content);
      Object.assign(admitted[target][0], { action: "work", artifactPolicy: "evidenceOnly", gitUpstreamRefresh: grant });
      const context = fixture();
      const proposed = await context.service.propose({ ...proposal(), content: admitted }, agentAuthority);
      const record = proposed.requestedState.versions[0];
      assert.deepEqual(record.content[target][0].gitUpstreamRefresh, grant);
      assert.deepEqual((await context.service.load("tenant-1", "plan-1")).versions[0].content[target][0].gitUpstreamRefresh, grant);
      const hashes = new Set([record.contentHash]);
      for (const gitUpstreamRefresh of [{ ...grant, repositoryId: "repository:other" }, { ...grant, repositoryGeneration: 3 },
        { ...grant, sourceRef: "refs/heads/main" }, { ...grant, expectedSourceCommit: "c".repeat(40) },
        { ...grant, expectedSourceVersion: 1 }, { ...grant, refreshKey: "refresh:other" }]) {
        const changed = structuredClone(admitted); changed[target][0].gitUpstreamRefresh = gitUpstreamRefresh;
        const next = await fixture().service.propose({ ...proposal(), content: changed }, agentAuthority);
        hashes.add(next.requestedState.versions[0].contentHash);
      }
      assert.equal(hashes.size, 7, "Plan content hashes bind every grant coordinate");
      for (const invalidFields of [{ action: undefined }, { action: "verifyPreview" }, { gitUpstreamRefresh: null },
        { gitUpstreamRefresh: { ...grant, sourceRoot: "private-canary" } }, { remoteExecution: {} },
        { git: { repositoryId: "other", repositoryGeneration: 2, baseCommit: "a".repeat(40), operation: "work" } }]) {
        const invalid = structuredClone(admitted); Object.assign(invalid[target][0], invalidFields);
        await assert.rejects(fixture().service.propose({ ...proposal(), content: invalid }, agentAuthority));
      }
    }
  });

  await assertContractCase("REQ-105/106: a Lead proposes, a human accepts, and events reconstruct the Plan Version", async () => {
    const context = fixture();
    const proposed = await context.service.propose(proposal(), agentAuthority);
    assert.equal(proposed.appendStatus, "appended");
    assert.equal(proposed.requestedState.version, 1);
    assert.equal(proposed.requestedState.acceptedHead, undefined);

    const preview = await context.service.previewAcceptance(
      {
        planId: "plan-1",
        versionId: "plan-v1",
        expectedVersion: 1,
        approvalVersion: "approval:v1",
      },
      humanAuthority,
    );
    const accepted = await context.service.accept(
      {
        planId: "plan-1",
        versionId: "plan-v1",
        expectedContentHash: preview.contentHash,
        expectedActionHash: preview.actionHash,
        approvalVersion: "approval:v1",
        idempotencyKey: "plan-accept-1",
        idempotencyFingerprint: preview.actionHash,
        expectedVersion: 1,
      },
      humanAuthority,
    );
    assert.equal(accepted.appendStatus, "appended");
    assert.deepEqual(accepted.requestedState.acceptedHead, {
      versionId: "plan-v1",
      ordinal: 1,
      contentHash: preview.contentHash,
      requirementSetBinding: binding,
      actionHash: preview.actionHash,
      approvalVersion: "approval:v1",
      acceptedBy: { kind: "human", id: "user:owner" },
      acceptedAt: "2026-07-26T16:00:00.000Z",
    });

    const restarted = fixture(context.events);
    assert.deepEqual(
      await restarted.service.load("tenant-1", "plan-1"),
      accepted.requestedState,
    );
  });
  await assertContractCase("REQ-105/PM-104: Project Lead prose cannot accept a Plan Version", async () => {
    const { service } = fixture();
    await service.propose(proposal(), agentAuthority);
    await assert.rejects(
      service.previewAcceptance(
        {
          planId: "plan-1",
          versionId: "plan-v1",
          expectedVersion: 1,
          approvalVersion: "approval:v1",
        },
        agentAuthority,
      ),
      PlanVersionAuthorizationError,
    );
  });

  await assertContractCase("REQ-105/UI-106/NFR-REL-001: a captured Plan preview survives a newer revision without authorizing stale acceptance", async () => {
    const context = fixture();
    const first = await context.service.propose(proposal(), agentAuthority);
    const snapshot = structuredClone(first.requestedState);
    const input = { state: snapshot, versionId: "plan-v1", approvalVersion: "approval:v1" };
    const before = await context.service.previewAcceptance({ planId: "plan-1", versionId: "plan-v1", expectedVersion: 1,
      approvalVersion: input.approvalVersion }, humanAuthority);

    // The revision lands after the cockpit captured its state and before it builds that snapshot's review hashes.
    await context.service.propose({ ...proposal(), versionId: "plan-v2", ordinal: 2, parentVersionId: "plan-v1",
      expectedVersion: 1, idempotencyKey: "plan-propose-2", idempotencyFingerprint: "plan-propose-2-fingerprint" }, agentAuthority);
    let liveReads = 0;
    const load = context.events.loadAggregate.bind(context.events);
    context.events.loadAggregate = async request => { liveReads += 1; return load(request); };
    const preview = await context.service.previewSnapshotAcceptance(input, humanAuthority);
    assert.deepEqual(preview, before, "the preview and action hash describe the captured immutable revision");
    assert.equal(liveReads, 0, "project presentation does not reload a newer Plan into an older snapshot");
    assert.deepEqual(snapshot, first.requestedState, "previewing does not mutate the captured state");
    await assert.rejects(context.service.previewAcceptance({ planId: "plan-1", versionId: "plan-v1", expectedVersion: 1,
      approvalVersion: input.approvalVersion }, humanAuthority), /Plan Version conflict/u, "live command previews still fence current versions");
    const refused = await context.service.accept({ planId: "plan-1", versionId: "plan-v1", expectedVersion: 1,
      expectedContentHash: preview.contentHash, expectedActionHash: preview.actionHash, approvalVersion: input.approvalVersion,
      idempotencyKey: "stale-plan-accept", idempotencyFingerprint: preview.actionHash }, humanAuthority);
    assert.equal(refused.appendStatus, "versionConflict", "an old displayed review cannot accept a revised Plan");
    assert.equal((await context.service.load("tenant-1", "plan-1")).acceptedHead, undefined);

    await assert.rejects(context.service.previewSnapshotAcceptance(input, agentAuthority), PlanVersionAuthorizationError);
    for (const foreign of [{ ...humanAuthority, projectId: "project-2" }, { ...humanAuthority, tenantId: "tenant-2" }]) {
      await assert.rejects(context.service.previewSnapshotAcceptance(input, foreign), PlanVersionNotFoundError);
    }
    context.requirementSets.validatePlanBinding = async () => ({ status: "notAccepted", detail: "binding changed" });
    await assert.rejects(context.service.previewSnapshotAcceptance(input, humanAuthority), /Plan Requirement Set binding refused/u,
      "snapshot presentation retains current Requirement Set admission");
  });

  await assertContractCase("REQ-105: a proposed Plan cannot bind an unaccepted Requirement Set", async () => {
    const { service } = fixture(new FakeEventStore(), false);
    await assert.rejects(
      service.propose(proposal(), agentAuthority),
      /Plan Requirement Set binding refused/u,
    );
  });

  await assertContractCase("ADR-083/PM-125: Preview result policy is independent of its runtime input", async () => {
    const { service } = fixture();
    await assert.doesNotReject(
      service.propose({
        ...proposal(),
        content: {
          ...content,
          features: [{
            ...content.features[0],
            action: "publishPreview",
            artifactPolicy: "workspaceChanges",
          }],
          tasks: [{
            ...task,
            action: "publishPreview",
            artifactPolicy: "workspaceChanges",
            acceptanceCriteria: ["Preview is READY."],
            evidenceRequirements: ["Record the READY Preview receipt."],
            stopCondition: "Submit after Preview is READY.",
          }],
        },
        idempotencyKey: "plan-invalid-preview-policy",
        idempotencyFingerprint: "plan-invalid-preview-policy-fingerprint",
      }, agentAuthority),
    );
  });
}
