// Verifies Work Item authority, lifecycle concurrency, evidence, and resolution replay.
import assert from "node:assert/strict";
import {
  WorkItemAuthorizationError,
  WorkItemService,
} from "../../../dist/application/index.js";
import {
  FakeEventStore,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Run Work Item command and persistence contracts with deterministic adapters. */
export async function verifyContract() {
  /** Produces stable event identities for initial and restarted services. */
  class SequentialIds {
    #prefix;
    #next = 1;

    /** Scope generated identifiers to one service lifetime. */
    constructor(prefix) {
      this.#prefix = prefix;
    }

    /** Return the next identifier in the scoped sequence. */
    nextId() {
      return `${this.#prefix}-${this.#next++}`;
    }
  }

  const authority = {
    tenantId: "tenant-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    aclSnapshotId: "acl-1",
    retentionPolicyId: "retention-1",
    actor: { kind: "agent", id: "agent-1" },
    correlationId: "correlation-1",
    classification: ["internal"],
    permissions: ["workItem:write"],
  };

  /** Build a service whose relationship checks authorize only the requested project. */
  function fixture() {
    const events = new FakeEventStore();
    return {
      events,
      service: new WorkItemService({
        events,
        clock: { now: () => "2026-01-01T00:00:00.000Z" },
        eventIds: new SequentialIds("event"),
        relationshipAuthorizer: {

          /** Authorize the relationship without adding existing hard edges. */
          async authorize(input) {
            return {
              status: "authorized",
              targetTenantId: input.tenantId,
              targetProjectId: input.projectId,
              activeHardEdges: [],
            };
          },
        },
      }),
    };
  }

  /** Create the canonical implementation Task used by each case. */
  async function create(service) {
    return service.create(
      {
        idempotencyKey: "create-1",
        idempotencyFingerprint: "create-fingerprint",
        expectedVersion: 0,
        input: {
          id: "work-item-1",
          key: "TASK-1:implementation",
          titleRef: "title-1",
          descriptionRef: "description-1",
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
            taskId: "task-1",
            taskHash: "sha256:task",
            templateVersion: "manager-authored-hierarchy-v2",
            requirementSetId: "requirements-1",
            requirementSetVersionId: "requirements-v1",
            requirementSetOrdinal: 1,
            requirementSetContentHash: "sha256:requirements-v1",
            requirementKeys: ["REQ-101"],
            acceptanceCriterionKeys: ["criterion-1"],
          },
        },
      },
      authority,
    );
  }

  await assertContractCase("AC-WORK-003: concurrent claims produce one assignment generation", async () => {
    const { events, service } = fixture();
    await create(service);
    await service.ready(
      {
        idempotencyKey: "ready-1",
        idempotencyFingerprint: "ready-fingerprint",
        expectedVersion: 1,
        workItemId: "work-item-1",
      },
      authority,
    );
    const first = await service.claim(
      {
        idempotencyKey: "claim-1",
        idempotencyFingerprint: "claim-1-fingerprint",
        expectedVersion: 2,
        workItemId: "work-item-1",
        responsibilityAssignmentId: "responsibility-1",
      },
      authority,
    );
    const second = await service.claim(
      {
        idempotencyKey: "claim-2",
        idempotencyFingerprint: "claim-2-fingerprint",
        expectedVersion: 2,
        workItemId: "work-item-1",
        responsibilityAssignmentId: "responsibility-2",
      },
      { ...authority, actor: { kind: "agent", id: "agent-2" } },
    );
    assert.equal(first.append.status, "appended");
    assert.deepEqual(second.append, {
      status: "versionConflict",
      expectedVersion: 2,
      actualVersion: 3,
    });
    assert.equal(events.events.length, 3);
    assert.equal(first.requestedState.assignmentGeneration, 1);
  });
  await assertContractCase("PM-123: only assignment-authorized managers can direct work to a consultant", async () => {
    const { service } = fixture();
    await create(service);
    await service.ready(
      {
        idempotencyKey: "ready-for-assignment",
        idempotencyFingerprint: "ready-for-assignment",
        expectedVersion: 1,
        workItemId: "work-item-1",
      },
      authority,
    );
    const manager = {
      ...authority,
      actor: { kind: "agent", id: "agent-maya" },
      permissions: ["workItem:write", "workItem:assign"],
    };
    const assigned = await service.assign(
      {
        idempotencyKey: "assign-eli",
        idempotencyFingerprint: "assign-eli",
        expectedVersion: 2,
        workItemId: "work-item-1",
        targetOwner: { kind: "agent", id: "agent-eli" },
        responsibilityAssignmentId: "staffing-eli-1",
      },
      manager,
    );
    assert.equal(assigned.append.status, "appended");
    assert.equal(assigned.append.event.actor.id, "agent-maya");
    assert.equal(
      assigned.requestedState.assignments.at(-1).owner.id,
      "agent-eli",
    );
    assert.throws(
      () => service.handover(
        {
          idempotencyKey: "handover-without-permission",
          idempotencyFingerprint: "handover-without-permission",
          expectedVersion: 3,
          workItemId: "work-item-1",
          targetOwner: { kind: "agent", id: "agent-sam" },
          responsibilityAssignmentId: "staffing-sam-1",
        },
        authority,
      ),
      WorkItemAuthorizationError,
    );
  });

  await assertContractCase("PM-125: Project Lead may explicitly accept and close active consultant work", async () => {
    const { service } = fixture();
    await create(service);
    await service.ready(
      {
        idempotencyKey: "ready-for-lead-close",
        idempotencyFingerprint: "ready-for-lead-close",
        expectedVersion: 1,
        workItemId: "work-item-1",
      },
      authority,
    );
    const claimed = await service.claim(
      {
        idempotencyKey: "claim-for-lead-close",
        idempotencyFingerprint: "claim-for-lead-close",
        expectedVersion: 2,
        workItemId: "work-item-1",
        responsibilityAssignmentId: "responsibility-lead-close",
      },
      authority,
    );
    const started = await service.start(
      {
        idempotencyKey: "start-for-lead-close",
        idempotencyFingerprint: "start-for-lead-close",
        expectedVersion: claimed.requestedState.version,
        workItemId: "work-item-1",
        assignmentGeneration: claimed.requestedState.assignmentGeneration,
      },
      authority,
    );
    const projectLead = {
      ...authority,
      actor: { kind: "agent", id: "agent-maya" },
      permissions: ["workItem:write", "workItem:projectLeadClose"],
    };

    await assert.rejects(
      service.close(
        {
          idempotencyKey: "ordinary-close-active",
          idempotencyFingerprint: "ordinary-close-active",
          expectedVersion: started.requestedState.version,
          workItemId: "work-item-1",
          downstreamAcknowledged: true,
        },
        projectLead,
      ),
      /expected RESOLVED, actual IN_PROGRESS/u,
    );
    const closed = await service.projectLeadClose(
      {
        idempotencyKey: "lead-close-active",
        idempotencyFingerprint: "lead-close-active",
        expectedVersion: started.requestedState.version,
        workItemId: "work-item-1",
        downstreamAcknowledged: true,
        reasonRef: "manager:accepted-after-review",
      },
      projectLead,
    );

    assert.equal(closed.requestedState.lifecycle, "CLOSED");
    assert.equal(closed.requestedState.resolutions.at(-1).verifiedBy.id, "agent-maya");
    assert.equal(
      closed.requestedState.resolutions.at(-1).policyDecisionId,
      "project-lead-explicit-acceptance-v1",
    );
    assert.deepEqual(closed.requestedState.checks, []);
    assert.deepEqual(closed.requestedState.evidence, []);
    await assert.rejects(

      async () => service.projectLeadClose(
        {
          idempotencyKey: "lead-close-forbidden",
          idempotencyFingerprint: "lead-close-forbidden",
          expectedVersion: closed.requestedState.version,
          workItemId: "work-item-1",
          downstreamAcknowledged: true,
          reasonRef: "manager:forbidden",
        },
        authority,
      ),
      WorkItemAuthorizationError,
    );
  });

  await assertContractCase("P6-49/PM-125: Project Lead closes a reconciled cancelled Task with WONT_DO comments", async () => {
    const { service } = fixture();
    await create(service);
    const cancelled = await service.cancel(
      {
        idempotencyKey: "cancel-before-settlement",
        idempotencyFingerprint: "cancel-before-settlement",
        expectedVersion: 1,
        workItemId: "work-item-1",
        effectsReconciled: true,
      },
      authority,
    );
    const projectLead = {
      ...authority,
      actor: { kind: "agent", id: "agent-maya" },
      permissions: ["workItem:write", "workItem:projectLeadClose"],
    };
    const settled = await service.projectLeadClose(
      {
        idempotencyKey: "settle-cancelled-task",
        idempotencyFingerprint: "settle-cancelled-task",
        expectedVersion: cancelled.requestedState.version,
        workItemId: "work-item-1",
        downstreamAcknowledged: true,
        reasonRef: "manager:cancelled attempt replaced by successful recovery",
      },
      projectLead,
    );

    assert.equal(cancelled.requestedState.lifecycle, "CANCELLED");
    assert.equal(settled.requestedState.lifecycle, "CLOSED");
    assert.equal(settled.requestedState.resolutions.at(-1).code, "WONT_DO");
    assert.equal(
      settled.requestedState.resolutions.at(-1).policyDecisionId,
      "project-lead-cancellation-settlement-v1",
    );
    assert.equal(
      settled.requestedState.resolutions.at(-1).summaryRef,
      "manager:cancelled attempt replaced by successful recovery",
    );
  });

  await assertContractCase("FR-WORK-012: server authority derives tenant, project, owner, and time", async () => {
    const { service } = fixture();
    const created = await create(service);
    assert.equal(created.requestedState.tenantId, authority.tenantId);
    assert.equal(created.requestedState.projectId, authority.projectId);
  });

  await assertContractCase("NFR-SEC-001: commands deny by default without disclosing Work Item metadata", async () => {
    const { service } = fixture();
    await create(service);
    for (const workItemId of ["work-item-1", "protected-or-missing"]) {
      await assert.rejects(
        service.ready(
          {
            idempotencyKey: `denied-${workItemId}`,
            idempotencyFingerprint: "denied-fingerprint",
            expectedVersion: 1,
            workItemId,
          },
          { ...authority, permissions: [] },
        ),
        (error) =>
          error instanceof WorkItemAuthorizationError &&
          error.message === "forbidden",
      );
    }
  });

  await assertContractCase("NFR-SEC-001/STAFF-111: check waiver requires dedicated authority", async () => {
    const { events, service } = fixture();
    await create(service);
    await service.defineCheck(
      {
        idempotencyKey: "check-waiver",
        idempotencyFingerprint: "check-waiver-fingerprint",
        expectedVersion: 1,
        workItemId: "work-item-1",
        check: {
          id: "check-waiver-tests",
          key: "waiver-tests",
          phase: "done",
          required: true,
          verifierKind: "independent_agent",
          verifierRef: "agent-verifier",
          evidenceSchemaId: "urn:test:evidence:v1",
          subjectKind: "commit",
          subjectHash: `sha256:${"a".repeat(64)}`,
          actionHash: `sha256:${"b".repeat(64)}`,
          environmentFingerprint: `sha256:${"c".repeat(64)}`,
          verifierPolicyVersion: "verifier-policy-v1",
        },
      },
      authority,
    );
    const command = {
      idempotencyKey: "waiver-1",
      idempotencyFingerprint: "waiver-1-fingerprint",
      expectedVersion: 2,
      workItemId: "work-item-1",
      checkKey: "waiver-tests",
      expectedCheckVersion: 1,
      waiver: {
        approvalId: "approval-1",
        actionHash: "sha256:waive-tests",
        actor: { kind: "agent", id: "untrusted-client-actor" },
        reasonRef: "reason-1",
        expiresAt: "2026-01-02T00:00:00.000Z",
      },
      expectedActionHash: "sha256:waive-tests",
    };

    assert.throws(
      () => service.waiveCheck(command, authority),
      (error) =>
        error instanceof WorkItemAuthorizationError &&
        error.message === "check waiver forbidden",
    );
    assert.equal(events.events.length, 2);

    const approver = {
      ...authority,
      actor: { kind: "user", id: "waiver-approver-1" },
      permissions: ["workItem:write", "workItem:waiveCheck"],
    };
    const waived = await service.waiveCheck(command, approver);
    assert.equal(waived.append.status, "appended");
    assert.deepEqual(
      waived.requestedState.checks.at(-1).waiver.actor,
      approver.actor,
    );
  });

  await assertContractCase("NFR-SEC-001: relationship authorization is server-derived and fails before mutation", async () => {
    const events = new FakeEventStore();
    const service = new WorkItemService({
      events,
      clock: { now: () => "2026-01-01T00:00:00.000Z" },
      eventIds: new SequentialIds("event"),
      relationshipAuthorizer: {

        /** Deny before a relationship mutation can append. */
        async authorize() {
          return { status: "denied" };
        },
      },
    });
    await create(service);
    await assert.rejects(
      service.link(
        {
          idempotencyKey: "link-1",
          idempotencyFingerprint: "link-fingerprint",
          expectedVersion: 1,
          workItemId: "work-item-1",
          relationship: {
            kind: "depends_on",
            sourceId: "work-item-1",
            targetId: "protected-work-item",
            hard: true,
          },
        },
        authority,
      ),
      (error) =>
        error instanceof WorkItemAuthorizationError &&
        error.message === "forbidden",
    );
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("NFR-REL-001/SEC-001: evidence commit survives redelivery and uses server authority", async () => {
    const { events, service } = fixture();
    await create(service);
    await service.defineCheck(
      {
        idempotencyKey: "check-1",
        idempotencyFingerprint: "check-fingerprint",
        expectedVersion: 1,
        workItemId: "work-item-1",
        check: {
          id: "check-tests",
          key: "tests",
          phase: "done",
          required: true,
          verifierKind: "independent_agent",
          verifierRef: authority.actor.id,
          evidenceSchemaId: "urn:test:evidence:v1",
          subjectKind: "commit",
          subjectHash: `sha256:${"a".repeat(64)}`,
          actionHash: `sha256:${"b".repeat(64)}`,
          environmentFingerprint: `sha256:${"c".repeat(64)}`,
          verifierPolicyVersion: "verifier-policy-v1",
        },
      },
      authority,
    );
    const command = {
      idempotencyKey: "evidence-1",
      idempotencyFingerprint: "evidence-fingerprint",
      expectedVersion: 2,
      workItemId: "work-item-1",
      expectedCheckVersion: 1,
      evidence: {
        id: "evidence-1",
        schemaId: "urn:test:evidence:v1",
        contentHash: `sha256:${"d".repeat(64)}`,
        checkKey: "tests",
        checkVersion: 1,
        subjectKind: "commit",
        subjectHash: `sha256:${"a".repeat(64)}`,
        actionHash: `sha256:${"b".repeat(64)}`,
        toolId: "test-runner",
        toolVersion: "1.0.0",
        environmentFingerprint: `sha256:${"c".repeat(64)}`,
        effectiveIsolation: "container_strong",
        producer: { kind: "runner", id: "runner-1" },
        agentAttemptId: "attempt-1",
        executorId: "executor-1",
        fence: 1,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        outcome: "passed",
        logArtifactRefs: ["artifact-log-1"],
        causalCommandId: "command-1",
        policyDecisionId: "policy-1",
        quarantined: false,
      },
    };
    const first = await service.submitEvidence(command, authority);
    const restartedService = new WorkItemService({
      events,
      clock: { now: () => "2026-01-01T00:02:00.000Z" },
      eventIds: new SequentialIds("restart-event"),
      relationshipAuthorizer: {

        /** Recreate the normal relationship authorization after restart. */
        async authorize(input) {
          return {
            status: "authorized",
            targetTenantId: input.tenantId,
            targetProjectId: input.projectId,
            activeHardEdges: [],
          };
        },
      },
    });
    const repeated = await restartedService.submitEvidence(command, authority);

    assert.equal(first.append.status, "appended");
    assert.equal(repeated.append.status, "deduplicated");
    assert.equal(events.events.length, 3);
    assert.equal(repeated.requestedState.evidence[0].tenantId, authority.tenantId);
    assert.deepEqual(
      repeated.requestedState.evidence[0].classification,
      authority.classification,
    );
    assert.equal(repeated.requestedState.evidence[0].verifier.id, authority.actor.id);
  });

  await assertContractCase("NFR-REL-001: resolution survives post-commit/pre-ack restart without duplication", async () => {
    const { events, service } = fixture();
    const verifierAuthority = {
      ...authority,
      actor: { kind: "agent", id: "agent-verifier" },
    };
    await create(service);
    await service.ready(
      {
        idempotencyKey: "ready-resolve",
        idempotencyFingerprint: "ready-resolve-fingerprint",
        expectedVersion: 1,
        workItemId: "work-item-1",
      },
      authority,
    );
    await service.claim(
      {
        idempotencyKey: "claim-resolve",
        idempotencyFingerprint: "claim-resolve-fingerprint",
        expectedVersion: 2,
        workItemId: "work-item-1",
        responsibilityAssignmentId: "responsibility-1",
      },
      authority,
    );
    await service.start(
      {
        idempotencyKey: "start-resolve",
        idempotencyFingerprint: "start-resolve-fingerprint",
        expectedVersion: 3,
        workItemId: "work-item-1",
        assignmentGeneration: 1,
      },
      authority,
    );
    await service.defineCheck(
      {
        idempotencyKey: "check-resolve",
        idempotencyFingerprint: "check-resolve-fingerprint",
        expectedVersion: 4,
        workItemId: "work-item-1",
        check: {
          id: "check-tests",
          key: "tests",
          phase: "done",
          required: true,
          verifierKind: "independent_agent",
          verifierRef: verifierAuthority.actor.id,
          evidenceSchemaId: "urn:test:evidence:v1",
          subjectKind: "commit",
          subjectHash: `sha256:${"a".repeat(64)}`,
          actionHash: `sha256:${"b".repeat(64)}`,
          environmentFingerprint: `sha256:${"c".repeat(64)}`,
          verifierPolicyVersion: "verifier-policy-v1",
        },
      },
      authority,
    );
    await service.submitEvidence(
      {
        idempotencyKey: "evidence-resolve",
        idempotencyFingerprint: "evidence-resolve-fingerprint",
        expectedVersion: 5,
        workItemId: "work-item-1",
        expectedCheckVersion: 1,
        evidence: {
          id: "evidence-resolve",
          schemaId: "urn:test:evidence:v1",
          contentHash: `sha256:${"d".repeat(64)}`,
          checkKey: "tests",
          checkVersion: 1,
          subjectKind: "commit",
          subjectHash: `sha256:${"a".repeat(64)}`,
          actionHash: `sha256:${"b".repeat(64)}`,
          toolId: "test-runner",
          toolVersion: "1.0.0",
          environmentFingerprint: `sha256:${"c".repeat(64)}`,
          effectiveIsolation: "container_strong",
          producer: { kind: "runner", id: "runner-1" },
          agentAttemptId: "attempt-1",
          executorId: "executor-1",
          fence: 1,
          startedAt: "2026-01-01T00:00:00.000Z",
          completedAt: "2026-01-01T00:01:00.000Z",
          outcome: "passed",
          logArtifactRefs: ["artifact-log-1"],
          causalCommandId: "command-1",
          policyDecisionId: "policy-1",
          quarantined: false,
        },
      },
      verifierAuthority,
    );
    await service.requestReview(
      {
        idempotencyKey: "review-resolve",
        idempotencyFingerprint: "review-resolve-fingerprint",
        expectedVersion: 6,
        workItemId: "work-item-1",
      },
      authority,
    );
    await service.proposeResolution(
      {
        idempotencyKey: "propose-resolve",
        idempotencyFingerprint: "propose-resolve-fingerprint",
        expectedVersion: 7,
        workItemId: "work-item-1",
        code: "COMPLETED",
        summaryRef: "summary-1",
        evidenceIds: ["evidence-resolve"],
      },
      authority,
    );
    const command = {
      idempotencyKey: "verify-resolve",
      idempotencyFingerprint: "verify-resolve-fingerprint",
      expectedVersion: 8,
      workItemId: "work-item-1",
      policyDecisionId: "policy-verify-1",
      gate: {
        dependenciesSatisfied: true,
        requiredChildrenSatisfied: true,
        unresolvedSideEffects: false,
        policyHold: false,
      },
    };
    const first = await service.verifyResolution(command, verifierAuthority);
    const restartedService = new WorkItemService({
      events,
      clock: { now: () => "2026-01-01T00:03:00.000Z" },
      eventIds: new SequentialIds("restart-resolution"),
      relationshipAuthorizer: {

        /** Relationship checks are unused while replaying the resolution command. */
        async authorize() {
          return { status: "denied" };
        },
      },
    });
    const repeated = await restartedService.verifyResolution(
      command,
      verifierAuthority,
    );

    assert.equal(first.append.status, "appended");
    assert.equal(repeated.append.status, "deduplicated");
    assert.equal(repeated.requestedState.lifecycle, "RESOLVED");
    assert.equal(repeated.requestedState.resolutions.length, 1);
    assert.equal(events.events.length, 9);
  });
}
