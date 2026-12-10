/** Codex and Claude prompt parity over the same synthetic Task and consultation. */

import assert from "node:assert/strict";
import {
  createClaudeCodeProfile,
  createCodexProfile,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify equality of the bounded Task and consultation packets Codex and Claude receive. */
export async function verifyContract() {
  const requirementContent = {
    desiredOutcome: "A source-linked browser outcome is delivered and independently verified.",
    functionalRequirements: [{
      key: "FR-1",
      text: "The accepted behavior is observable.",
      sourceKeys: ["request"],
      priority: "P1",
      priorityRationale: "It is the requested outcome.",
    }],
    nonfunctionalRequirements: [],
    constraints: [],
    exclusions: [],
    priorities: [],
    assumptions: [],
    openQuestions: [],
    acceptanceCriteria: [{
      key: "AC-1",
      text: "The behavior can be demonstrated in managed Preview.",
      sourceKeys: ["request"],
      requirementKeys: ["FR-1"],
      verifierKind: "independent_agent",
      evidenceSchemaId: "evidence:observable-v1",
    }],
    risks: [],
    dependencies: [],
    sources: [{
      key: "request",
      kind: "chatMessage",
      ref: "message-user-1",
      required: true,
    }],
    extension: {
      kind: "managerAuthored",
      version: "managerAuthored-v1",
      categories: [],
    },
  };

  const profiles = {
    codex: createCodexProfile({
      program: "C:\\tools\\codex.exe",
      packageOrBinaryVersion: "codex-cli 0.145.7",
      configurationDigest: "digest:codex",
    }),
    claude: createClaudeCodeProfile({
      program: "C:\\tools\\claude.exe",
      packageOrBinaryVersion: "claude-code 2.1.218",
      configurationDigest: "digest:claude",
    }),
  };

  /** Extract one named JSON packet from a provider prompt and require its presence. */
  function jsonLine(prompt, name) {
    const prefix = `${name}=`;
    const line = prompt.split(/\r?\n/u).find((candidate) => candidate.startsWith(prefix));
    assert.ok(line, `${name} must be present`);
    return JSON.parse(line.slice(prefix.length));
  }

  await assertContractCase("P7-09 PM-108/121/123 REQ-112: provider Task prompts carry identical bounded canonical packets", () => {
    const projectContext = {
      truncated: false,
      jira: { asOfPosition: "42", truncated: false, items: [] },
      projectPlans: [],
      requirementSets: [],
      planVersions: [],
      consultations: [],
      materialUpdates: [],
      commandReceipts: [],
      consultantResponseFailures: [],
      managerTurnFailures: [],
      outputFiles: ["C:\\project\\output\\index.html"],
      deliveryPreview: { state: "ready", sessionGeneration: 2, revisionId: "revision:2" },
    };
    // ADR-270: the Manager runs only through native MCP; its prompt parity is
    // covered by the native Manager checks. Task packets stay provider-neutral.
    const continuity = { schemaVersion: "orchestra.manager-context.v1", ...projectContext };
    const taskContext = {
      workItemId: "task:delivery",
      workItemKey: "TASK-DELIVERY",
      lifecycle: "IN_PROGRESS",
      workItemVersion: 4,
      outcomeRef: "feature:delivery",
      scope: {
        tenantId: "tenant:1",
        projectId: "project:1",
        journeyId: "journey:1",
        planVersionId: "plan-version:1",
        taskId: "task:delivery",
        workKind: "implementation",
      },
      requirementRefs: ["FR-1"],
      acceptanceCriteriaRefs: ["AC-1"],
      dependencyWorkItemIds: [],
      decisionAndSourceRefs: ["message-user-1"],
      expectedArtifactKinds: ["preview"],
      requiredCheckKeys: ["acceptance"],
      constraints: ["Do not edit outside the assigned worktree."],
      escalationRef: "projectLead:journey:1",
      projectBaseline: continuity,
      managerTask: {
        assignedByAgentId: "agent:manager",
        action: "work",
        kind: "implementation",
        summary: "Deliver the accepted outcome.",
        acceptanceCriteria: ["The behavior is observable in managed Preview."],
        evidenceRequirements: ["Record the bounded Preview result."],
        stopCondition: "Submit after every criterion has evidence.",
      },
    };
    const taskInput = {
      taskContext,
      resolvedContext: {
        objective: "Deliver the accepted outcome.",
        requirements: ["Implement FR-1."],
        acceptanceCriteria: ["Demonstrate AC-1."],
        decisionsAndSources: ["message-user-1"],
      },
    };
    const codexTask = profiles.codex.buildTaskPrompt(taskInput);
    const claudeTask = profiles.claude.buildTaskPrompt(taskInput);
    assert.deepEqual(
      jsonLine(codexTask, "TASK_BOOTSTRAP_JSON"),
      jsonLine(claudeTask, "TASK_BOOTSTRAP_JSON"),
    );
    assert.ok(Buffer.byteLength(codexTask, "utf8") < 64000);
    assert.ok(Buffer.byteLength(claudeTask, "utf8") < 64000);

    const consultationTurn = {
        tenantId: "tenant:1",
        projectId: "project:1",
        consultationId: "consultation:1",
        participantId: "agent:c1",
        participantName: "Eli",
        participantRole: "Architect",
        round: 1,
        specification: {
          consultationId: "consultation:1",
          projectId: "project:1",
          purpose: "Improve the Requirement Set.",
          question: "What material risk should change it?",
          requirementSetVersionId: "requirement-version:1",
          templateKind: "managerAuthored",
          requiredPerspectives: ["architecture"],
          participants: [{ logicalAgentId: "agent:c1", assignmentId: "assignment:c1", assignmentGeneration: 1, responsibilityGeneration: 1, perspectives: ["architecture"] }],
          evidenceRequirements: ["Stable references"],
          outputSchemaId: "schema:consultation:v1",
          evidenceSchemaId: "schema:evidence:v1",
          bounds: { maxParticipants: 1, maxRounds: 1, maxTokens: 4000, maxCostMinor: 100, maxWallTimeMs: 60000 },
          stopCondition: "Return one independent response.",
          independentCommitRequired: true,
          createdAt: "2026-08-13T20:00:00.000Z",
        },
        requirementVersion: { id: "requirement-version:1", ordinal: 1, contentHash: "hash:1", content: requirementContent },
    };
    const codexConsultation = profiles.codex.buildConsultationPrompt(consultationTurn);
    const claudeConsultation = profiles.claude.buildConsultationPrompt(consultationTurn);
    for (const name of ["CONSULTATION_SPECIFICATION_JSON", "REQUIREMENT_VERSION_JSON"]) {
      assert.deepEqual(jsonLine(codexConsultation, name), jsonLine(claudeConsultation, name));
    }
    assert.ok(Buffer.byteLength(codexConsultation, "utf8") < 32000);
    assert.ok(Buffer.byteLength(claudeConsultation, "utf8") < 32000);
  });
}
