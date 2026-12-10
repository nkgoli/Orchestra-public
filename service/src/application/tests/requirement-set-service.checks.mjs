/** Requirement Set lifecycle contracts over fake persistence, hashing and acceptance guards. */

import assert from "node:assert/strict";
import {
  RequirementSetAuthorizationError,
  RequirementSetNotFoundError,
  RequirementSetService,
} from "../../../dist/application/index.js";
import {
  FakeEventStore,
  FakeRequirementAcceptanceGuard,
  FakeRequirementHasher,
  FakeRequirementSetFactory,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify create/propose/accept reconstruction, restart replay, human acceptance authority and policy holds. */
export async function verifyContract() {
  /** Generate stable event identifiers for each service fixture. */
  class SequentialIds {
    #next = 1;
    /** Return the next event coordinate. */
    nextId() {
      return `event-${this.#next++}`;
    }
  }

  const authority = {
    tenantId: "tenant-1",
    projectId: "project-1",
    actor: { kind: "human", id: "user:owner" },
    correlationId: "correlation-1",
    classification: ["internal"],
    retentionPolicyId: "retention-1",
    permissions: ["requirementSet:write", "requirementSet:accept"],
  };

  /** Build Requirement Set service dependencies with an optional acceptance guard. */
  function dependencies(events = new FakeEventStore(), guard) {
    return {
      events,
      clock: { now: () => "2026-07-26T00:00:00.000Z" },
      eventIds: new SequentialIds(),
      hasher: new FakeRequirementHasher(),
      acceptanceGuard:
        guard ?? new FakeRequirementAcceptanceGuard(),
    };
  }

  /** Create one versioned Requirement Set command with configurable content. */
  function createCommand(content = new FakeRequirementSetFactory().content()) {
    return {
      requirementSetId: "requirements-1",
      versionId: "requirements-v1",
      content,
      contextReceiptId: "context-1",
      policyVersion: "policy-1",
      idempotencyKey: "create-1",
      idempotencyFingerprint: "create-1-fingerprint",
      expectedVersion: 0,
    };
  }

  /** Create a material impact record with explicit empty affected sets. */
  function impact() {
    return {
      id: "impact-1",
      asOf: "project-feed:2",
      materiality: "material",
      affectedPlanVersionIds: [],
      affectedPlanTaskIds: [],
      affectedWorkItemIds: [],
      affectedAttemptIds: [],
      affectedCheckIds: [],
      affectedEvidenceIds: [],
      scheduleEffects: [],
      budgetEffects: [],
      reworkRefs: [],
      riskRefs: [],
      approvalRefs: [],
      safeBoundaryHolds: [],
      unknownCategories: [],
    };
  }

  await assertContractCase("REQ-101/102: Requirement Set service persists and reconstructs lifecycle", async () => {
    const service = new RequirementSetService(dependencies());
    const created = await service.create(createCommand(), authority);
    const proposed = await service.propose(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        idempotencyKey: "propose-1",
        idempotencyFingerprint: "propose-1-fingerprint",
        expectedVersion: 1,
      },
      authority,
    );
    const preview = await service.previewAcceptance(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        expectedVersion: 2,
        impact: impact(),
        policyVersion: "policy-1",
        approvalVersion: "approval-1",
        reasonRef: "decision:user-1",
      },
      authority,
    );
    const accepted = await service.accept(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        impact: impact(),
        policyVersion: "policy-1",
        approvalVersion: "approval-1",
        reasonRef: "decision:user-1",
        expectedSemanticDiffHash: preview.semanticDiffHash,
        expectedImpactHash: preview.impact.impactHash,
        expectedActionHash: preview.actionHash,
        idempotencyKey: "accept-1",
        idempotencyFingerprint: "accept-1-fingerprint",
        expectedVersion: 2,
      },
      authority,
    );

    assert.equal(created.append.status, "appended");
    assert.equal(proposed.requestedState.version, 2);
    assert.equal(accepted.requestedState.acceptedHead.versionId, "requirements-v1");
    assert.deepEqual(
      await service.load("tenant-1", "requirements-1"),
      accepted.requestedState,
    );
  });

  await assertContractCase("REQ-102: retry after service restart returns the committed receipt", async () => {
    const events = new FakeEventStore();
    const command = createCommand();
    const first = await new RequirementSetService(dependencies(events)).create(
      command,
      authority,
    );
    const repeated = await new RequirementSetService(
      dependencies(events),
    ).create(command, authority);

    assert.equal(first.append.status, "appended");
    assert.equal(repeated.append.status, "deduplicated");
    assert.equal(events.events.length, 1);
  });

  await assertContractCase("REQ-101/102/UI-106/NFR-REL-001: a captured Requirement Set review remains coherent while live acceptance and policy checks stay current", async () => {
    const events = new FakeEventStore();
    const guard = new FakeRequirementAcceptanceGuard();
    const service = new RequirementSetService(dependencies(events, guard));
    await service.create(createCommand(), authority);
    const proposed = await service.propose({ requirementSetId: "requirements-1", versionId: "requirements-v1",
      expectedVersion: 1, idempotencyKey: "propose-1", idempotencyFingerprint: "propose-1-fingerprint" }, authority);
    const snapshot = structuredClone(proposed.requestedState);
    const command = { requirementSetId: "requirements-1", versionId: "requirements-v1", expectedVersion: 2,
      impact: impact(), policyVersion: "policy-1", approvalVersion: "approval-1", reasonRef: "decision:user-1" };
    const before = await service.previewAcceptance(command, authority);
    // Withdrawal commits after the view captured the proposed version, before it calculates the review.
    await service.withdraw({ requirementSetId: "requirements-1", versionId: "requirements-v1", expectedVersion: 2,
      reasonRef: "reason:withdraw", idempotencyKey: "withdraw-1", idempotencyFingerprint: "withdraw-1-fingerprint" }, authority);
    const load = events.loadAggregate.bind(events);
    let liveReads = 0;
    events.loadAggregate = async input => { liveReads += 1; return load(input); };
    const input = { state: snapshot, command };
    assert.deepEqual(await service.previewSnapshotAcceptance(input, authority), before,
      "diff, impact and actor-bound hashes belong to one captured state");
    assert.equal(liveReads, 0, "presentation never mixes the captured version with the live Requirement Set head");
    assert.deepEqual(snapshot, proposed.requestedState);
    await assert.rejects(service.previewAcceptance(command, authority), /Requirement Set version conflict/u);
    const refused = await service.accept({ ...command, expectedSemanticDiffHash: before.semanticDiffHash,
      expectedImpactHash: before.impact.impactHash, expectedActionHash: before.actionHash,
      idempotencyKey: "stale-accept", idempotencyFingerprint: before.actionHash }, authority);
    assert.equal(refused.append.status, "versionConflict", "an old review cannot accept a withdrawn requirement version");
    assert.equal((await service.load("tenant-1", "requirements-1")).acceptedHead, undefined);

    for (const denied of [{ ...authority, actor: { kind: "agent", id: "agent:lead" } }, { ...authority, permissions: [] }]) {
      await assert.rejects(service.previewSnapshotAcceptance(input, denied), RequirementSetAuthorizationError);
    }
    for (const foreign of [{ ...authority, tenantId: "tenant-2" }, { ...authority, projectId: "project-2" }]) {
      await assert.rejects(service.previewSnapshotAcceptance(input, foreign), RequirementSetNotFoundError);
    }
    await assert.rejects(service.previewSnapshotAcceptance({ state: snapshot, command: { ...command, requirementSetId: "requirements-2" } }, authority),
      RequirementSetNotFoundError);
    await assert.rejects(service.previewSnapshotAcceptance({ state: snapshot, command: { ...command, expectedVersion: 3 } }, authority),
      /snapshot version conflict/u);
    let policyChecks = 0;
    guard.evaluate = async value => {
      policyChecks += 1;
      assert.equal(value.tenantId, authority.tenantId);
      assert.equal(value.projectId, authority.projectId);
      assert.deepEqual(value.version, snapshot.versions[0]);
      return { missingRequiredSourceKeys: [], invalidCriterionKeys: [], policyHold: true,
        requiredApprovalsSatisfied: false, unknownImpactBlocks: true };
    };
    const held = await service.previewSnapshotAcceptance(input, authority);
    assert.deepEqual([held.policyHold, held.requiredApprovalsSatisfied, held.unknownImpactBlocks], [true, false, true],
      "cached project facts never cache policy or approval authority");
    assert.equal(held.actionHash, before.actionHash);
    assert.equal(policyChecks, 1);
  });

  await assertContractCase("REQ-104: acceptance requires explicit human authority", async () => {
    const service = new RequirementSetService(dependencies());
    await service.create(createCommand(), authority);
    await service.propose(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        idempotencyKey: "propose-1",
        idempotencyFingerprint: "propose-1-fingerprint",
        expectedVersion: 1,
      },
      authority,
    );
    await assert.rejects(
      service.previewAcceptance(
        {
          requirementSetId: "requirements-1",
          versionId: "requirements-v1",
          expectedVersion: 2,
          impact: impact(),
          policyVersion: "policy-1",
          approvalVersion: "approval-1",
          reasonRef: "decision:agent-1",
        },
        {
          ...authority,
          actor: { kind: "agent", id: "agent:lead" },
        },
      ),
      RequirementSetAuthorizationError,
    );
  });

  await assertContractCase("REQ-104/105: policy guard and action hashes fail closed", async () => {
    const service = new RequirementSetService(
      dependencies(
        new FakeEventStore(),
        new FakeRequirementAcceptanceGuard({ policyHold: true }),
      ),
    );
    await service.create(createCommand(), authority);
    await service.propose(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        idempotencyKey: "propose-1",
        idempotencyFingerprint: "propose-1-fingerprint",
        expectedVersion: 1,
      },
      authority,
    );
    const preview = await service.previewAcceptance(
      {
        requirementSetId: "requirements-1",
        versionId: "requirements-v1",
        expectedVersion: 2,
        impact: impact(),
        policyVersion: "policy-1",
        approvalVersion: "approval-1",
        reasonRef: "decision:user-1",
      },
      authority,
    );
    await assert.rejects(
      service.accept(
        {
          requirementSetId: "requirements-1",
          versionId: "requirements-v1",
          impact: impact(),
          policyVersion: "policy-1",
          approvalVersion: "approval-1",
          reasonRef: "decision:user-1",
          expectedSemanticDiffHash: preview.semanticDiffHash,
          expectedImpactHash: preview.impact.impactHash,
          expectedActionHash: preview.actionHash,
          idempotencyKey: "accept-1",
          idempotencyFingerprint: "accept-1-fingerprint",
          expectedVersion: 2,
        },
        authority,
      ),
      /policy-held/,
    );
  });
}
