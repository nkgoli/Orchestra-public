/** Bounded consultation fixture with fixed identities, limits, and creation time. */

/** Build a single-participant consultation specification for deterministic service tests. */
export class FakeConsultationFactory {
  /** Return the default consultation with detached caller overrides, without selecting real participants. */
  specification(overrides = {}) {
    return {
      consultationId: "consultation:fake",
      projectId: "project:fake",
      purpose: "independent specialist input",
      requirementSetVersionId: "requirement-version:fake",
      templateKind: "managerAuthored",
      question: "What should the Project Lead consider?",
      requiredPerspectives: ["specialist"],
      participants: [{
        logicalAgentId: "agent:consultant",
        assignmentId: "project-consultant:agent:consultant",
        assignmentGeneration: 1,
        responsibilityGeneration: 1,
        perspectives: ["specialist"],
      }],
      evidenceRequirements: ["stable evidence references"],
      outputSchemaId: "schema:consultation-output:v1",
      evidenceSchemaId: "schema:evidence:v1",
      bounds: {
        maxParticipants: 1,
        maxRounds: 1,
        maxTokens: 2000,
        maxCostMinor: 100,
        maxWallTimeMs: 60_000,
      },
      stopCondition: "One bounded response is submitted.",
      independentCommitRequired: true,
      createdAt: "2026-08-13T20:00:00.000Z",
      ...structuredClone(overrides),
    };
  }
}
