/** Checks consultation role and skill materialization without granting Task execution or browser authority. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeCodingAgentConsultationTurn,
} from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Uses a scripted persistent session to verify bounded consultation instructions and discoverable skill guidance. */
export async function verifyContract() {
  await assertContractCase("P8-117/FR-RUNTIME-002/009: read-only consultations discover Orchestra browser skills without browser authority", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "orchestra-consultation-skills-"));
    try {
      const result = await executeCodingAgentConsultationTurn({
        profile: {

          /** Supplies the consultation prompt the ACP session receives. */
          buildConsultationPrompt() {
            return "bounded consultation";
          },
        },
        workspace,
        turn: {
          tenantId: "tenant:1",
          projectId: "project:1",
          consultationId: "consultation:1",
          participantId: "agent:c1",
          participantName: "Eli",
          participantRole: "Consultant",
          round: 1,
          specification: {
            consultationId: "consultation:1",
            projectId: "project:1",
            purpose: "Improve the requirement decision.",
            question: "Which observable risk matters?",
            requirementSetVersionId: "requirement-version:1",
            templateKind: "managerAuthored",
            requiredPerspectives: ["architecture"],
            participants: [{
              logicalAgentId: "agent:c1",
              assignmentId: "assignment:c1",
              assignmentGeneration: 1,
              responsibilityGeneration: 1,
              perspectives: ["architecture"],
            }],
            evidenceRequirements: ["Stable references"],
            outputSchemaId: "schema:consultation:v1",
            evidenceSchemaId: "schema:evidence:v1",
            bounds: {
              maxParticipants: 1,
              maxRounds: 1,
              maxTokens: 4_000,
              maxCostMinor: 100,
              maxWallTimeMs: 60_000,
            },
            stopCondition: "Return one independent response.",
            independentCommitRequired: true,
            createdAt: "2026-08-26T18:00:00.000Z",
          },
          requirementVersion: {
            id: "requirement-version:1",
            ordinal: 1,
            contentHash: "hash:1",
            content: { desiredOutcome: "A bounded outcome." },
          },
        },
        parentEnvironment: process.env,
        persistentSession: {
          runtimeKind: "codex-cli",
          sessionId: "session:consultation",

          /** Returns a scripted typed consultation response and usage observation. */
          async runTurn() {
            return {
              eventTypes: ["turn.completed"],
              finalMessage: JSON.stringify({
                recommendation: "Keep the browser boundary task-scoped.",
                findings: [],
                risks: [],
                openQuestions: [],
              }),
              sessionId: "session:consultation",
              usage: { inputTokens: 10, outputTokens: 12 },
            };
          },

          /** Implements the unused steering port for the scripted session. */
          async steer() {},

          /** Implements the unused interruption port for the scripted session. */
          async interrupt() {},

          /** Closes the fixture without a process or retained runtime to release. */
          async close() {},
        },
      });

      assert.equal(result.recommendation, "Keep the browser boundary task-scoped.");
      const role = await readFile(join(workspace, "AGENTS.md"), "utf8");
      assert.match(role, /You are Eli, a subagent for this one consultation/u);
      assert.match(role, /read-only consultation, not Task execution/u);
      assert.match(role, /Return the requested typed response/u);
      assert.doesNotMatch(role, /notify_completion|notify_blocked|notify_question|Execute the supplied Task/u);
      assert.ok(Buffer.byteLength(role) < 1100);
      assert.match(
        await readFile(
          join(workspace, ".agents", "skills", "orchestra-browser", "SKILL.md"),
          "utf8",
        ),
        /This skill is usage guidance, not authority/u,
      );
      assert.match(
        await readFile(
          join(
            workspace,
            ".claude",
            "skills",
            "orchestra-managed-preview",
            "SKILL.md",
          ),
          "utf8",
        ),
        /publisher may correct and retry in the same Task/u,
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
}
