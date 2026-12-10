/** Checks exact consultation participants settle each round while preserving independent responses and dissent. */

import assert from "node:assert/strict";
import {
  createConsultationRun,
  recordConsultationFailure,
  recordConsultationResponse,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verifies complete and failed rounds, bounded Planning Studio advancement, and rejection of stale-round responses. */
export async function verifyContract() {

  /** Creates a bounded two-participant consultation with explicit perspectives and assignment generations. */
  function specification() {
    return {
      consultationId: "consultation:1",
      projectId: "project:1",
      purpose: "discover constraints",
      requirementSetVersionId: "requirement-version:1",
      templateKind: "managerAuthored",
      question: "What constraints materially affect the proposed outcome?",
      requiredPerspectives: ["architecture", "experience"],
      participants: [
        {
          logicalAgentId: "agent:c1",
          assignmentId: "project-consultant:agent:c1",
          assignmentGeneration: 2,
          responsibilityGeneration: 2,
          perspectives: ["architecture"],
        },
        {
          logicalAgentId: "agent:c2",
          assignmentId: "project-consultant:agent:c2",
          assignmentGeneration: 2,
          responsibilityGeneration: 2,
          perspectives: ["experience"],
        },
      ],
      evidenceRequirements: ["stable evidence references"],
      outputSchemaId: "schema:consultation-output:v1",
      evidenceSchemaId: "schema:evidence:v1",
      bounds: {
        maxParticipants: 2,
        maxRounds: 1,
        maxTokens: 4000,
        maxCostMinor: 100,
        maxWallTimeMs: 60_000,
      },
      stopCondition: "Each participant submits one independent response.",
      independentCommitRequired: true,
      createdAt: "2026-08-13T20:00:00.000Z",
    };
  }

  /** Creates the initial consultation state from fixed source and context receipt coordinates. */
  function create() {
    return createConsultationRun({
      id: "consultation:1",
      tenantId: "tenant:1",
      projectId: "project:1",
      sourceMessageId: "message:1",
      contextReceiptId: "context-receipt:1",
      specification: specification(),
      createdAt: "2026-08-13T20:00:00.000Z",
    }).state;
  }

  await assertContractCase("PM-103/106: exact independent responses complete and retain dissent", () => {
    const first = recordConsultationResponse(create(), {
      responseId: "response:1",
      participantId: "agent:c1",
      round: 1,
      recommendation: "Prefer a service boundary.",
      findings: [{ key: "finding:1", statement: "Isolation is required.", evidenceRefs: ["evidence:1"] }],
      risks: [],
      openQuestions: [],
      completedAt: "2026-08-13T20:01:00.000Z",
    }).state;
    assert.equal(first.status, "active");
    const completed = recordConsultationResponse(first, {
      responseId: "response:2",
      participantId: "agent:c2",
      round: 1,
      recommendation: "Keep the interaction compact.",
      findings: [],
      risks: [],
      openQuestions: [],
      dissent: {
        position: "Do not expose implementation terminology.",
        rationale: "It increases user burden.",
        evidenceRefs: ["evidence:2"],
      },
      completedAt: "2026-08-13T20:02:00.000Z",
    }).state;
    assert.equal(completed.status, "completed");
    assert.equal(completed.responses[1].dissent?.position, "Do not expose implementation terminology.");
  });

  await assertContractCase("PM-103: a failed participant settles only after every parallel turn returns", () => {
    const failed = recordConsultationFailure(create(), {
      participantId: "agent:c1",
      reasonCode: "CONSULTATION_RUNTIME_UNAVAILABLE",
      failedAt: "2026-08-13T20:01:00.000Z",
    }).state;
    assert.equal(failed.status, "active");
    const settled = recordConsultationResponse(failed, {
      responseId: "response:2",
      participantId: "agent:c2",
      round: 1,
      recommendation: "Proceed with the observed constraints.",
      findings: [],
      risks: [],
      openQuestions: [],
      completedAt: "2026-08-13T20:02:00.000Z",
    }).state;
    assert.equal(settled.status, "needsDecision");
  });

  await assertContractCase("PM-128: Planning Studio advances only after every exact participant settles each round", () => {
    const studio = createConsultationRun({
      id: "consultation:1",
      tenantId: "tenant:1",
      projectId: "project:1",
      sourceMessageId: "message:1",
      contextReceiptId: "context-receipt:1",
      specification: {
        ...specification(),
        interactionMode: "planningStudio",
        bounds: { ...specification().bounds, maxRounds: 2 },
      },
      createdAt: "2026-08-13T20:00:00.000Z",
    }).state;

    /** Builds a response for an exact participant and round with deterministic identity and time. */
    const response = (participantId, round, suffix) => ({
      responseId: `response:${suffix}`,
      participantId,
      round,
      recommendation: `Position ${suffix}`,
      findings: [],
      risks: [],
      openQuestions: [],
      completedAt: `2026-08-13T20:0${suffix}:00.000Z`,
    });

    const roundOnePartial = recordConsultationResponse(
      studio,
      response("agent:c1", 1, "1"),
    ).state;
    assert.equal(roundOnePartial.currentRound, 1);
    assert.equal(roundOnePartial.status, "active");

    const roundTwoOpen = recordConsultationResponse(
      roundOnePartial,
      response("agent:c2", 1, "2"),
    ).state;
    assert.equal(roundTwoOpen.currentRound, 2);
    assert.equal(roundTwoOpen.status, "active");
    assert.deepEqual(roundTwoOpen.responses.map(({ recommendation }) => recommendation), [
      "Position 1",
      "Position 2",
    ]);
    assert.throws(
      () => recordConsultationResponse(roundTwoOpen, response("agent:c1", 1, "3")),
      /round is not current/u,
    );

    const roundTwoPartial = recordConsultationResponse(
      roundTwoOpen,
      response("agent:c1", 2, "3"),
    ).state;
    const completed = recordConsultationResponse(
      roundTwoPartial,
      response("agent:c2", 2, "4"),
    ).state;
    assert.equal(completed.currentRound, 2);
    assert.equal(completed.status, "completed");
    assert.equal(completed.responses.length, 4);
  });

  await assertContractCase("PM-128: a Planning Studio runtime failure stops automatic round advancement", () => {
    const studio = createConsultationRun({
      id: "consultation:1",
      tenantId: "tenant:1",
      projectId: "project:1",
      sourceMessageId: "message:1",
      contextReceiptId: "context-receipt:1",
      specification: {
        ...specification(),
        interactionMode: "planningStudio",
        bounds: { ...specification().bounds, maxRounds: 2 },
      },
      createdAt: "2026-08-13T20:00:00.000Z",
    }).state;
    const failed = recordConsultationFailure(studio, {
      participantId: "agent:c1",
      round: 1,
      reasonCode: "CONSULTATION_RUNTIME_UNAVAILABLE",
      failedAt: "2026-08-13T20:01:00.000Z",
    }).state;
    const settled = recordConsultationResponse(failed, {
      responseId: "response:2",
      participantId: "agent:c2",
      round: 1,
      recommendation: "Preserve the surviving position.",
      findings: [],
      risks: [],
      openQuestions: [],
      completedAt: "2026-08-13T20:02:00.000Z",
    }).state;
    assert.equal(settled.status, "needsDecision");
    assert.equal(settled.currentRound, 1);
  });
}
