/** Checks Task working-set integrity, scoped rehydration, and compaction under bounded context capacity. */

import assert from "node:assert/strict";
import {
  TASK_WORKING_SET_SCHEMA_VERSION,
  classifyTaskWorkingSetForRehydration,
  compactTaskWorkingSetForRehydration,
  createTaskWorkingSetCheckpoint,
  decideTaskWorkingSetCheckpointRequest,
  validateTaskWorkingSetCheckpoint,
  bindTaskWorkReport,
  browserCheckScreenshots,
  parseTaskWorkReport,
  parseTaskWorkReportInput,
} from "../../../dist/domain/index.js";
import {
  FakeTaskWorkingSetContentInspector,
  FakeTaskWorkingSetIntegrityProvider,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies work reports, content inspection, dependent invalidation, unknown-effect retention, and checkpoint requests at safe boundaries. */
export async function verifyContract() {
  const BASE = 1_788_300_000_000;

  /** Creates a valid digest marker for fixture bindings and compaction coverage. */
  const sha256 = (letter) => `sha256:${letter.repeat(64)}`;
  const integrityProvider = new FakeTaskWorkingSetIntegrityProvider();

  const policy = {
    policyVersion: "task-working-set-policy-v1",
    allowedClassifications: ["project"],
    maxWorkUnits: 10,
    maxObservations: 10,
    maxVerifications: 10,
    maxUnresolvedItems: 10,
    maxChangedResources: 10,
    maxReferencesPerItem: 10,
    maxSubjectRevisions: 10,
    maxFieldCharacters: 500,
    maxCheckpointBytes: 100_000,
    maxRetentionMs: 86_400_000,
  };

  /** Builds a revision-pinned resource reference in the fixture Task and project. */
  const reference = (referenceKind = "file", referenceId = "service/domain.ts") => ({
    referenceKind,
    referenceId,
    revision: "revision-1",
    projectId: "project-1",
    taskId: "TASK-1",
  });

  /** Builds a checkpoint with active work, provisional evidence, and an unresolved external effect that must survive recovery. */
  function draft({ referenceKind = "file", workKind = "implementation", overrides = {} } = {}) {
    const subject = reference(referenceKind, `${referenceKind}-subject`);
    return {
      checkpointId: "checkpoint-1",
      tenantId: "tenant-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      iterationId: "ITERATION-1",
      iterationVersion: 2,
      featureId: "FEATURE-1",
      featureVersion: 3,
      taskId: "TASK-1",
      taskVersion: 4,
      attemptId: "attempt-1",
      attemptVersion: 1,
      assignmentGeneration: 2,
      leaseId: "lease-1",
      leaseGeneration: 3,
      fence: 5,
      logicalAgentId: "agent-1",
      runtimeProfileId: "runtime-1",
      runtimeProfileVersion: "runtime-v1",
      modelProfileId: "model-1",
      modelProfileVersion: "model-v1",
      contextReceiptId: "receipt-1",
      // ADR-043 v1 receipts use the pre-prefix hex representation.
      contextReceiptHash: "a".repeat(64),
      sequence: 1,
      predecessorCheckpointId: null,
      createdAtUnixMs: BASE,
      retentionExpiresAtUnixMs: BASE + 60_000,
      classification: "project",
      subjectRevisions: [subject],
      payload: {
        workUnits: [{
          workUnitId: "unit-1",
          workKind,
          label: `Continue ${workKind}`,
          status: "active",
          subject,
          evidence: [],
        }],
        observations: [{
          observationId: "observation-1",
          standing: "provisionalConclusion",
          summary: "The current evidence supports continuing this bounded unit.",
          subjects: [subject],
          evidence: [],
        }],
        verifications: [{
          verificationId: "verification-1",
          checkKind: "boundedSelfCheck",
          outcome: "inconclusive",
          receipt: null,
          limitations: ["The active unit is not complete."],
        }],
        unresolvedItems: [{
          unresolvedItemId: "unresolved-1",
          kind: "unknownSideEffect",
          summary: "The last external operation has no committed outcome receipt.",
          subjects: [subject],
          evidence: [],
        }],
        changedResources: [],
        nextAction: "Reconcile the unknown operation before repeating it.",
        stopConditionRef: "task-packet-1#stop-condition",
        compactionCoverage: {
          sourceKind: "agentEventRange",
          fromSequence: 1,
          throughSequence: 12,
          coveredSourceHash: sha256("b"),
          sources: [reference("agentEventStream", "attempt-1-events")],
        },
      },
      ...overrides,
    };
  }

  /** Admits the draft through the real domain checks using fake content inspection and integrity ports. */
  const create = (checkpointDraft, inspector = new FakeTaskWorkingSetContentInspector()) =>
    createTaskWorkingSetCheckpoint({
      checkpoint: checkpointDraft,
      policy,
      inspector,
      integrityProvider,
    });

  /** Builds successor-attempt authority while preserving the checkpoint Task scope unless a case overrides it. */
  function authority(checkpoint, overrides = {}) {
    return {
      tenantId: checkpoint.tenantId,
      workspaceId: checkpoint.workspaceId,
      projectId: checkpoint.projectId,
      iterationId: checkpoint.iterationId,
      iterationVersion: checkpoint.iterationVersion,
      featureId: checkpoint.featureId,
      featureVersion: checkpoint.featureVersion,
      taskId: checkpoint.taskId,
      taskVersion: checkpoint.taskVersion,
      attemptId: "attempt-2",
      attemptVersion: 2,
      assignmentGeneration: checkpoint.assignmentGeneration + 1,
      leaseId: "lease-2",
      leaseGeneration: checkpoint.leaseGeneration + 1,
      fence: checkpoint.fence + 1,
      contextReceiptId: "receipt-2",
      ...overrides,
    };
  }

  /** Reports a referenced resource as available at its recorded revision, with optional drift or availability changes. */
  const observe = (item, overrides = {}) => ({
    referenceKind: item.referenceKind,
    referenceId: item.referenceId,
    projectId: item.projectId,
    taskId: item.taskId,
    availability: "available",
    currentRevision: item.revision,
    ...overrides,
  });

  await assertContractCase("ADR-203/FR-MEM-006: report data shares checkpoint scope, integrity and content inspection", () => {
    const input = draft();
    assert.throws(() => parseTaskWorkReportInput({ reportOnly: "yes" }), /TASK_WORK_REPORT_INVALID/u);
    for (const repositoryChanges of [{ mode: "merge", paths: ["src/file.ts"] }, { mode: "commit", paths: [] },
      { mode: "commit" }, { mode: "commit", commitSha: "main" }, { mode: "commit", commitSha: "a".repeat(39) },
      { mode: "keepUncommitted", commitSha: "a".repeat(40), paths: ["file.ts"] },
      { mode: "commit", paths: ["../other"] }, { mode: "commit", paths: ["C:/other"] }]) {
      assert.throws(() => parseTaskWorkReportInput({ repositoryChanges }));
    }
    for (const commitSha of ["a".repeat(40), "b".repeat(64)]) {
      const report = parseTaskWorkReportInput({ repositoryChanges: { mode: "commit", commitSha } });
      assert.deepEqual(report, { repositoryChanges: { mode: "commit", commitSha }, files: [], checks: [] },
        "FR-GIT-004: exact committed source needs no source file inventory or fabricated evidence");
      const bound = bindTaskWorkReport(report, {
        taskId: input.taskId, attemptId: input.attemptId, workspaceDigest: sha256("c"), files: [], digest: () => "d".repeat(64),
      });
      assert.deepEqual(bound.repositoryChanges, report.repositoryChanges);
    }
    input.payload.workReport = bindTaskWorkReport(parseTaskWorkReportInput({ reportOnly: true,
      repositoryChanges: { mode: "keepUncommitted", paths: ["docs/guide.md", "deleted.md"] }, checks: [{
      name: "browser interactions", outcome: "passed", details: "Counter controls passed." }] }), {
      taskId: input.taskId, attemptId: input.attemptId, workspaceDigest: sha256("c"), files: [], digest: () => "d".repeat(64),
    });
    input.payload.inputDigest = sha256("e");
    const saved = create(input);
    assert.deepEqual(saved.payload.workReport, input.payload.workReport);
    for (const field of ["taskId", "attemptId"]) {
      const other = structuredClone(input);
      other.payload.workReport[field] = "other";
      assert.throws(() => create(other), /Owner report scope/u);
    }
    const inspector = new FakeTaskWorkingSetContentInspector();
    inspector.reject("Counter controls", "secret");
    assert.throws(() => create(input, inspector));
    assert.ok(inspector.calls.some(call => call.fieldPath === "workReport.checks[0].details"));
  });

  await assertContractCase("MEM-101: an explicit file-only check needs a nonempty, fully bound set of inputs", () => {
    const check = { name: "Rules", outcome: "passed", details: "Matches", kind: "fileInputs" };
    assert.throws(() => parseTaskWorkReportInput({ checks: [check] }), /TASK_WORK_REPORT_INVALID/u);
    const reported = parseTaskWorkReportInput({ checks: [{ ...check, files: ["item.txt", "rules.txt"] }] });
    const input = draft();
    const scope = { taskId: input.taskId, attemptId: input.attemptId, workspaceDigest: sha256("c"),
      files: [{ relativePath: "item.txt", digest: sha256("1") }], digest: () => "d".repeat(64) };
    assert.throws(() => bindTaskWorkReport(reported, scope), /TASK_REPORT_FILE_1_NOT_FOUND/u);
    scope.files.push({ relativePath: "rules.txt", digest: sha256("2") });
    input.payload.workReport = bindTaskWorkReport(reported, scope);
    input.payload.inputDigest = sha256("e");
    assert.deepEqual(parseTaskWorkReport(input.payload.workReport), input.payload.workReport);
    assert.equal(create(input).payload.workReport.checks[0].kind, "fileInputs");
  });

  await assertContractCase("ADR-350: a browser check keeps its kind through binding, stored reports and checkpoints", () => {
    assert.throws(() => parseTaskWorkReportInput({ checks: [{ name: "Sign up", outcome: "passed", details: "Saw the dashboard.", kind: "unit" }] }),
      /TASK_WORK_REPORT_INVALID/u);
    const shots = [".playwright-mcp/form.png", ".playwright-mcp/trace.zip", ".playwright-mcp/sent.JPEG", ".playwright-mcp/a.webp",
      ".playwright-mcp/b.gif", ".playwright-mcp/c.png"];
    const reported = parseTaskWorkReportInput({ checks: [
      { name: "Sign up", outcome: "failed", details: "The dashboard never loaded.", files: shots, kind: "browser" },
      { name: "unit tests", outcome: "passed", details: "All pass.", files: ["src/app.test.ts"] },
    ] });
    assert.equal(reported.checks[0].kind, "browser");
    assert.equal("kind" in reported.checks[1], false, "a check without a kind keeps its earlier shape and digest");
    const input = draft();
    const files = [...shots, "src/app.test.ts"].map((relativePath, index) => ({ relativePath, digest: sha256(String(index + 1)) }));
    const report = bindTaskWorkReport(reported, { taskId: input.taskId, attemptId: input.attemptId, workspaceDigest: sha256("c"), files,
      digest: () => "d".repeat(64) });
    assert.deepEqual(parseTaskWorkReport(JSON.parse(JSON.stringify(report))), report);
    assert.deepEqual(browserCheckScreenshots(report, report.checks[0]), [
      { path: ".playwright-mcp/form.png", sha256: "1".repeat(64) },
      { path: ".playwright-mcp/sent.JPEG", sha256: "3".repeat(64) },
      { path: ".playwright-mcp/a.webp", sha256: "4".repeat(64) },
      { path: ".playwright-mcp/b.gif", sha256: "5".repeat(64) },
    ], "images only, in citation order, at most four");
    assert.deepEqual(browserCheckScreenshots(report, report.checks[1]), [], "an ordinary check has no screenshots");
    input.payload.workReport = report;
    input.payload.inputDigest = sha256("e");
    assert.deepEqual(create(input).payload.workReport.checks[0].kind, "browser");
  });

  await assertContractCase("ADR-115/FR-MEM-006: one signed base contract admits unlike Task work kinds", () => {
    const cases = [
      ["file", "implementation"],
      ["module", "codeReview"],
      ["researchSource", "research"],
      ["browserFlow", "operations"],
    ];
    for (const [referenceKind, workKind] of cases) {
      const inspector = new FakeTaskWorkingSetContentInspector();
      const checkpoint = create(draft({ referenceKind, workKind }), inspector);
      assert.equal(checkpoint.schemaVersion, TASK_WORKING_SET_SCHEMA_VERSION);
      assert.equal(checkpoint.payload.workUnits[0].workKind, workKind);
      assert.equal(checkpoint.payload.workUnits[0].subject.referenceKind, referenceKind);
      assert.equal("filesReviewed" in checkpoint.payload, false);
      assert.equal("pullRequest" in checkpoint.payload, false);
      validateTaskWorkingSetCheckpoint({
        checkpoint,
        policy,
        inspector,
        integrityProvider,
      });
    }
  });

  await assertContractCase("ADR-115/PM-121: the manifest binds exact Task, attempt, fence, receipt, and semantic payload", () => {
    const checkpoint = create(draft());
    for (const tampered of [
      { ...checkpoint, taskVersion: checkpoint.taskVersion + 1 },
      { ...checkpoint, fence: checkpoint.fence + 1 },
      { ...checkpoint, contextReceiptId: "receipt-2" },
      {
        ...checkpoint,
        payload: { ...checkpoint.payload, nextAction: "Repeat the external operation." },
      },
    ]) {
      assert.throws(
        () => validateTaskWorkingSetCheckpoint({
          checkpoint: tampered,
          policy,
          inspector: new FakeTaskWorkingSetContentInspector(),
          integrityProvider,
        }),
        /integrity is invalid/u,
      );
    }
  });

  await assertContractCase("ADR-115: creation clones admitted input instead of retaining mutable agent data", () => {
    const input = draft();
    const checkpoint = create(input);
    input.payload.workUnits[0].label = "mutated after admission";
    input.subjectRevisions[0].revision = "mutated-revision";
    assert.equal(checkpoint.payload.workUnits[0].label, "Continue implementation");
    assert.equal(checkpoint.subjectRevisions[0].revision, "revision-1");
  });

  await assertContractCase("ADR-115/NFR-SEC-001: cross-Task references and classified content fail closed", () => {
    const crossTask = draft();
    crossTask.payload.workUnits[0].subject.taskId = "TASK-2";
    assert.throws(() => create(crossTask), /crosses the Task working-set scope/u);

    const inspector = new FakeTaskWorkingSetContentInspector();
    inspector.reject("secret-token", "credential-like content");
    const unsafe = draft();
    unsafe.payload.observations[0].summary = "Raw terminal output contains secret-token.";
    assert.throws(
      () => create(unsafe, inspector),
      /credential-like content/u,
    );

    const identifierInspector = new FakeTaskWorkingSetContentInspector();
    identifierInspector.reject("secret-token", "credential-like content");
    const unsafeIdentifier = draft();
    unsafeIdentifier.payload.workUnits[0].workUnitId =
      "unit-secret-token";
    assert.throws(
      () => create(unsafeIdentifier, identifierInspector),
      /credential-like content/u,
    );

    const referenceInspector = new FakeTaskWorkingSetContentInspector();
    referenceInspector.reject("secret-token", "credential-like content");
    const unsafeReference = draft();
    unsafeReference.payload.workUnits[0].subject.referenceId =
      "file-secret-token";
    assert.throws(
      () => create(unsafeReference, referenceInspector),
      /credential-like content/u,
    );
  });

  await assertContractCase("ADR-115: undeclared lifecycle and work-kind authority cannot enter a checkpoint", () => {
    const lifecycle = {
      ...draft(),
      taskNotification: { kind: "completion" },
    };
    assert.throws(() => create(lifecycle), /unknown or missing fields/u);

    const workKindAuthority = draft();
    workKindAuthority.payload.observations[0].findingDisposition = "accepted";
    assert.throws(() => create(workKindAuthority), /unknown or missing fields/u);

    const recovery = draft();
    recovery.payload.recoveryAction = "retry";
    assert.throws(() => create(recovery), /unknown or missing fields/u);
  });

  await assertContractCase("ADR-115/FR-RUNTIME-009: sequence, predecessor, bounds, and canonical order are enforced", () => {
    assert.throws(
      () => create(draft({ overrides: { sequence: 2 } })),
      /must name its predecessor/u,
    );
    const first = reference("file", "z-file");
    const second = reference("file", "a-file");
    const unordered = draft({
      overrides: {
        subjectRevisions: [first, second],
      },
    });
    unordered.payload.workUnits = [
      { ...unordered.payload.workUnits[0], workUnitId: "unit-z", subject: first },
      { ...unordered.payload.workUnits[0], workUnitId: "unit-a", subject: second },
    ];
    const checkpoint = create(unordered);
    assert.deepEqual(
      checkpoint.payload.workUnits.map((unit) => unit.workUnitId),
      ["unit-a", "unit-z"],
    );
    assert.deepEqual(
      checkpoint.subjectRevisions.map((item) => item.referenceId),
      ["a-file", "z-file"],
    );
    assert.throws(
      () => createTaskWorkingSetCheckpoint({
        checkpoint: draft(),
        policy: { ...policy, maxCheckpointBytes: 100 },
        inspector: new FakeTaskWorkingSetContentInspector(),
        integrityProvider,
      }),
      /byte ceiling/u,
    );
  });

  await assertContractCase("ADR-115: rehydration invalidates only dependent members and exposes authority drift", () => {
    const input = draft();
    const file = input.subjectRevisions[0];
    const research = reference("researchSource", "source-2");
    const coverage = input.payload.compactionCoverage.sources[0];
    input.subjectRevisions.push(research);
    input.payload.workUnits.push({
      workUnitId: "unit-research",
      workKind: "research",
      label: "Check an independent source",
      status: "pending",
      subject: research,
      evidence: [],
    });
    const checkpoint = create(input);
    const delta = classifyTaskWorkingSetForRehydration({
      checkpoint,
      currentAuthority: authority(checkpoint),
      resourceObservations: [
        observe(file, { currentRevision: "revision-2" }),
        observe(research),
        observe(coverage),
      ],
      canonicalOverrides: [{
        memberKind: "observation",
        memberId: "observation-1",
        standing: "contradicted",
        reasonRef: "canonical:evidence-contradicts-observation-1",
      }],
    });
    const standing = Object.fromEntries(delta.members.map((member) => [
      `${member.memberKind}:${member.memberId}`,
      member.standing,
    ]));
    assert.equal(standing["workUnit:unit-1"], "stale");
    assert.equal(standing["workUnit:unit-research"], "current");
    assert.equal(standing["observation:observation-1"], "contradicted");
    assert.equal(standing["unresolvedItem:unresolved-1"], "stale");
    assert.equal(standing["verification:verification-1"], "current");
    assert.deepEqual(
      delta.changedResourceWarnings.map(({ reference }) => reference.referenceId),
      [file.referenceId],
    );
    assert.equal(delta.attemptChanged, true);
    assert.equal(delta.assignmentChanged, true);
    assert.equal(delta.leaseChanged, true);
    assert.equal(delta.fenceChanged, true);
    assert.equal(delta.contextReceiptChanged, true);
  });

  await assertContractCase("ADR-115/NFR-SEC-001: rehydration cannot retrieve across Task scope", () => {
    const checkpoint = create(draft());
    assert.throws(
      () => classifyTaskWorkingSetForRehydration({
        checkpoint,
        currentAuthority: authority(checkpoint, { taskId: "TASK-2" }),
        resourceObservations: [],
        canonicalOverrides: [],
      }),
      /crossed its storage scope/u,
    );
  });

  await assertContractCase("FR-MEM-009: bookkeeping changes preserve work and label old planning; changed inputs invalidate dependents", () => {
    const input = draft();
    const taskRef = { ...reference("task", input.taskId), revision: `version:${input.taskVersion}` };
    input.payload.workUnits.push({ ...input.payload.workUnits[0], workUnitId: "unit-plan", subject: taskRef });
    input.payload.workUnits[0].status = "completed";
    const checkpoint = create(input);
    const delta = classifyTaskWorkingSetForRehydration({
      checkpoint,
      currentAuthority: authority(checkpoint, {
        featureVersion: checkpoint.featureVersion + 1,
        taskVersion: checkpoint.taskVersion + 1,
      }),
      resourceObservations: [
        ...checkpoint.subjectRevisions.map((item) => observe(item)),
        ...checkpoint.payload.compactionCoverage.sources.map((item) => observe(item)),
      ],
      canonicalOverrides: [],
    });
    assert.equal(delta.hierarchyChanged, true);
    assert.equal(delta.taskVersionChanged, true);
    assert.deepEqual(delta.members.filter(({ standing }) => standing !== "current").map(({ memberId }) => memberId), ["unit-plan"]);
    const compacted = compactTaskWorkingSetForRehydration({ checkpoint, delta, maximumTokens: 100_000,
      countTokens: value => Math.ceil(value.length / 4) });
    assert.equal(compacted.projection.payload.workUnits.find(({ workUnitId }) => workUnitId === "unit-1").status, "completed");
    assert.equal(compacted.projection.planningDelta.standing, "historical");
    assert.ok(compacted.projection.planningDelta.reasonRefs.includes("canonical:task-version-changed"));
    assert.deepEqual(compacted.projection.payload.unresolvedItems, input.payload.unresolvedItems,
      "unknown effects remain visible and cannot be replayed from stale notes");
  });

  await assertContractCase("ADR-115: deterministic compaction keeps the safe minimum or blocks truthfully", () => {
    const input = draft();
    const file = input.subjectRevisions[0];
    const coverage = input.payload.compactionCoverage.sources[0];
    const completed = reference("module", "completed-module");
    const skipped = reference("operationalStep", "skipped-step");
    const pending = reference("datasetPartition", "pending-partition");
    input.subjectRevisions.push(completed, skipped, pending);
    input.payload.workUnits.push(
      {
        workUnitId: "unit-completed",
        workKind: "implementation",
        label: "Completed optional history",
        status: "completed",
        subject: completed,
        evidence: [],
      },
      {
        workUnitId: "unit-skipped",
        workKind: "operations",
        label: "Intentionally skipped optional history",
        status: "skipped",
        subject: skipped,
        evidence: [],
      },
      {
        workUnitId: "unit-pending",
        workKind: "data",
        label: "Pending required partition",
        status: "pending",
        subject: pending,
        evidence: [],
      },
    );
    input.payload.changedResources.push({ disposition: "changed", resource: file });
    const checkpoint = create(input);
    const delta = classifyTaskWorkingSetForRehydration({
      checkpoint,
      currentAuthority: authority(checkpoint, {
        attemptId: checkpoint.attemptId,
        attemptVersion: checkpoint.attemptVersion,
        assignmentGeneration: checkpoint.assignmentGeneration,
        leaseId: checkpoint.leaseId,
        leaseGeneration: checkpoint.leaseGeneration,
        fence: checkpoint.fence,
        contextReceiptId: checkpoint.contextReceiptId,
      }),
      resourceObservations: [
        observe(file, { currentRevision: "revision-2" }),
        observe(coverage),
        observe(completed),
        observe(skipped),
        observe(pending),
      ],
      canonicalOverrides: [],
    });
    const blocked = compactTaskWorkingSetForRehydration({
      checkpoint,
      delta,
      maximumTokens: 1,
      countTokens: (canonical) => canonical.length,
    });
    assert.equal(blocked.status, "capacityBlocked");
    const compacted = compactTaskWorkingSetForRehydration({
      checkpoint,
      delta,
      maximumTokens: blocked.requiredTokens,
      countTokens: (canonical) => canonical.length,
    });
    assert.equal(compacted.status, "compacted");
    assert.deepEqual(
      compacted.projection.payload.workUnits.map(({ workUnitId }) => workUnitId),
      ["unit-1", "unit-pending"],
    );
    assert.deepEqual(compacted.omittedWorkUnitIds, ["unit-completed", "unit-skipped"]);
    assert.deepEqual(compacted.omittedObservationIds, ["observation-1"]);
    assert.equal(compacted.projection.payload.unresolvedItems.length, 1);
    assert.equal(compacted.projection.payload.verifications.length, 1);
    assert.equal(compacted.projection.payload.changedResources.length, 1);
    assert.equal(compacted.projection.changedResourceWarnings.length, 1);
    assert.equal(compacted.projection.memberDeltas.length > 0, true);
    assert.equal(compacted.projection.payload.nextAction, input.payload.nextAction);
    assert.equal(compacted.projection.payload.stopConditionRef, input.payload.stopConditionRef);
  });

  await assertContractCase("ADR-115/FR-RUNTIME-008: context pressure reserves checkpoint and terminal capacity", () => {
    const qualification = {
      qualificationId: "qualification-32k-v1",
      supportsCheckpointTool: true,
      providerUsage: "reliable",
      contextWindowTokens: 32_768,
      checkpointReserveTokens: 2_048,
      terminalNotificationReserveTokens: 1_024,
      maximumActivityUnitsWithoutCheckpoint: 100,
      maximumElapsedMsWithoutCheckpoint: 60_000,
    };
    const observation = {
      safeToolBoundary: true,
      providerUsedTokens: 29_696,
      activityUnitsSinceCheckpoint: 5,
      elapsedMsSinceCheckpoint: 1_000,
      controlledShutdownPending: false,
      providerSessionReplacementPending: false,
      projectLeadHandoverAuthorized: false,
      agentRequestedCheckpoint: false,
    };
    assert.deepEqual(
      decideTaskWorkingSetCheckpointRequest({ qualification, observation }),
      {
        status: "requestCheckpoint",
        reason: "contextPressure",
        usableTokenCeiling: 29_696,
      },
    );
    assert.deepEqual(
      decideTaskWorkingSetCheckpointRequest({
        qualification,
        observation: { ...observation, safeToolBoundary: false },
      }),
      { status: "deferredUntilSafeBoundary", reason: "contextPressure" },
    );
  });

  await assertContractCase("ADR-115/FR-RUNTIME-003: usage-free runtimes use bounded activity without inventing token use", () => {
    const qualification = {
      qualificationId: "qualification-usage-free-v1",
      supportsCheckpointTool: true,
      providerUsage: "unavailable",
      contextWindowTokens: 65_536,
      checkpointReserveTokens: 2_048,
      terminalNotificationReserveTokens: 1_024,
      maximumActivityUnitsWithoutCheckpoint: 20,
      maximumElapsedMsWithoutCheckpoint: 600_000,
    };
    const observation = {
      safeToolBoundary: true,
      providerUsedTokens: null,
      activityUnitsSinceCheckpoint: 20,
      elapsedMsSinceCheckpoint: 10_000,
      controlledShutdownPending: false,
      providerSessionReplacementPending: false,
      projectLeadHandoverAuthorized: false,
      agentRequestedCheckpoint: false,
    };
    assert.equal(
      decideTaskWorkingSetCheckpointRequest({ qualification, observation }).reason,
      "boundedActivity",
    );
    assert.throws(
      () => decideTaskWorkingSetCheckpointRequest({
        qualification,
        observation: { ...observation, providerUsedTokens: 10 },
      }),
      /cannot claim a token count/u,
    );
    assert.throws(
      () => decideTaskWorkingSetCheckpointRequest({
        qualification: { ...qualification, supportsCheckpointTool: "yes" },
        observation,
      }),
      /supportsCheckpointTool must be boolean/u,
    );
    assert.throws(
      () => decideTaskWorkingSetCheckpointRequest({
        qualification: { ...qualification, providerUsage: "estimated" },
        observation,
      }),
      /providerUsage is invalid/u,
    );
    assert.throws(
      () => decideTaskWorkingSetCheckpointRequest({
        qualification,
        observation: { ...observation, safeToolBoundary: "false" },
      }),
      /safeToolBoundary must be boolean/u,
    );
  });

  await assertContractCase("ADR-115: unsupported and undersized runtimes disclose continuity limitations", () => {
    const observation = {
      safeToolBoundary: true,
      providerUsedTokens: null,
      activityUnitsSinceCheckpoint: 100,
      elapsedMsSinceCheckpoint: 100_000,
      controlledShutdownPending: true,
      providerSessionReplacementPending: false,
      projectLeadHandoverAuthorized: false,
      agentRequestedCheckpoint: false,
    };
    const base = {
      qualificationId: "qualification-v1",
      supportsCheckpointTool: false,
      providerUsage: "unavailable",
      contextWindowTokens: 4_096,
      checkpointReserveTokens: 2_048,
      terminalNotificationReserveTokens: 2_048,
      maximumActivityUnitsWithoutCheckpoint: 20,
      maximumElapsedMsWithoutCheckpoint: 60_000,
    };
    assert.deepEqual(
      decideTaskWorkingSetCheckpointRequest({ qualification: base, observation }),
      {
        status: "continuityUnavailable",
        reason: "CHECKPOINT_TOOL_UNSUPPORTED",
      },
    );
    assert.deepEqual(
      decideTaskWorkingSetCheckpointRequest({
        qualification: { ...base, supportsCheckpointTool: true },
        observation,
      }),
      {
        status: "capacityBlocked",
        reason: "CHECKPOINT_RESERVE_EXCEEDS_CONTEXT",
      },
    );
  });
}
