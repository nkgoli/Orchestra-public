// Verifies signed consultant Task context receipts and their exact disclosure bindings.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AgentTaskContextReceiptService,
} from "../../../dist/application/index.js";
import { compileTaskReviewDigests } from "../../../dist/domain/index.js";
import {
  FakeContextSigner,
  FakeEventStore,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run Task packet, review digest, memory, and working-set receipt contracts. */
export async function verifyContract() {
  /** Build a versioned Task packet for the fixed consultant attempt. */
  const packet = (version = 4) => ({
    runtimeKind: "codex-cli",
    configuredModel: "gpt-5.6-terra",
    task: {
      workItemId: "TASK-1",
      workItemKey: "TASK-1",
      lifecycle: "IN_PROGRESS",
      workItemVersion: version,
      outcomeRef: "description:Continue the bounded Task.",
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
      requiredCheckKeys: ["acceptance"],
      constraints: ["work-item-scope:task"],
      escalationRef: "@manager",
      executionContract: {
        action: "work",
        acceptanceCriteria: ["The result is verified."],
        evidenceRequirements: ["Return check evidence."],
        stopCondition: "Stop after a typed terminal notification.",
      },
    },
    resolved: {
      objective: "Continue the bounded Task.",
      requirements: ["REQ-1"],
      acceptanceCriteria: ["AC-1"],
      decisionsAndSources: ["ADR-115"],
    },
    agentId: "agent-1",
    attemptId: "attempt-1",
    executorId: "executor-1",
  });

  /** Hash every disclosed field into the signed receipt identity. */
  const digest = (value) => createHash("sha256").update(value, "utf8").digest("hex");

  await assertContractCase("ADR-043/115: exact consultant Task disclosure gets a committed signed receipt", async () => {
    const events = new FakeEventStore();
    let ordinal = 0;
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-29T12:00:00.000Z" },
      eventIds: { nextId: () => `event-${++ordinal}` },
      digest,
      signer: new FakeContextSigner(),
    });

    const receipt = await service.prepare(packet());

    assert.equal(receipt.workItemId, "TASK-1");
    assert.equal(receipt.logicalAgentId, "agent-1");
    assert.equal(receipt.attemptId, "attempt-1");
    assert.equal(receipt.delivered.length, 1);
    assert.equal(receipt.delivered[0].recordId, "TASK-1");
    assert.equal(receipt.delivered[0].version, 4);
    assert.equal(receipt.state, "preparedNotDisclosed");
    assert.equal(events.events.length, 1);
    assert.equal(events.events[0].aggregate.type, "context_receipt");
    assert.equal(events.events[0].projectFeed.projectId, "project-1");
  });

  await assertContractCase("ADR-115: a new Task version receives a distinct exact receipt", async () => {
    const events = new FakeEventStore();
    let ordinal = 0;
    const signer = new FakeContextSigner();
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-29T12:00:00.000Z" },
      eventIds: { nextId: () => `event-${++ordinal}` },
      digest,
      signer,
    });
    const first = await service.prepare(packet(4));
    const next = await service.prepare(packet(5));
    assert.notEqual(next.receiptId, first.receiptId);
    assert.notEqual(next.receiptHash, first.receiptHash);
    assert.equal(events.events.length, 2);
  });

  await assertContractCase("P10INTREFRESH-03/REQ-112: signed Task disclosure binds every refresh coordinate without receipt substitution", async () => {
    const events = new FakeEventStore(); let ordinal = 0;
    const service = new AgentTaskContextReceiptService({ events, clock: { now: () => "2026-09-11T00:00:00.000Z" },
      eventIds: { nextId: () => `event-refresh-${++ordinal}` }, digest, signer: new FakeContextSigner() });
    const grant = { repositoryId: "repository:1", repositoryGeneration: 2, sourceRef: "refs/remotes/origin/main",
      expectedSourceCommit: "b".repeat(40), expectedSourceVersion: 0, refreshKey: "refresh:receipt" };
    const input = packet(); input.task.executionContract.gitUpstreamRefresh = grant;
    const original = await service.prepare(input);
    const reordered = structuredClone(input);
    reordered.task.executionContract.gitUpstreamRefresh = Object.fromEntries(Object.entries(grant).reverse());
    assert.deepEqual(await service.prepare(reordered), original, "key insertion order is not different Task authority");
    const hashes = new Set([original.receiptHash]);
    for (const gitUpstreamRefresh of [{ ...grant, repositoryId: "repository:other" }, { ...grant, repositoryGeneration: 3 },
      { ...grant, sourceRef: "refs/heads/main" }, { ...grant, expectedSourceCommit: "c".repeat(40) },
      { ...grant, expectedSourceVersion: 1 }, { ...grant, refreshKey: "refresh:other" }]) {
      const changed = structuredClone(input); changed.task.executionContract.gitUpstreamRefresh = gitUpstreamRefresh;
      hashes.add((await service.prepare(changed)).receiptHash);
    }
    assert.equal(hashes.size, 7);
    assert.deepEqual(input.task.executionContract.gitUpstreamRefresh, grant);
    assert.equal(input.task.executionContract.git, undefined);
  });

  await assertContractCase("ADR-043/056: a live Task review digest is separately signed with exact coverage", async () => {
    const events = new FakeEventStore();
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-30T12:00:00.000Z" },
      eventIds: { nextId: () => "event-review-context" },
      digest,
      signer: new FakeContextSigner(),
    });
    const input = packet();
    input.task.projectBaseline = {
      asOfPosition: "44",
      jira: {
        asOfPosition: "44",
        truncated: false,
        items: [],
        reviewFindings: [{
          findingId: "finding:keyboard",
          generation: 3,
          lifecycle: "recheckRequested",
          sourceReviewWorkItemId: "task-review",
          subjectWorkItemId: "task-subject",
          subjectVersion: "7",
          severity: "P1",
          material: true,
          affectedObjectRefs: ["object:keyboard"],
          affectedInvariantRefs: ["invariant:keyboard"],
          requestedDisposition: "Restore keyboard access.",
          author: { kind: "agent", id: "agent-reviewer" },
          supportingCoordinates: ["evidence:review"],
          fullArtifactRoute: "artifact:full-review",
          createdAt: "2026-08-30T11:00:00.000Z",
          fix: {
            workItemId: "task-fix",
            proposedBy: { kind: "agent", id: "agent-1" },
            affectedVersions: ["tree:fixed"],
            evidenceRefs: ["evidence:fix"],
            checkRefs: ["check:fix"],
            diffRefs: ["diff:fix"],
            artifactRefs: ["artifact:fix"],
            proposedAt: "2026-08-30T11:10:00.000Z",
          },
          recheck: {
            workItemId: "TASK-1",
            reviewerId: "agent-1",
            subjectVersion: "tree:fixed",
            affectedObjectRefs: ["object:keyboard"],
            affectedInvariantRefs: ["invariant:keyboard"],
            diffRefs: ["diff:fix"],
            invalidatedCheckRefs: ["check:old"],
          },
        }],
      },
    };
    input.task.assignmentGeneration = 7;
    input.task.reviewDigests = compileTaskReviewDigests({
      tenantId: input.task.scope.tenantId,
      projectId: input.task.scope.projectId,
      recipientAgentId: input.agentId,
      authorizationGeneration: input.task.assignmentGeneration,
      findings: input.task.projectBaseline.jira.reviewFindings,
      digest,
    }).map(({ delivery }) => delivery);
    const tampered = structuredClone(input);
    tampered.task.reviewDigests[0].declaration.canonicalDigestHash = "tampered";
    await assert.rejects(
      service.prepare(tampered),
      /AGENT_TASK_REVIEW_DIGEST_RENDER_MISMATCH/u,
      "rendered digest mismatches fail before dispatch receipt commit",
    );

    const receipt = await service.prepare(input);
    const delivered = receipt.delivered.find(({ decisionDigest }) =>
      decisionDigest !== undefined
    );
    assert.notEqual(delivered, undefined);
    assert.equal(delivered.inclusionReason, "CURRENT_TASK_REVIEW_DIGEST");
    assert.equal(delivered.decisionDigest.contextForm, "digest");
    assert.equal(delivered.decisionDigest.sourceGeneration, 3);
    assert.equal(delivered.decisionDigest.authorizationGeneration, 7);
    assert.equal(input.task.reviewDigests[0].declaration.contextForm, "digest");
    assert.equal(delivered.decisionDigest.placement, "task.reviewDigests");
    assert.deepEqual(delivered.decisionDigest.includedFindingGenerations, [{
      findingId: "finding:keyboard",
      generation: 3,
    }]);
    assert.equal(delivered.decisionDigest.fullArtifactRoute, "artifact:full-review");
  });

  await assertContractCase("ADR-043/MEM-101: consultant receipt lists exact admitted project memory separately", async () => {
    const events = new FakeEventStore();
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-30T12:00:00.000Z" },
      eventIds: { nextId: () => "event-memory-context" },
      digest,
      signer: new FakeContextSigner(),
    });
    const input = packet();
    const content = "The accepted release checklist is revision 3.";
    input.task.projectBaseline = {
      asOfPosition: "12",
      projectMemory: [{
        recordId: "memory-release-checklist",
        version: 3,
        contentHash: digest(content),
        content,
        provenance: {
          sourceKind: "humanEntry",
          sourceRef: "message-release-checklist",
          derivedFrom: [],
        },
        governance: "accepted",
        epistemic: "verified",
        trust: "untrusted_data",
        classification: "internal",
        freshness: "2026-08-30T11:00:00.000Z",
      }],
    };

    const receipt = await service.prepare(input);
    assert.deepEqual(
      receipt.delivered.map(({ recordId, itemKind, inclusionReason }) => ({
        recordId,
        itemKind,
        inclusionReason,
      })),
      [{
        recordId: "TASK-1",
        itemKind: "taskPacket",
        inclusionReason: "EXACT_ASSIGNED_TASK",
      }, {
        recordId: "memory-release-checklist",
        itemKind: "projectMemory",
        inclusionReason: "PROJECT_MEMORY_ACCEPTED_CURRENT_HEAD",
      }],
    );
    const memoryDelivery = receipt.delivered.find(
      ({ itemKind }) => itemKind === "projectMemory",
    );
    assert.equal(memoryDelivery.trust, "untrusted_data");
    const committed = events.events[0].payload.snapshot.items.find(
      ({ itemKind }) => itemKind === "projectMemory",
    );
    assert.equal(committed.trust, "untrusted_data");
  });

  await assertContractCase("P10REPAIR-02/ADR-336/MEM-101: a memory record whose stored hash differs from its text is delivered with its real hash and logged", async () => {
    const warnings = [];
    const service = new AgentTaskContextReceiptService({ events: new FakeEventStore(), clock: { now: () => "2026-08-30T12:00:00.000Z" },
      eventIds: { nextId: () => "event-memory-mismatch" }, digest, signer: new FakeContextSigner(), diagnostic: (event) => warnings.push(event) });
    const input = packet();
    const content = "The release checklist was edited outside Orchestra.";
    input.task.projectBaseline = { asOfPosition: "12", projectMemory: [{ recordId: "memory-edited", version: 2, contentHash: digest("the earlier text"), content,
      provenance: { sourceKind: "humanEntry", sourceRef: "message-1", derivedFrom: [] }, governance: "accepted", epistemic: "verified",
      trust: "untrusted_data", classification: "internal", freshness: "2026-08-30T11:00:00.000Z" }] };
    const receipt = await service.prepare(input);
    assert.equal(receipt.delivered.find(({ recordId }) => recordId === "memory-edited")?.contentHash, digest(content));
    assert.deepEqual(warnings.map(({ severity, code, workItemId }) => [severity, code, workItemId]),
      [["warning", "AGENT_TASK_MEMORY_CONTENT_HASH_MISMATCH", "TASK-1"]]);
  });

  await assertContractCase("MEM-101/REQ-110: the exact Task is not repeated as Jira memory and token ceilings count UTF-8 bytes", async () => {
    const events = new FakeEventStore();
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-30T12:00:00.000Z" },
      eventIds: { nextId: () => "event-compact-context" },
      digest,
      signer: new FakeContextSigner(),
    });
    const input = packet();
    const duplicate = "task: TASK-1 — café";
    const retained = "related decision — café";
    input.task.projectBaseline = {
      asOfPosition: "12",
      projectMemory: [{
        recordId: `observed:jira:${input.task.workItemId}`, version: 1,
        contentHash: digest(duplicate), content: duplicate,
        provenance: { sourceKind: "derived", sourceRef: "work-item:TASK-1:1", derivedFrom: ["work-item:TASK-1:1"] },
        governance: "accepted", epistemic: "verified", trust: "authorized_data",
        classification: "internal", freshness: "2026-08-30T11:00:00.000Z",
      }, {
        recordId: "memory-related", version: 1,
        contentHash: digest(retained), content: retained,
        provenance: { sourceKind: "humanEntry", sourceRef: "message-related", derivedFrom: [] },
        governance: "accepted", epistemic: "verified", trust: "untrusted_data",
        classification: "internal", freshness: "2026-08-30T11:00:00.000Z",
      }],
    };

    const receipt = await service.prepare(input);
    assert.equal(receipt.tokenCounterVersion, "utf8-byte-ceiling-v2");
    assert.equal(receipt.delivered.some(({ recordId }) => recordId === `observed:jira:${input.task.workItemId}`), false);
    const memory = receipt.delivered.find(({ recordId }) => recordId === "memory-related");
    assert.ok(memory.tokenCount >= Buffer.byteLength(retained, "utf8"));
  });

  await assertContractCase("ADR-043/115: a rehydrated Task receipt binds exact checkpoint provenance", async () => {
    const events = new FakeEventStore();
    const signer = new FakeContextSigner();
    const service = new AgentTaskContextReceiptService({
      events,
      clock: { now: () => "2026-08-29T12:00:00.000Z" },
      eventIds: { nextId: () => "event-working-set" },
      digest,
      signer,
    });
    const input = packet(6);
    input.task.workingSet = {
      schemaVersion: "orchestra.task-working-set-delivery.v1",
      binding: {
        taskId: "TASK-1",
        taskVersion: 6,
        checkpointId: "checkpoint-3",
        checkpointSequence: 3,
        checkpointManifestSha256: `sha256:${"a".repeat(64)}`,
        coveredSourceHash: `sha256:${"b".repeat(64)}`,
        workingSetCompilerVersion: "task-working-set-compiler-v1",
        authorizationGeneration: 7,
        resourceVersions: [{
          referenceKind: "task",
          referenceId: "TASK-1",
          revision: "version:6",
          projectId: "project-1",
          taskId: "TASK-1",
        }],
      },
      projection: {
        payload: {
          workUnits: [],
          observations: [],
          verifications: [],
          unresolvedItems: [],
          changedResources: [],
          nextAction: "PRIVATE_NEXT_ACTION_MUST_NOT_ENTER_AUDIT",
          stopConditionRef: "stop:1",
          compactionCoverage: {
            sourceKind: "test",
            fromSequence: 0,
            throughSequence: 2,
            coveredSourceHash: `sha256:${"b".repeat(64)}`,
            sources: [],
          },
        },
        authorityDelta: {
          checkpointId: "checkpoint-3",
          checkpointSequence: 3,
          hierarchyChanged: false,
          taskVersionChanged: false,
          attemptChanged: true,
          assignmentChanged: true,
          leaseChanged: true,
          fenceChanged: true,
          contextReceiptChanged: false,
        },
        memberDeltas: [{
          memberKind: "workUnit",
          memberId: "unit-1",
          standing: "stale",
          reasonRefs: ["PRIVATE_REASON_MUST_NOT_ENTER_AUDIT"],
          affectedResources: [{
            referenceKind: "task",
            referenceId: "TASK-1",
            revision: "version:5",
            projectId: "project-1",
            taskId: "TASK-1",
          }],
        }],
        changedResourceWarnings: [{
          reference: {
            referenceKind: "task",
            referenceId: "TASK-1",
            revision: "version:5",
            projectId: "project-1",
            taskId: "TASK-1",
          },
          currentRevision: "version:6",
          standing: "stale",
        }],
      },
    };
    const receipt = await service.prepare(input);
    assert.deepEqual(receipt.workingSetBinding, input.task.workingSet.binding);
    const audit = events.events[0].payload.workingSetAudit;
    assert.match(receipt.workingSetAuditHash, /^[a-f0-9]{64}$/u);
    assert.equal(audit.schemaVersion,
      "orchestra.task-working-set-receipt-audit.v1");
    assert.equal(audit.memberDeltas[0].standing, "stale");
    assert.equal(audit.changedResourceWarnings[0].currentRevision, "version:6");
    const serializedAudit = JSON.stringify(audit);
    assert.doesNotMatch(serializedAudit, /PRIVATE_/u);
    assert.doesNotMatch(serializedAudit, /nextAction|summary|label|reasonRefs/u);
  });
}
