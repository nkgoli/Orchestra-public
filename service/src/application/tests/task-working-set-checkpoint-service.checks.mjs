// Verifies durable Task working-set checkpoints, rehydration audits, and scope fences.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AgentTaskContextReceiptService,
  TaskWorkingSetCheckpointService,
  WorkItemService,
} from "../../../dist/application/index.js";
import { canonicalize } from "../../../dist/domain/index.js";
import {
  FakeContextSigner,
  FakeEventStore,
  FakeTaskWorkingSetContentInspector,
  FakeTaskWorkingSetIntegrityProvider,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run checkpoint integrity, continuity, audit, and tamper contracts. */
export async function verifyContract() {
  const BASE = "2026-08-29T12:00:00.000Z";

  /** Hash checkpoint manifests and receipt preimages. */
  const digest = (value) =>
    createHash("sha256").update(value, "utf8").digest("hex");
  const policy = {
    policyVersion: "task-working-set-policy-v1",
    allowedClassifications: ["internal"],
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

  /** Build restartable checkpoint services over one shared event store. */
  const fixture = () => {
    const events = new FakeEventStore();
    let checkpointOrdinal = 0;
    let eventOrdinal = 0;
    const contextReceiptSigner = new FakeContextSigner();

    /** Create a service around the selected event-store view. */
    const createService = (eventStore = events) => new TaskWorkingSetCheckpointService({
      events: eventStore,
      clock: { now: () => BASE },
      checkpointIds: {
        nextId: () => `checkpoint-${++checkpointOrdinal}`,
      },
      eventIds: { nextId: () => `event-${++eventOrdinal}` },
      digest,
      integrityProvider: new FakeTaskWorkingSetIntegrityProvider(),
      contextReceiptVerifier: contextReceiptSigner,
      contentInspector: new FakeTaskWorkingSetContentInspector(),
      policy,
      retentionMs: 60_000,
    });
    return {
      events,
      service: createService(),
      restart: createService,
      withEvents: createService,
    };
  };

  const subject = {
    referenceKind: "workspaceSnapshot",
    referenceId: "workspace:TASK-1",
    revision: `sha256:${"b".repeat(64)}`,
    projectId: "project-1",
    taskId: "TASK-1",
  };

  /** Build the exact attempt, lease, assignment, and receipt authority. */
  const authority = (overrides = {}) => ({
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
    leaseGeneration: 2,
    fence: 2,
    logicalAgentId: "agent-1",
    runtimeProfileId: "codex-cli",
    runtimeProfileVersion: "agent-bridge-v1",
    modelProfileId: "gpt-5.6-terra",
    modelProfileVersion: "agent-bridge-v1",
    contextReceiptId: "receipt-1",
    contextReceiptHash: "a".repeat(64),
    classification: "internal",
    subjectRevisions: [subject],
    actor: {
      kind: "agent",
      id: "agent-1",
      agentAttemptId: "attempt-1",
      executorId: "executor-1",
    },
    correlationId: "journey-1",
    ...overrides,
  });

  /** Build the bounded working-set payload stored in a checkpoint. */
  const payload = (nextAction = "Continue the exact active unit.") => ({
    workUnits: [{
      workUnitId: "unit-1",
      workKind: "implementation",
      label: "Implement the bounded change",
      status: "active",
      subject,
      evidence: [],
    }],
    observations: [],
    verifications: [],
    unresolvedItems: [],
    changedResources: [],
    nextAction,
    stopConditionRef: "stop-condition:one",
    compactionCoverage: {
      sourceKind: "agentTaskContextReceipt",
      fromSequence: 0,
      throughSequence: 0,
      coveredSourceHash: `sha256:${"a".repeat(64)}`,
      sources: [subject],
    },
  });

  /** Embed a committed checkpoint in a consultant Task packet. */
  const packetWithWorkingSet = (checkpoint) => ({
    runtimeKind: "codex-cli",
    configuredModel: "gpt-5.6-terra",
    task: {
      workItemId: "TASK-1",
      workItemKey: "TASK-1",
      lifecycle: "IN_PROGRESS",
      workItemVersion: 6,
      outcomeRef: "description:PRIVATE_TASK_DESCRIPTION",
      scope: {
        tenantId: "tenant-1",
        projectId: "project-1",
        journeyId: "journey-1",
        planVersionId: "plan-1",
        taskId: "TASK-1",
        workKind: "implementation",
      },
      requirementRefs: ["REQ-1"],
      acceptanceCriteriaRefs: ["AC-1"],
      dependencyWorkItemIds: [],
      decisionAndSourceRefs: ["ADR-115"],
      expectedArtifactKinds: ["result"],
      requiredCheckKeys: [],
      constraints: ["work-item-scope:task"],
      escalationRef: "@manager",
      workingSet: {
        schemaVersion: "orchestra.task-working-set-delivery.v1",
        binding: {
          taskId: "TASK-1",
          taskVersion: 6,
          checkpointId: checkpoint.checkpointId,
          checkpointSequence: checkpoint.sequence,
          checkpointManifestSha256: checkpoint.checkpointManifestSha256,
          coveredSourceHash: checkpoint.payload.compactionCoverage.coveredSourceHash,
          workingSetCompilerVersion: "task-working-set-compiler-v1",
          authorizationGeneration: 3,
          resourceVersions: [subject],
        },
        projection: {
          payload: {
            ...checkpoint.payload,
            nextAction: "PRIVATE_REHYDRATED_NEXT_ACTION",
          },
          authorityDelta: {
            checkpointId: checkpoint.checkpointId,
            checkpointSequence: checkpoint.sequence,
            hierarchyChanged: false,
            taskVersionChanged: true,
            attemptChanged: true,
            assignmentChanged: true,
            leaseChanged: true,
            fenceChanged: true,
            contextReceiptChanged: true,
          },
          memberDeltas: [{
            memberKind: "workUnit",
            memberId: "unit-1",
            standing: "stale",
            reasonRefs: ["PRIVATE_INVALIDATION_REASON"],
            affectedResources: [subject],
          }],
          changedResourceWarnings: [{
            reference: subject,
            currentRevision: `sha256:${"c".repeat(64)}`,
            standing: "stale",
          }],
        },
      },
    },
    resolved: {
      objective: "PRIVATE_RESOLVED_OBJECTIVE",
      requirements: ["REQ-1"],
      acceptanceCriteria: ["AC-1"],
      decisionsAndSources: ["ADR-115"],
    },
    agentId: "agent-2",
    attemptId: "attempt-2",
    executorId: "executor-2",
  });

  /** Build Work Item authority for the lineage audit fixture. */
  const workItemAuthority = (actor, permissions = ["workItem:write"]) => ({
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    aclSnapshotId: "acl-1",
    retentionPolicyId: "retention-1",
    actor,
    correlationId: "journey-1",
    classification: ["internal"],
    permissions,
  });

  /** Append the authoritative Task lifecycle consumed by the audit index. */
  async function appendTaskLineage(events) {
    let ordinal = 0;
    const service = new WorkItemService({
      events,
      clock: { now: () => BASE },
      eventIds: { nextId: () => `work-item-event-${++ordinal}` },
      relationshipAuthorizer: {
        authorize: async () => ({
          status: "authorized",
          targetTenantId: "tenant-1",
          targetProjectId: "project-1",
          activeHardEdges: [],
        }),
      },
    });
    const manager = workItemAuthority(
      { kind: "agent", id: "manager-1", agentAttemptId: "manager-attempt-1" },
      ["workItem:write", "workItem:assign", "workItem:projectLeadClose"],
    );
    const owner = workItemAuthority({
      kind: "agent",
      id: "agent-2",
      agentAttemptId: "attempt-2",
      executorId: "executor-2",
    });

    /** Build a uniquely keyed Work Item command at the expected version. */
    const command = (name, expectedVersion) => ({
      idempotencyKey: `audit-${name}`,
      idempotencyFingerprint: `audit-${name}-fingerprint`,
      expectedVersion,
      workItemId: "TASK-1",
    });
    await service.create({
      ...command("create", 0),
      input: {
        id: "TASK-1",
        key: "TASK-1",
        titleRef: "title:PRIVATE_TITLE",
        descriptionRef: "description:PRIVATE_DESCRIPTION",
        kind: "implementation",
        priority: "P1",
        readyPolicyVersionId: "ready-policy-v1",
        donePolicyVersionId: "done-policy-v1",
        originRef: "plan-task-1",
        planTask: {
          planVersionId: "plan-v1",
          planVersionOrdinal: 1,
          planVersionHash: "sha256:plan-v1",
          taskKey: "TASK-1",
          taskId: "TASK-1",
          taskHash: "sha256:task",
          templateVersion: "manager-authored-hierarchy-v2",
          requirementSetId: "requirements-1",
          requirementSetVersionId: "requirements-v1",
          requirementSetOrdinal: 1,
          requirementSetContentHash: "sha256:requirements-v1",
          requirementKeys: ["REQ-1"],
          acceptanceCriterionKeys: ["AC-1"],
        },
      },
    }, manager);
    await service.ready(command("ready", 1), manager);
    await service.assign({
      ...command("assign", 2),
      targetOwner: { kind: "agent", id: "agent-1" },
      responsibilityAssignmentId: "responsibility-1",
    }, manager);
    await service.start({
      ...command("start", 3),
      assignmentGeneration: 1,
    }, manager);
    await service.handover({
      ...command("handover", 4),
      targetOwner: { kind: "agent", id: "agent-2" },
      responsibilityAssignmentId: "responsibility-2",
    }, manager);
    await service.submitCandidate({
      ...command("submit", 5),
      submission: {
        id: "submission-1",
        summaryRef: "summary:PRIVATE_TERMINAL_SUMMARY",
        artifactRefs: ["artifact:PRIVATE_ARTIFACT_REF"],
        checkRefs: ["check:PRIVATE_CHECK_REF"],
        evidenceRefs: ["evidence:PRIVATE_EVIDENCE_REF"],
        risks: ["PRIVATE_RISK"],
      },
    }, owner);
    await service.projectLeadClose({
      ...command("close", 6),
      downstreamAcknowledged: true,
      reasonRef: "reason:PRIVATE_ACCEPTANCE_REASON",
    }, manager);
  }

  await assertContractCase("ADR-115/FR-MEM-006: append is durable and exact retries return the signed checkpoint", async () => {
    const { service, events, restart } = fixture();
    const command = {
      idempotencyKey: "working-set-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload(),
    };
    const first = await service.checkpoint(command, authority());
    const replay = await service.checkpoint(command, authority());

    assert.equal(first.recovered, false);
    assert.equal(replay.recovered, true);
    assert.deepEqual(replay.checkpoint, first.checkpoint);
    assert.equal(events.events.length, 1);
    assert.equal(first.checkpoint.sequence, 1);
    assert.equal(first.checkpoint.createdAtUnixMs, Date.parse(BASE));
    assert.equal(
      first.checkpoint.retentionExpiresAtUnixMs,
      Date.parse(BASE) + 60_000,
    );
    assert.equal((await restart().latest({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-1",
    })).checkpointId, first.checkpoint.checkpointId);
  });

  await assertContractCase("ADR-115/FR-MEM-006: concurrent writes for one Task serialize and receive consecutive lineage", async () => {
    const { service, events } = fixture();
    const [first, second] = await Promise.all([
      service.checkpoint({ idempotencyKey: "queued-1", expectedSequence: 1,
        predecessorCheckpointId: null, payload: payload("First queued boundary.") }, authority()),
      service.checkpoint({ idempotencyKey: "queued-2", expectedSequence: 1,
        predecessorCheckpointId: null, payload: payload("Second queued boundary.") }, authority()),
    ]);

    assert.equal(first.checkpoint.sequence, 1);
    assert.equal(second.checkpoint.sequence, 2);
    assert.equal(second.checkpoint.predecessorCheckpointId, first.checkpoint.checkpointId);
    assert.equal(second.checkpoint.payload.compactionCoverage.throughSequence, 1);
    assert.equal(events.events.length, 2);
  });

  await assertContractCase("ADR-115/FR-MEM-006: a rejected writer cannot authorize rebasing another stale checkpoint", async () => {
    const { service, events } = fixture();
    const results = await Promise.allSettled([
      service.checkpoint({ idempotencyKey: "invalid-queued-1", expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:missing", payload: payload("Invalid queued boundary one.") }, authority()),
      service.checkpoint({ idempotencyKey: "invalid-queued-2", expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:missing", payload: payload("Invalid queued boundary two.") }, authority()),
    ]);

    assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected"]);
    assert.ok(results.every((result) => result.status === "rejected" &&
      /TASK_WORKING_SET_SEQUENCE_CONFLICT/u.test(String(result.reason))));
    assert.equal(events.events.length, 0);
  });

  await assertContractCase("ADR-115: sequence and predecessor conflicts fail before an append", async () => {
    const { service, events } = fixture();

    const first = (await service.checkpoint({
      idempotencyKey: "working-set-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload(),
    }, authority())).checkpoint;
    await assert.rejects(
      service.checkpoint({
        idempotencyKey: "working-set-gap",
        expectedSequence: 3,
        predecessorCheckpointId: first.checkpointId,
        payload: payload(),
      }, authority()),
      /TASK_WORKING_SET_SEQUENCE_CONFLICT/u,
    );
    await assert.rejects(
      service.checkpoint({
        idempotencyKey: "working-set-wrong-predecessor",
        expectedSequence: 2,
        predecessorCheckpointId: "checkpoint:other",
        payload: payload(),
      }, authority()),
      /TASK_WORKING_SET_PREDECESSOR_CONFLICT/u,
    );
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("ADR-115: an idempotency key cannot cross current attempt authority", async () => {
    const { service } = fixture();
    await service.checkpoint({
      idempotencyKey: "working-set-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload(),
    }, authority());
    await assert.rejects(
      service.checkpoint({
        idempotencyKey: "working-set-1",
        expectedSequence: 1,
        predecessorCheckpointId: null,
        payload: payload(),
      }, authority({ attemptId: "attempt-2" })),
      /TASK_WORKING_SET_IDEMPOTENCY_CONFLICT/u,
    );
  });

  await assertContractCase("ADR-115: authorized audit index verifies signed sequence without semantic prose", async () => {
    const { service } = fixture();

    const first = (await service.checkpoint({
      idempotencyKey: "working-set-audit-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload("PRIVATE_NEXT_ACTION_MUST_NOT_ENTER_AUDIT"),
    }, authority())).checkpoint;
    const secondPayload = payload("SECOND_PRIVATE_NEXT_ACTION");
    secondPayload.unresolvedItems = [{
      unresolvedItemId: "unknown-effect-1",
      kind: "unknownSideEffect",
      summary: "PRIVATE_UNKNOWN_EFFECT_SUMMARY",
      subjects: [subject],
      evidence: [],
    }];

    const second = (await service.checkpoint({
      idempotencyKey: "working-set-audit-2",
      expectedSequence: 2,
      predecessorCheckpointId: first.checkpointId,
      payload: secondPayload,
    }, authority({
      attemptId: "attempt-2",
      attemptVersion: 2,
      assignmentGeneration: 3,
      leaseId: "lease-2",
      leaseGeneration: 3,
      fence: 3,
      contextReceiptId: "receipt-2",
    }))).checkpoint;

    const audit = await service.auditIndex({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-1",
    });
    assert.equal(audit.latestSequence, 2);
    assert.equal(audit.truncatedBeforeSequence, null);
    assert.deepEqual(
      audit.entries.map(({ sequence, checkpointId, predecessorCheckpointId }) =>
        ({ sequence, checkpointId, predecessorCheckpointId })
      ),
      [{
        sequence: 1,
        checkpointId: first.checkpointId,
        predecessorCheckpointId: null,
      }, {
        sequence: 2,
        checkpointId: second.checkpointId,
        predecessorCheckpointId: first.checkpointId,
      }],
    );
    assert.equal(audit.entries[1].attemptId, "attempt-2");
    assert.equal(audit.entries[1].leaseId, "lease-2");
    assert.equal(audit.entries[1].fence, 3);
    assert.equal(audit.entries[1].unresolvedItems[0].kind, "unknownSideEffect");
    assert.equal(audit.entries[1].sourceCoverage.coveredSourceHash,
      `sha256:${"a".repeat(64)}`);
    const serialized = JSON.stringify(audit);
    assert.doesNotMatch(serialized, /PRIVATE_/u);
    assert.doesNotMatch(serialized, /nextAction|summary|label/u);

    const tail = await service.auditIndex({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-1",
      limit: 1,
    });
    assert.equal(tail.truncatedBeforeSequence, 2);
    assert.deepEqual(tail.entries.map(({ sequence }) => sequence), [2]);
  });

  await assertContractCase("ADR-115: audit joins invalidation, rehydration, handoff, and terminal lineage", async () => {
    const { service, events, withEvents } = fixture();

    const checkpoint = (await service.checkpoint({
      idempotencyKey: "working-set-cross-event-audit",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload("PRIVATE_CHECKPOINT_NEXT_ACTION"),
    }, authority())).checkpoint;
    const receipts = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => BASE },
      eventIds: { nextId: () => "rehydration-receipt-event-1" },
      digest,
      signer: new FakeContextSigner(),
    });
    const receipt = await receipts.prepare(packetWithWorkingSet(checkpoint));
    await appendTaskLineage(events);

    const audit = await service.auditIndex({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-1",
    });
    assert.equal(audit.rehydrations.length, 1);
    assert.equal(audit.rehydrations[0].receiptId, receipt.receiptId);
    assert.equal(audit.rehydrations[0].checkpointId, checkpoint.checkpointId);
    assert.equal(audit.rehydrations[0].invalidationDetailAvailable, true);
    assert.equal(audit.rehydrations[0].authorityDelta.assignmentChanged, true);
    assert.equal(audit.rehydrations[0].memberDeltas[0].standing, "stale");
    assert.equal(
      audit.rehydrations[0].changedResourceWarnings[0].currentRevision,
      `sha256:${"c".repeat(64)}`,
    );
    assert.deepEqual(
      audit.taskTransitions.map(({ action }) => action),
      [
        "assign",
        "start",
        "handover",
        "submit_candidate",
        "project_lead_close",
      ],
    );
    const handover = audit.taskTransitions.find(({ action }) =>
      action === "handover"
    );
    assert.equal(handover.assignmentGeneration, 2);
    assert.equal(handover.owner.id, "agent-2");
    const terminal = audit.taskTransitions.find(({ action }) =>
      action === "submit_candidate"
    );
    assert.equal(terminal.submission.submissionId, "submission-1");
    assert.equal(terminal.submission.submittedBy.agentAttemptId, "attempt-2");
    assert.equal(terminal.submission.artifactRefCount, 1);
    assert.equal(terminal.submission.checkRefCount, 1);
    assert.equal(terminal.submission.evidenceRefCount, 1);
    const serialized = JSON.stringify(audit);
    assert.doesNotMatch(serialized, /PRIVATE_/u);
    assert.doesNotMatch(serialized, /nextAction|summaryRef|titleRef|descriptionRef|risks/u);

    /** Wrap the feed and mutate only the selected rehydration receipt on read. */
    const tamperedEvents = (mutate) => ({
      append: (request) => events.append(request),
      readIdempotencyReceipt: (request) => events.readIdempotencyReceipt(request),
      loadAggregate: (request) => events.loadAggregate(request),
      readRunFeed: (request) => events.readRunFeed(request),

      /** Return a deliberately altered receipt to exercise integrity rejection. */
      async readProjectFeed(request) {
        const page = await events.readProjectFeed(request);
        return {
          ...page,
          events: page.events.map((event) => {
            if (event.id !== "rehydration-receipt-event-1") return event;
            const tampered = structuredClone(event);
            mutate(tampered);
            return tampered;
          }),
        };
      },
    });
    await assert.rejects(

      withEvents(tamperedEvents((event) => {
        event.payload.workingSetAudit.memberDeltas[0].standing = "current";
      })).auditIndex({
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "TASK-1",
      }),
      /TASK_WORKING_SET_AUDIT_REHYDRATION_INTEGRITY_INVALID/u,
    );
    await assert.rejects(

      withEvents(tamperedEvents((event) => {
        event.payload.receipt.signature = "tampered-signature";
      })).auditIndex({
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "TASK-1",
      }),
      /TASK_WORKING_SET_AUDIT_RECEIPT_INTEGRITY_INVALID/u,
    );
    await assert.rejects(

      withEvents(tamperedEvents((event) => {
        event.payload.receipt.workItemId = "TASK-MOVED";
        event.payload.receipt.workingSetBinding.taskId = "TASK-MOVED";
      })).auditIndex({
        tenantId: "tenant-1",
        projectId: "project-1",
        taskId: "TASK-1",
      }),
      /TASK_WORKING_SET_AUDIT_RECEIPT_INTEGRITY_INVALID/u,
      "a corrupted receipt cannot evade verification by moving its Task binding",
    );
  });

  await assertContractCase("ADR-115: a signed legacy rehydration receipt remains auditable without invented invalidation detail", async () => {
    const { service, events, withEvents } = fixture();

    const checkpoint = (await service.checkpoint({
      idempotencyKey: "working-set-legacy-rehydration",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload("PRIVATE_LEGACY_NEXT_ACTION"),
    }, authority())).checkpoint;
    const signer = new FakeContextSigner();
    const receipts = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => BASE },
      eventIds: { nextId: () => "legacy-rehydration-receipt-event" },
      digest,
      signer,
    });
    await receipts.prepare(packetWithWorkingSet(checkpoint));
    const legacyEvents = {
      append: (request) => events.append(request),
      readIdempotencyReceipt: (request) => events.readIdempotencyReceipt(request),
      loadAggregate: (request) => events.loadAggregate(request),
      readRunFeed: (request) => events.readRunFeed(request),

      /** Rewrite a current receipt into its valid legacy signed representation. */
      async readProjectFeed(request) {
        const page = await events.readProjectFeed(request);
        return {
          ...page,
          events: page.events.map((event) => {
            if (event.id !== "legacy-rehydration-receipt-event") return event;
            const legacy = structuredClone(event);
            const receipt = legacy.payload.receipt;
            delete legacy.payload.workingSetAudit;
            delete receipt.workingSetAuditHash;
            receipt.receiptId = digest(canonicalize([
              "orchestra-context-receipt-v1",
              receipt.tenantId,
              receipt.projectId,
              receipt.turnId,
              receipt.snapshotId,
              receipt.workingSetBinding.checkpointManifestSha256,
            ]));
            legacy.aggregate.id = receipt.receiptId;
            const {
              receiptHash: _receiptHash,
              algorithm: _algorithm,
              issuer: _issuer,
              keyId: _keyId,
              signature: _signature,
              ...unsignedReceipt
            } = receipt;
            const preimage = canonicalize(unsignedReceipt);
            receipt.receiptHash = digest(preimage);
            receipt.signature = signer.sign(preimage);
            return legacy;
          }),
        };
      },
    };

    const audit = await withEvents(legacyEvents).auditIndex({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-1",
    });
    assert.equal(audit.rehydrations.length, 1);
    assert.equal(audit.rehydrations[0].invalidationDetailAvailable, false);
    assert.equal(audit.rehydrations[0].authorityDelta, null);
    assert.equal(audit.rehydrations[0].memberDeltas, null);
    assert.equal(audit.rehydrations[0].changedResourceWarnings, null);
    assert.doesNotMatch(JSON.stringify(audit), /PRIVATE_/u);
  });

  await assertContractCase("ADR-115/NFR-SEC-001: storage reads and appends cannot cross project or Task scope", async () => {
    const { service, events } = fixture();

    const first = (await service.checkpoint({
      idempotencyKey: "working-set-scope-1",
      expectedSequence: 1,
      predecessorCheckpointId: null,
      payload: payload(),
    }, authority())).checkpoint;

    assert.equal(await service.latest({
      tenantId: "tenant-1",
      projectId: "project-1",
      taskId: "TASK-2",
    }), null);
    await assert.rejects(
      service.latest({
        tenantId: "tenant-1",
        projectId: "project-2",
        taskId: "TASK-1",
      }),
      /TASK_WORKING_SET_COMMITTED_SCOPE_INVALID/u,
    );
    await assert.rejects(
      service.auditIndex({
        tenantId: "tenant-1",
        projectId: "project-2",
        taskId: "TASK-1",
      }),
      /TASK_WORKING_SET_COMMITTED_SCOPE_INVALID/u,
    );
    await assert.rejects(
      service.checkpoint({
        idempotencyKey: "working-set-foreign-project",
        expectedSequence: 2,
        predecessorCheckpointId: first.checkpointId,
        payload: payload(),
      }, authority({
        projectId: "project-2",
        workspaceId: "workspace-2",
      })),
      /TASK_WORKING_SET_COMMITTED_AUTHORITY_INVALID/u,
    );
    assert.equal(events.events.length, 1);
  });
}
