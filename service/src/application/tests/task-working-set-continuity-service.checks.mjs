// Verifies bounded working-set restoration across authority and resource changes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSelectedWorkspaceEvidence } from "../../../dist/infrastructure/runtime/workspace-snapshot-evidence.js";
import {
  TaskWorkingSetContinuityService,
} from "../../../dist/application/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run continuity restoration, invalidation, and retained-effect contracts. */
export async function verifyContract() {
  /** Produce a valid fixture SHA-256 value from one repeated character. */
  const sha = (letter) => `sha256:${letter.repeat(64)}`;

  /** Build a project- and Task-scoped resource revision reference. */
  const ref = (referenceKind, referenceId, revision) => ({
    referenceKind,
    referenceId,
    revision,
    projectId: "project-1",
    taskId: "task-1",
  });
  const workspace = ref("workspaceSnapshot", "workspace:task-1", sha("a"));
  const checkpoint = {
    schemaVersion: "orchestra.task-working-set-checkpoint.v1",
    checkpointId: "checkpoint-1",
    tenantId: "tenant-1",
    workspaceId: "workspace:project-1",
    projectId: "project-1",
    iterationId: "task-1",
    iterationVersion: 4,
    featureId: "task-1",
    featureVersion: 4,
    taskId: "task-1",
    taskVersion: 4,
    attemptId: "attempt-old",
    attemptVersion: 1,
    assignmentGeneration: 4,
    leaseId: "lease-old",
    leaseGeneration: 4,
    fence: 4,
    logicalAgentId: "agent-1",
    runtimeProfileId: "codex-cli",
    runtimeProfileVersion: "agent-bridge-v1",
    modelProfileId: "gpt-5.6-terra",
    modelProfileVersion: "agent-bridge-v1",
    contextReceiptId: "receipt-old",
    contextReceiptHash: "b".repeat(64),
    sequence: 1,
    predecessorCheckpointId: null,
    createdAtUnixMs: 1_788_300_000_000,
    retentionExpiresAtUnixMs: 1_788_300_060_000,
    classification: "internal",
    subjectRevisions: [
      ref("iteration", "task-1", "version:4"),
      ref("feature", "task-1", "version:4"),
      ref("task", "task-1", "version:4"),
      workspace,
    ],
    payload: {
      workUnits: [{
        workUnitId: "unit-1",
        workKind: "implementation",
        label: "Continue the bounded unit.",
        status: "active",
        subject: workspace,
        evidence: [],
      }],
      observations: [],
      verifications: [],
      unresolvedItems: [],
      changedResources: [],
      nextAction: "Run the remaining check.",
      stopConditionRef: "stop-condition:one",
      compactionCoverage: {
        sourceKind: "agentTaskContextReceipt",
        fromSequence: 0,
        throughSequence: 0,
        coveredSourceHash: sha("c"),
        sources: [workspace],
      },
    },
    checkpointManifestSha256: sha("d"),
    integrity: {
      method: "installationAuthenticated",
      installationId: "installation-1",
      authenticatorRef: "authenticator-1",
      proof: "proof-1",
    },
  };
  const task = {
    workItemId: "task-1",
    workItemKey: "TASK-1",
    lifecycle: "IN_PROGRESS",
    workItemVersion: 4,
    outcomeRef: "description:Continue",
    scope: {
      tenantId: "tenant-1",
      projectId: "project-1",
      journeyId: "journey-1",
      planVersionId: "plan-1",
      taskId: "task-1",
      workKind: "implementation",
    },
    requirementRefs: [],
    acceptanceCriteriaRefs: [],
    dependencyWorkItemIds: [],
    decisionAndSourceRefs: ["ADR-115"],
    expectedArtifactKinds: [],
    requiredCheckKeys: [],
    constraints: ["work-item-scope:task"],
    escalationRef: "@manager",
    projectBaseline: {
      jira: {
        truncated: false,
        items: [
          {
            id: "task-1",
            version: 4,
            level: "task",
            parentId: null,
            iterationId: null,
            hierarchyStatus: "linked",
            reconciliationRequired: false,
            checks: [],
            evidence: [],
            submissions: [],
          },
        ],
      },
    },
  };
  const assignment = {
    lineageId: "lineage-1",
    agentId: "agent-1",
    attemptId: "attempt-new",
    executorId: "executor-1",
    fence: 5,
  };

  await assertContractCase("ADR-115: restart restores bounded continuity after current authority", async () => {
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("a") }; },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.equal(result.workingSet.binding.checkpointId, "checkpoint-1");
    assert.equal(result.workingSet.binding.taskVersion, 4);
    assert.equal(result.workingSet.projection.authorityDelta.attemptChanged, true);
    assert.equal(result.workingSet.projection.authorityDelta.leaseChanged, true);
    assert.deepEqual(result.workingSet.projection.memberDeltas, []);
  });

  await assertContractCase("FR-RUNTIME-008/REQ-112: repeated capacity retains the exact checkpoint when fresh evidence adds warnings", async () => {
    const retained = structuredClone(checkpoint);
    retained.payload.workUnits[0].label = "Retained active work. ".repeat(2_000);
    retained.payload.workUnits.unshift({ ...retained.payload.workUnits[0], workUnitId: "completed-retained",
      status: "completed", label: "Already completed work." });
    retained.payload.observations.push({ observationId: "retained-observation", standing: "observation",
      summary: "Keep the observed result.", subjects: [workspace], evidence: [] });
    let snapshots = 0;
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the same retained checkpoint for both bounded restorations. */ async latest() { return structuredClone(retained); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },
      /** A cited-file observation can become unavailable between restores without changing authority. */
      async snapshot() { if (++snapshots === 2) throw new Error("observation unavailable"); return { digest: sha("a") }; },
    });
    const input = { task, assignment, workspaceRoot: "C:\\workspace", leaseId: "lease-new", maximumTokens: 8_192 };
    const first = await service.restore(input);
    assert.equal(first.status, "capacityBlocked");
    const second = await service.restore({ ...input, maximumTokens: first.requiredTokens });
    assert.equal(second.status, "capacityBlocked", "fresh evidence warnings can exceed the exact first allowance");
    assert.ok(second.requiredTokens > first.requiredTokens);
    assert.equal(snapshots, 2);
    assert.deepEqual(second.workingSet.projection.payload, retained.payload,
      "packet retrieval retains completed work, observations and safe-minimum contents");
    assert.equal(second.workingSet.binding.checkpointManifestSha256, retained.checkpointManifestSha256);
    assert.equal(second.workingSet.binding.checkpointSequence, retained.sequence);
    assert.ok(second.workingSet.projection.memberDeltas.some(({ standing }) => standing === "unavailable"));
    assert.equal(second.workingSet.projection.planningDelta.standing, "historical");
    assert.deepEqual(first.workingSet.projection.payload, retained.payload);
    assert.equal(retained.payload.workUnits[0].status, "completed", "the full packet also preserves source member order");
  });

  await assertContractCase("ADR-115: a changed workspace invalidates only dependent semantic members", async () => {
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("e") }; },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.equal(result.workingSet.projection.memberDeltas[0].standing, "stale");
    assert.deepEqual(
      result.workingSet.projection.authorityDelta.checkpointId,
      "checkpoint-1",
    );
    assert.deepEqual(
      result.workingSet.projection.memberDeltas[0].reasonRefs,
      ["canonical:resource-revision-changed"],
    );
  });

  await assertContractCase("ADR-115: one changed workspace file invalidates only members bound to that file", async () => {
    const fileA = ref("file", "src/a.ts", sha("f"));
    const fileB = ref("file", "src/b.ts", sha("b"));
    const fileCheckpoint = structuredClone(checkpoint);
    fileCheckpoint.subjectRevisions.push(fileA, fileB);
    fileCheckpoint.payload.workUnits = [{
      workUnitId: "unit-file-a",
      workKind: "implementation",
      label: "Implement file A.",
      status: "completed",
      subject: fileA,
      evidence: [],
    }, {
      workUnitId: "unit-file-b",
      workKind: "implementation",
      label: "Implement file B.",
      status: "completed",
      subject: fileB,
      evidence: [],
    }];
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() { return structuredClone(fileCheckpoint); },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot(_root, paths) {
        assert.deepEqual(paths, ["src/a.ts", "src/b.ts"], "only checkpoint-cited files are refreshed");
        return {
          digest: sha("e"),
          files: [{ relativePath: "src/a.ts", digest: sha("a") }, {
            relativePath: "src/b.ts",
            digest: sha("b"),
          }],
        };
      },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(result.workingSet.projection.memberDeltas, [{
      memberKind: "workUnit",
      memberId: "unit-file-a",
      standing: "stale",
      reasonRefs: ["canonical:resource-revision-changed"],
      affectedResources: [fileA],
    }]);
    assert.deepEqual(
      result.workingSet.binding.resourceVersions.filter(
        ({ referenceKind }) => referenceKind === "file",
      ),
      [ref("file", "src/a.ts", sha("a")), fileB],
    );
  });

  await assertContractCase("ADR-322/FR-RUNTIME-008: database growth and unavailable optional file evidence never block Task continuity", async () => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-continuity-evidence-"));
    try {
      await mkdir(join(root, "src"));
      await mkdir(join(root, ".devdb"));
      await writeFile(join(root, "src", "journal.ts"), "saved source\n");
      const databasePath = join(root, ".devdb", "data.bin");
      const database = await open(databasePath, "wx");
      try { await database.truncate(64 * 1024 * 1024 + 1); } finally { await database.close(); }
      const source = await captureSelectedWorkspaceEvidence(root, ["src/journal.ts"]);
      const file = ref("file", "src/journal.ts", source.files[0].digest);
      const saved = structuredClone(checkpoint);
      saved.subjectRevisions.push(file);
      saved.payload.workUnits = [{ workUnitId: "journal", workKind: "implementation", label: "Journal source",
        status: "completed", subject: file, evidence: [] }];
      const warnings = [];
      let failObservation = false;
      const service = new TaskWorkingSetContinuityService({
        checkpoints: { latest: async () => structuredClone(saved) },
        clock: { now: () => "2026-08-29T12:30:00.000Z" },
        snapshot: async (workspaceRoot, paths) => {
          assert.deepEqual(paths, ["src/journal.ts"]);
          if (failObservation) throw new Error("CONVERSATIONAL_WORKSPACE_EVIDENCE_BOUND_EXCEEDED");
          return captureSelectedWorkspaceEvidence(workspaceRoot, paths);
        },
        evidenceWarning: async event => { warnings.push(event); throw new Error("DIAGNOSTIC_STORE_UNAVAILABLE"); },
      });
      const input = { task, assignment, workspaceRoot: root, leaseId: "lease-new", maximumTokens: 8_192 };
      const restored = await service.restore(input);
      assert.equal(restored.status, "restored");
      assert.equal(restored.workingSet.projection.memberDeltas.some(member => member.memberId === "journal"), false,
        "unrelated database data does not invalidate cited source");
      assert.equal(warnings.length, 0);
      failObservation = true;
      const unavailable = await service.restore(input);
      assert.equal(unavailable.status, "restored", "optional observation and warning-storage failures do not gate execution");
      assert.deepEqual(warnings, [{ projectId: "project-1", taskId: "task-1", fileCount: 1 }]);
      assert.equal(unavailable.workingSet.projection.memberDeltas.find(member => member.memberId === "journal").standing, "unavailable");
      assert.equal(unavailable.workingSet.binding.resourceVersions.some(reference => reference.referenceKind === "file"), false,
        "an unavailable file is never presented as freshly verified");
      assert.equal((await stat(databasePath)).size, 64 * 1024 * 1024 + 1, "recovery preserves the local database");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  await assertContractCase("ADR-115: a revised admitted input source invalidates only source-bound work", async () => {
    const sourceV1 = ref(
      "inputAttachment",
      "attachment:dataset",
      `version:attachment-version:1:content:${sha("1")}`,
    );
    const withSource = structuredClone(checkpoint);
    withSource.subjectRevisions.push(sourceV1);
    withSource.payload.observations = [{
      observationId: "observation-dataset",
      standing: "provisionalConclusion",
      summary: "The admitted dataset supported the provisional result.",
      subjects: [sourceV1],
      evidence: [],
    }];
    const currentTask = structuredClone(task);
    currentTask.inputAttachments = [{
      attachmentId: "attachment:dataset",
      versionId: "attachment-version:2",
      safeName: "dataset.csv",
      detectedMediaType: "text/csv",
      byteLength: 256,
      contentDigest: sha("2"),
      relativePath: "inputs/dataset.csv",
    }];
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(withSource); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("a") }; },
    });
    const result = await service.restore({
      task: currentTask,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(result.workingSet.projection.memberDeltas, [{
      memberKind: "observation",
      memberId: "observation-dataset",
      standing: "stale",
      reasonRefs: ["canonical:resource-revision-changed"],
      affectedResources: [sourceV1],
    }]);
    assert.deepEqual(
      result.workingSet.binding.resourceVersions.find(
        ({ referenceKind }) => referenceKind === "inputAttachment",
      ),
      ref(
        "inputAttachment",
        "attachment:dataset",
        `version:attachment-version:2:content:${sha("2")}`,
      ),
    );
  });

  await assertContractCase("ADR-115: an unknown side effect remains unresolved and requires revalidation after drift", async () => {
    const withUnknownEffect = structuredClone(checkpoint);
    withUnknownEffect.payload.unresolvedItems = [{
      unresolvedItemId: "unknown-side-effect-1",
      kind: "unknownSideEffect",
      summary: "The remote operation has no committed outcome receipt.",
      subjects: [workspace],
      evidence: [],
    }];
    withUnknownEffect.payload.nextAction =
      "Reconcile the unknown operation before repeating it.";
    const historical = structuredClone(withUnknownEffect);
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() { return structuredClone(withUnknownEffect); },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("e") }; },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(result.workingSet.projection.payload.unresolvedItems, [{
      unresolvedItemId: "unknown-side-effect-1",
      kind: "unknownSideEffect",
      summary: "The remote operation has no committed outcome receipt.",
      subjects: [workspace],
      evidence: [],
    }]);
    assert.deepEqual(
      result.workingSet.projection.memberDeltas.find(
        ({ memberKind, memberId }) =>
          memberKind === "unresolvedItem" &&
          memberId === "unknown-side-effect-1",
      ),
      {
        memberKind: "unresolvedItem",
        memberId: "unknown-side-effect-1",
        standing: "stale",
        reasonRefs: ["canonical:resource-revision-changed"],
        affectedResources: [workspace],
      },
    );
    assert.equal(
      result.workingSet.projection.payload.nextAction,
      "Reconcile the unknown operation before repeating it.",
    );
    assert.deepEqual(withUnknownEffect, historical);
  });

  await assertContractCase("ADR-115: canonical side-effect reconciliation invalidates only the unresolved operation", async () => {
    const pendingReconciliation = ref(
      "sideEffectReconciliation",
      "task-1",
      "required:true",
    );
    const withPendingEffect = structuredClone(checkpoint);
    withPendingEffect.subjectRevisions.push(pendingReconciliation);
    withPendingEffect.payload.unresolvedItems = [{
      unresolvedItemId: "unknown-side-effect-reconciliation",
      kind: "unknownSideEffect",
      summary: "Reconcile the external operation before repeating it.",
      subjects: [pendingReconciliation],
      evidence: [],
    }];
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() { return structuredClone(withPendingEffect); },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("a") }; },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(
      result.workingSet.projection.memberDeltas,
      [{
        memberKind: "unresolvedItem",
        memberId: "unknown-side-effect-reconciliation",
        standing: "stale",
        reasonRefs: ["canonical:resource-revision-changed"],
        affectedResources: [pendingReconciliation],
      }],
    );
    assert.deepEqual(
      result.workingSet.binding.resourceVersions.find(
        ({ referenceKind }) =>
          referenceKind === "sideEffectReconciliation",
      ),
      ref("sideEffectReconciliation", "task-1", "required:false"),
    );
  });

  await assertContractCase("ADR-115: a later Task submission supersedes only members bound to the prior artifact", async () => {
    const oldSubmission = ref(
      "taskSubmission",
      "submission-1",
      "submitted-at:2026-08-29T12:00:00.000Z",
    );
    const oldArtifact = ref(
      "artifact",
      "artifact:project-output-revision:old",
      "submission:submission-1",
    );
    const withPriorOutput = structuredClone(checkpoint);
    withPriorOutput.subjectRevisions.push(oldSubmission, oldArtifact);
    withPriorOutput.payload.observations = [{
      observationId: "observation-prior-output",
      standing: "observation",
      summary: "The prior candidate output was sealed.",
      subjects: [oldArtifact],
      evidence: [],
    }];
    const currentTask = structuredClone(task);
    const currentTaskItem = currentTask.projectBaseline.jira.items.find(
      ({ id }) => id === "task-1",
    );
    currentTaskItem.submissions = [{
      id: "submission-1",
      summary: "Prior candidate",
      artifactRefs: ["artifact:project-output-revision:old"],
      checkRefs: [],
      evidenceRefs: [],
      risks: [],
      submittedAt: "2026-08-29T12:00:00.000Z",
    }, {
      id: "submission-2",
      summary: "Current candidate",
      artifactRefs: ["artifact:project-output-revision:new"],
      checkRefs: [],
      evidenceRefs: [],
      risks: [],
      submittedAt: "2026-08-29T12:15:00.000Z",
    }];
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() { return structuredClone(withPriorOutput); },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("a") }; },
    });
    const result = await service.restore({
      task: currentTask,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(
      result.workingSet.projection.memberDeltas,
      [{
        memberKind: "observation",
        memberId: "observation-prior-output",
        standing: "unavailable",
        reasonRefs: ["canonical:resource-unavailable"],
        affectedResources: [oldArtifact],
      }],
    );
    assert.deepEqual(
      result.workingSet.binding.resourceVersions.filter(
        ({ referenceKind }) =>
          referenceKind === "taskSubmission" || referenceKind === "artifact",
      ),
      [],
      "the working-set receipt must not claim a replacement artifact that the checkpoint never referenced",
    );
  });

  await assertContractCase("ADR-115: current check and evidence revisions invalidate only dependent members", async () => {
    const checkV1 = ref("check", "acceptance", "version:1");
    const evidenceV1 = ref(
      "evidence",
      "evidence-1",
      "check:acceptance:version:1",
    );
    const withOldReceipts = structuredClone(checkpoint);
    withOldReceipts.subjectRevisions.push(checkV1, evidenceV1);
    withOldReceipts.payload.observations = [{
      observationId: "observation-check-1",
      standing: "provisionalConclusion",
      summary: "The earlier acceptance evidence supported the bounded unit.",
      subjects: [workspace],
      evidence: [evidenceV1],
    }];
    withOldReceipts.payload.verifications = [{
      verificationId: "verification-check-1",
      checkKind: "acceptance",
      outcome: "passed",
      receipt: checkV1,
      limitations: [],
    }];
    const currentTask = structuredClone(task);
    const currentTaskItem = currentTask.projectBaseline.jira.items.find(
      ({ id }) => id === "task-1",
    );
    currentTaskItem.checks = [{ key: "acceptance", version: 2 }];
    currentTaskItem.evidence = [{
      id: "evidence-1",
      checkKey: "acceptance",
      checkVersion: 2,
    }];
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() { return structuredClone(withOldReceipts); },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() { return { digest: sha("a") }; },
    });
    const result = await service.restore({
      task: currentTask,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.equal(result.status, "restored");
    assert.deepEqual(
      result.workingSet.projection.memberDeltas.map(
        ({ memberKind, memberId, standing }) => ({
          memberKind,
          memberId,
          standing,
        }),
      ),
      [
        {
          memberKind: "observation",
          memberId: "observation-check-1",
          standing: "stale",
        },
        {
          memberKind: "verification",
          memberId: "verification-check-1",
          standing: "stale",
        },
      ],
    );
    assert.equal(
      result.workingSet.projection.memberDeltas.every(({ reasonRefs }) =>
        reasonRefs.includes("canonical:resource-revision-changed")
      ),
      true,
    );
    assert.deepEqual(
      result.workingSet.binding.resourceVersions.filter(
        ({ referenceKind }) =>
          referenceKind === "check" || referenceKind === "evidence",
      ),
      [
        ref("check", "acceptance", "version:2"),
        ref("evidence", "evidence-1", "check:acceptance:version:2"),
      ],
    );
  });

  await assertContractCase("ADR-115/FR-MEM-009: expired continuity is not disclosed to a fresh session", async () => {
    let snapshotCalled = false;
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-09-01T22:01:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() {
        snapshotCalled = true;
        return { digest: sha("a") };
      },
    });
    const result = await service.restore({
      task,
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.deepEqual(result, { status: "absent" });
    assert.equal(snapshotCalled, false);
  });

  await assertContractCase("ADR-207/FR-MEM-009: bounded context is refreshed internally before continuity compilation", async () => {
    let reads = 0;
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },
      projectJira: async projectId => { assert.equal(projectId, task.scope.projectId); reads++; return task.projectBaseline.jira; },
      snapshot: async () => ({ digest: sha("a") }),
    });
    for (const baseline of [undefined, task.projectBaseline, { ...task.projectBaseline, jira: { ...task.projectBaseline.jira, truncated: true } }]) {
      const result = await service.restore({ task: { ...task, projectBaseline: baseline }, assignment,
        workspaceRoot: "C:\\workspace", leaseId: "lease-new", maximumTokens: 8192 });
      assert.equal(result.status, "restored");
    }
    assert.equal(reads, 3);
    const current = structuredClone(task);
    current.workItemVersion += 1;
    current.projectBaseline.jira.items.find(({ id }) => id === task.workItemId).version += 1;
    const refreshed = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },
      projectJira: async () => current.projectBaseline.jira,
      snapshot: async () => ({ digest: sha("a") }),
    });
    const restored = await refreshed.restore({ task: { ...current, projectBaseline: task.projectBaseline }, assignment,
      workspaceRoot: "C:\\workspace", leaseId: "lease-new", maximumTokens: 8192 });
    assert.equal(restored.workingSet.binding.taskVersion, current.workItemVersion);
    assert.equal(restored.workingSet.projection.authorityDelta.taskVersionChanged, true);
    assert.deepEqual(restored.workingSet.projection.memberDeltas, [], "unchanged work survives bookkeeping changes");
    assert.equal(restored.workingSet.projection.planningDelta.standing, "historical");
    assert.equal(restored.workingSet.projection.payload.nextAction, checkpoint.payload.nextAction,
      "preserve the authored note while explicitly labeling it historical");
  });

  await assertContractCase("ADR-115: an existing checkpoint blocks when current authority cannot compile", async () => {
    let snapshotCalled = false;
    const service = new TaskWorkingSetContinuityService({
      checkpoints: { /** Return the checkpoint configured for this restoration case. */
      async latest() { return structuredClone(checkpoint); } },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() {
        snapshotCalled = true;
        return { digest: sha("a") };
      },
    });
    for (const blockedTask of [
      { ...task, workItemVersion: task.workItemVersion + 1 },
      { ...task, projectBaseline: undefined },
      {
        ...task,
        projectBaseline: {
          ...task.projectBaseline,
          jira: { ...task.projectBaseline.jira, truncated: true },
        },
      },
      {
        ...task,
        projectBaseline: {
          ...task.projectBaseline,
          jira: {
            ...task.projectBaseline.jira,
            items: task.projectBaseline.jira.items.filter(
              ({ id }) => id !== "task-1",
            ),
          },
        },
      },
    ]) {
      const result = await service.restore({
        task: blockedTask,
        assignment,
        workspaceRoot: "C:\\workspace",
        leaseId: "lease-new",
        maximumTokens: 8_192,
      });
      assert.deepEqual(result, {
        status: "continuityBlocked",
        reason: "CURRENT_AUTHORITY_UNAVAILABLE",
      });
    }
    assert.equal(snapshotCalled, false);
  });

  await assertContractCase("ADR-115/FR-MEM-009: terminated Task continuity is not read or disclosed", async () => {
    let latestCalled = false;
    let snapshotCalled = false;
    const service = new TaskWorkingSetContinuityService({
      checkpoints: {

        /** Return the checkpoint configured for this restoration case. */
        async latest() {
          latestCalled = true;
          return structuredClone(checkpoint);
        },
      },
      clock: { now: () => "2026-08-29T12:30:00.000Z" },

      /** Return the current workspace state configured for this restoration case. */
      async snapshot() {
        snapshotCalled = true;
        return { digest: sha("a") };
      },
    });
    const result = await service.restore({
      task: { ...task, lifecycle: "RESOLVED" },
      assignment,
      workspaceRoot: "C:\\workspace",
      leaseId: "lease-new",
      maximumTokens: 8_192,
    });
    assert.deepEqual(result, { status: "absent" });
    assert.equal(latestCalled, false);
    assert.equal(snapshotCalled, false);
  });
}
