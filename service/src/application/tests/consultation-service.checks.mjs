/** Consultation aggregate contracts over a fake append-only event store. */

import assert from "node:assert/strict";
import { ConsultationService } from "../../../dist/application/index.js";
import { createConsultationSpecification } from "../../../dist/domain/index.js";
import { FakeEventStore } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact participant responses and restrict runtime-failure recording to service supervisor authority. */
export async function verifyContract() {

  /** Create and validate a one-participant independent consultation specification. */
  function specification() {
    const decision = createConsultationSpecification({
      consultationId: "consultation:1",
      projectId: "project:1",
      purpose: "improve requirements",
      question: "What material risks should change the draft?",
      requirementSetVersionId: "requirement-version:1",
      templateKind: "managerAuthored",
      requiredPerspectives: ["architecture"],
      participants: [{
        logicalAgentId: "agent:c1",
        assignmentId: "project-consultant:agent:c1",
        assignmentGeneration: 1,
        responsibilityGeneration: 1,
        perspectives: ["architecture"],
      }],
      evidenceRequirements: ["stable evidence refs"],
      outputSchemaId: "schema:consultation:v1",
      evidenceSchemaId: "schema:evidence:v1",
      bounds: {
        maxParticipants: 1,
        maxRounds: 1,
        maxTokens: 4000,
        maxCostMinor: 100,
        maxWallTimeMs: 60_000,
      },
      policyBounds: {
        maxParticipants: 8,
        maxRounds: 3,
        maxTokens: 250_000,
        maxCostMinor: 1_000_000,
        maxWallTimeMs: 1_200_000,
      },
      stopCondition: "One independent response is returned.",
      independentCommitRequired: true,
      createdAt: "2026-08-13T20:00:00.000Z",
    });
    assert.equal(decision.status, "ready");
    return decision.specification;
  }

  /** Build consultation authority for the selected agent and permission. */
  function authority(agentId, permission) {
    return {
      tenantId: "tenant:1",
      projectId: "project:1",
      actor: { kind: "agent", id: agentId, agentAttemptId: `attempt:${agentId}`, executorId: "executor:1" },
      correlationId: "correlation:1",
      classification: ["internal"],
      permissions: [permission],
    };
  }

  /** Build the dedicated service authority allowed to record runtime failure. */
  function supervisorAuthority() {
    return {
      tenantId: "tenant:1",
      projectId: "project:1",
      actor: { kind: "service", id: "orchestra-consultation-supervisor" },
      correlationId: "correlation:1",
      classification: ["internal"],
      permissions: ["consultation:supervise"],
    };
  }

  await assertContractCase("PM-103/123: consultation commands persist exact participant responses", async () => {
    let instant = "2026-08-13T20:00:00.000Z";
    const clock = { now: () => instant };
    let eventId = 0;
    const service = new ConsultationService({
      events: new FakeEventStore(),
      clock,
      eventIds: { nextId: () => `event:${++eventId}` },
    });
    const created = await service.create({
      consultationId: "consultation:1",
      expectedVersion: 0,
      sourceMessageId: "message:1",
      contextReceiptId: "context-receipt:1",
      specification: specification(),
      idempotencyKey: "consultation:create:1",
      idempotencyFingerprint: "fingerprint:create:1",
    }, authority("agent:manager", "consultation:write"));
    assert.deepEqual(
      created.specification.participants.map(({ logicalAgentId }) => logicalAgentId),
      ["agent:c1"],
    );
    instant = "2026-08-13T20:00:01.000Z";
    const completed = await service.recordResponse({
      consultationId: created.id,
      expectedVersion: created.version,
      response: {
        responseId: "response:1",
        participantId: "agent:c1",
        round: 1,
        recommendation: "Keep the service boundary explicit.",
        findings: [{ key: "finding:1", statement: "The boundary prevents hidden authority.", evidenceRefs: ["ADR-078"] }],
        risks: [],
        openQuestions: [],
        completedAt: clock.now(),
      },
      idempotencyKey: "consultation:response:1",
      idempotencyFingerprint: "fingerprint:response:1",
    }, authority("agent:c1", "consultation:respond"));
    assert.equal(completed.status, "completed");
    assert.equal((await service.read("tenant:1", created.id)).responses[0].participantId, "agent:c1");
  });

  await assertContractCase("PM-123: only the service supervisor can record a participant runtime failure", async () => {
    const service = new ConsultationService({
      events: new FakeEventStore(),
      clock: { now: () => "2026-08-13T20:00:00.000Z" },
      eventIds: { nextId: () => "event:1" },
    });
    const created = await service.create({
      consultationId: "consultation:1",
      expectedVersion: 0,
      sourceMessageId: "message:1",
      contextReceiptId: "context-receipt:1",
      specification: specification(),
      idempotencyKey: "consultation:create:1",
      idempotencyFingerprint: "fingerprint:create:1",
    }, authority("agent:manager", "consultation:write"));
    const command = {
      consultationId: created.id,
      expectedVersion: created.version,
      failure: { participantId: "agent:c1", reasonCode: "FAILED", failedAt: "2026-08-13T20:01:00.000Z" },
      idempotencyKey: "consultation:failure:1",
      idempotencyFingerprint: "fingerprint:failure:1",
    };
    await assert.rejects(
      () => service.recordFailure(command, authority("agent:c2", "consultation:supervise")),
      /CONSULTATION_SUPERVISOR_AUTHORITY_INVALID/u,
    );
    const failed = await service.recordFailure(command, supervisorAuthority());
    assert.equal(failed.status, "needsDecision");
  });
}
