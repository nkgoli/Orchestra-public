// Verifies Project Lead designation, replacement, recovery, and turn-admission rules.
import assert from "node:assert/strict";
import {
  ProjectLeadAuthorizationError,
  ProjectLeadService,
} from "../../../dist/application/index.js";
import {
  FakeProjectLeadContextReceipts,
  FakeProjectLeadEligibility,
  FakeProjectLeadStore,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
export async function verifyContract() {
  /** Supplies stable event identities so retries can be asserted exactly. */
  class SequentialIds {
    #next = 1;
    /** Return the next deterministic Lead event identifier. */
    nextId() {
      return `event:lead:${this.#next++}`;
    }
  }

  const humanAuthority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "user", id: "user:owner" },
    correlationId: "correlation:1",
    classification: ["internal"],
    permissions: ["projectLead:staff", "projectLead:dispatch"],
  };
  const firstAssignment = {
    logicalAgentId: "agent:lead-1",
    assignmentId: "assignment:lead-1",
    assignmentGeneration: 2,
    responsibilityAssignmentId: "responsibility:lead-1",
    responsibilityGeneration: 3,
    roleVersion: "role:pm:v1",
    grantGeneration: 4,
  };
  const secondAssignment = {
    ...firstAssignment,
    logicalAgentId: "agent:lead-2",
    assignmentId: "assignment:lead-2",
    responsibilityAssignmentId: "responsibility:lead-2",
    roleVersion: "role:pm:v2",
    grantGeneration: 5,
  };

  /** Build a Project Lead service with in-memory authority and receipt adapters. */
  function fixture() {
    const store = new FakeProjectLeadStore();
    const eligibility = new FakeProjectLeadEligibility();
    const contextReceipts = new FakeProjectLeadContextReceipts();
    eligibility.register(firstAssignment, {
      currentAttemptId: "attempt:lead-1",
    });
    eligibility.register(secondAssignment);
    return {
      store,
      eligibility,
      contextReceipts,
      service: new ProjectLeadService({
        store,
        eligibility,
        contextReceipts,
        clock: { now: () => "2026-07-26T01:00:00.000Z" },
        eventIds: new SequentialIds(),
      }),
    };
  }

  /** Create the generation-fenced command used for designation and replacement. */
  function candidateCommand(assignment, overrides = {}) {
    return {
      assignmentId: assignment.assignmentId,
      expectedAssignmentGeneration: assignment.assignmentGeneration,
      expectedResponsibilityGeneration:
        assignment.responsibilityGeneration,
      designationReasonRef: "decision:user-1",
      responsibilityCatalogVersion: "catalog:v1",
      scopeVersion: "scope:v1",
      policyVersion: "policy:v1",
      idempotencyKey: "lead-command-1",
      idempotencyFingerprint: "lead-command-1-fingerprint",
      expectedVersion: 0,
      expectedGeneration: 0,
      ...overrides,
    };
  }

  await assertContractCase("PM-101/102: absent binding is visible and designation is human-only", async () => {
    const { service } = fixture();
    assert.equal(
      (await service.attention(humanAuthority)).status,
      "needsProjectLead",
    );
    await assert.rejects(
      service.designate(candidateCommand(firstAssignment), {
        ...humanAuthority,
        actor: { kind: "agent", id: "agent:self" },
      }),
      ProjectLeadAuthorizationError,
    );
    const designated = await service.designate(
      candidateCommand(firstAssignment),
      humanAuthority,
    );
    assert.equal(designated.state.currentGeneration, 1);
    assert.equal(
      (await service.attention(humanAuthority)).status,
      "active",
    );
  });

  await assertContractCase("PM-108: exact retry after restart returns one committed binding", async () => {
    const { service, store, eligibility, contextReceipts } = fixture();
    const command = candidateCommand(firstAssignment);
    const first = await service.designate(command, humanAuthority);
    const restarted = new ProjectLeadService({
      store,
      eligibility,
      contextReceipts,
      clock: { now: () => "2026-07-26T01:02:00.000Z" },
      eventIds: new SequentialIds(),
    });
    const repeated = await restarted.designate(command, humanAuthority);
    assert.equal(first.append.status, "appended");
    assert.equal(repeated.append.status, "deduplicated");
    assert.equal(repeated.recovered, true);
    assert.equal(store.events.length, 1);
  });

  await assertContractCase("PM-108: active replacement atomically fences staffing and advances Lead", async () => {
    const { service, store } = fixture();
    await service.designate(
      candidateCommand(firstAssignment),
      humanAuthority,
    );
    store.registerStaffing({
      transitionId: "transition:lead-2",
      version: 6,
      predecessorAttemptId: "attempt:lead-1",
      sourceRoleVersion: firstAssignment.roleVersion,
      targetRoleVersion: secondAssignment.roleVersion,
    });
    const replaced = await service.replace(
      candidateCommand(secondAssignment, {
        idempotencyKey: "replace-1",
        idempotencyFingerprint: "replace-1-fingerprint",
        expectedVersion: 1,
        expectedGeneration: 1,
        staffingTransition: {
          id: "transition:lead-2",
          expectedVersion: 6,
        },
      }),
      humanAuthority,
    );
    const staffing = store.staffing("transition:lead-2");
    assert.equal(replaced.state.currentGeneration, 2);
    assert.equal(staffing.predecessorFenced, true);
    assert.equal(
      staffing.successorAttemptId,
      "transition:lead-2:successor:6",
    );
    assert.equal(
      replaced.state.bindings[1].currentAttemptId,
      staffing.successorAttemptId,
    );
  });

  await assertContractCase("PM-108: kill after atomic cutover recovers one successor and one binding", async () => {
    const { service, store } = fixture();
    await service.designate(
      candidateCommand(firstAssignment),
      humanAuthority,
    );
    store.registerStaffing({
      transitionId: "transition:lead-2",
      version: 6,
      predecessorAttemptId: "attempt:lead-1",
      sourceRoleVersion: firstAssignment.roleVersion,
      targetRoleVersion: secondAssignment.roleVersion,
    });
    const command = candidateCommand(secondAssignment, {
      idempotencyKey: "replace-1",
      idempotencyFingerprint: "replace-1-fingerprint",
      expectedVersion: 1,
      expectedGeneration: 1,
      staffingTransition: {
        id: "transition:lead-2",
        expectedVersion: 6,
      },
    });
    store.faultOnce("afterCommitBeforeAck");
    await assert.rejects(service.replace(command, humanAuthority));
    const recovered = await service.replace(command, humanAuthority);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.state.currentGeneration, 2);
    assert.equal(store.events.length, 2);
  });

  await assertContractCase("PM-108: kill before cutover changes neither staffing nor Lead binding", async () => {
    const { service, store } = fixture();
    await service.designate(
      candidateCommand(firstAssignment),
      humanAuthority,
    );
    store.registerStaffing({
      transitionId: "transition:lead-2",
      version: 6,
      predecessorAttemptId: "attempt:lead-1",
      sourceRoleVersion: firstAssignment.roleVersion,
      targetRoleVersion: secondAssignment.roleVersion,
    });
    const command = candidateCommand(secondAssignment, {
      idempotencyKey: "replace-1",
      idempotencyFingerprint: "replace-1-fingerprint",
      expectedVersion: 1,
      expectedGeneration: 1,
      staffingTransition: {
        id: "transition:lead-2",
        expectedVersion: 6,
      },
    });
    store.faultOnce("beforeCommit");
    await assert.rejects(service.replace(command, humanAuthority));
    assert.equal((await service.load(humanAuthority)).currentGeneration, 1);
    assert.equal(
      store.staffing("transition:lead-2").predecessorFenced,
      undefined,
    );
    const replaced = await service.replace(command, humanAuthority);
    assert.equal(replaced.state.currentGeneration, 2);
  });

  await assertContractCase("PM-102/108: turn admission requires the committed signed receipt", async () => {
    const { service, contextReceipts } = fixture();
    await service.designate(
      candidateCommand(firstAssignment),
      humanAuthority,
    );
    const turn = {
      bindingGeneration: 1,
      logicalAgentId: firstAssignment.logicalAgentId,
      assignmentId: firstAssignment.assignmentId,
      assignmentGeneration: firstAssignment.assignmentGeneration,
      responsibilityAssignmentId:
        firstAssignment.responsibilityAssignmentId,
      responsibilityGeneration:
        firstAssignment.responsibilityGeneration,
      grantGeneration: firstAssignment.grantGeneration,
      attemptId: "attempt:lead-1",
      contextReceiptId: "receipt:1",
      contextReceiptHash: "sha256:receipt",
    };
    assert.deepEqual(await service.admitTurn(turn, humanAuthority), {
      status: "refused",
      reason: "INVALID_CONTEXT_RECEIPT",
    });
    contextReceipts.admit(turn);
    assert.equal(
      (await service.admitTurn(turn, humanAuthority)).status,
      "admitted",
    );
  });
}
