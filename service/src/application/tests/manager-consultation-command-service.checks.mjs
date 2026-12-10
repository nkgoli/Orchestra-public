/** Manager consultation-command contracts over recording consultation ports. */

import assert from "node:assert/strict";
import { ManagerConsultationCommandService } from "../../../dist/application/index.js";
import { isSubagentId, subagentProfileId } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify exact participant order and bounds while rejecting unknown participants and the retired planning-studio action before creation. */
export async function verifyContract() {

  /** Build one bounded independent-response consultation action with controlled overrides. */
  function action(overrides = {}) {
    return {
      clientRef: "consult-v1",
      action: "startConsultation",
      purpose: "improve the draft",
      question: "What should materially change?",
      requirementSetId: "requirement-set:1",
      requirementSetVersionId: "requirement-version:1",
      templateKind: "managerAuthored",
      requiredPerspectives: ["architecture", "experience"],
      participants: [
        { agentId: "agent:c2", perspectives: ["experience"] },
        { agentId: "agent:c1", perspectives: ["architecture"] },
      ],
      evidenceRequirements: ["stable refs"],
      outputSchemaId: "schema:consultation:v1",
      evidenceSchemaId: "schema:evidence:v1",
      bounds: { maxParticipants: 2, maxRounds: 1, maxTokens: 8000, maxCostMinor: 100, maxWallTimeMs: 60_000 },
      stopCondition: "Both exact participants return independently.",
      independentResponses: true,
      ...overrides,
    };
  }

  /** Build Manager command context with the current roster and Requirement Set version. */
  function input(overrides = {}) {
    return {
      projectId: "project:1",
      projectRevision: 4,
      sourceMessageId: "message:1",
      contextReceiptId: "receipt:1",
      actions: [action()],
      consultants: [
        { id: "agent:c1", name: "C1", role: "Architect", color: "#111111", runtimeKind: "codex-cli" },
        { id: "agent:c2", name: "C2", role: "Designer", color: "#222222", runtimeKind: "claude-code-cli" },
        { id: "agent:c3", name: "C3", role: "Researcher", color: "#333333", runtimeKind: "codex-cli" },
      ],
      requirementSets: [{
        id: "requirement-set:1",
        versions: [{ id: "requirement-version:1" }],
      }],
      createdAt: "2026-08-13T20:00:00.000Z",
      authority: {},
      ...overrides,
    };
  }

  await assertContractCase("PM-103: Manager exact participant order is preserved without service selection", async () => {
    const created = [];
    const service = new ManagerConsultationCommandService({
      consultations: { /** Record any consultation creation reached by the command service. */
      async create(command) { created.push(command); return {}; } },
      digest: (value) => `digest:${value.length}`,
      uuid: (scope) => `uuid:${Buffer.from(scope).toString("base64url")}`,
    });
    const activations = await service.apply(input());
    // ADR-273: each participant is a subagent spawned from the named profile, in authored order.
    const profiles = (ids) => ids.map(subagentProfileId);
    assert.deepEqual(profiles(activations.map(({ participantId }) => participantId)), ["agent:c2", "agent:c1"]);
    assert.ok(activations.every(({ participantId }) => isSubagentId(participantId)));
    assert.deepEqual(
      profiles(created[0].specification.participants.map(({ logicalAgentId }) => logicalAgentId)),
      ["agent:c2", "agent:c1"],
    );
    assert.equal(created[0].specification.participants.some(({ logicalAgentId }) => subagentProfileId(logicalAgentId) === "agent:c3"), false);
  });

  await assertContractCase("P8-68/FR-RUNTIME-003/008: a Manager can assign a 24-hour consultation bound", async () => {
    const created = [];
    const service = new ManagerConsultationCommandService({
      consultations: { /** Record any consultation creation reached by the command service. */
      async create(command) { created.push(command); return {}; } },
      digest: (value) => `digest:${value.length}`,
      uuid: (scope) => `uuid:${Buffer.from(scope).toString("base64url")}`,
    });
    await service.apply(input({
      actions: [action({
        bounds: {
          maxParticipants: 2,
          maxRounds: 1,
          maxTokens: 8000,
          maxCostMinor: 100,
          maxWallTimeMs: 86_400_000,
        },
      })],
    }));
    assert.equal(created[0].specification.bounds.maxWallTimeMs, 86_400_000);
  });

  await assertContractCase("PM-103: unknown and runtime-unready participants fail closed", async () => {
    const service = new ManagerConsultationCommandService({
      consultations: { /** Record any consultation creation reached by the command service. */
      async create() { throw new Error("must not create"); } },
      digest: String,
      uuid: String,
    });
    await assert.rejects(
      () => service.apply(input({ actions: [action({ participants: [{ agentId: "agent:missing", perspectives: ["architecture"] }] })] })),
      /MANAGER_CONSULTATION_PARTICIPANT_INVALID/u,
    );
  });

  await assertContractCase("PM-128/132 ADR-154: retired Studio starts reject the whole batch before creation", async () => {
    const created = [];
    const service = new ManagerConsultationCommandService({
      consultations: { /** Record any consultation creation reached by the command service. */
      async create(command) { created.push(command); return {}; } },
      digest: (value) => `digest:${value.length}`,
      uuid: (scope) => `uuid:${Buffer.from(scope).toString("base64url")}`,
    });
    const retired = action({
        action: "startPlanningStudio",
        bounds: { maxParticipants: 2, maxRounds: 2, maxTokens: 8000, maxCostMinor: 100, maxWallTimeMs: 60_000 },
    });
    for (const actions of [[retired], [action(), retired], [retired, action()]]) {
      await assert.rejects(service.apply(input({ actions })), {
        message: "MANAGER_PLANNING_STUDIO_RETIRED",
      });
      assert.deepEqual(created, []);
    }
    const activations = await service.apply(input());
    assert.equal(created.length, 1);
    assert.equal(created[0].specification.interactionMode, "independentResponses");
    assert.equal(activations.length, 2, "one-shot consultation remains available");
  });
}
