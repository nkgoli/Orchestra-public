/** Human plan-command route contracts: typed, version-fenced decisions and edits only, with stable rejection codes. */

import assert from "node:assert/strict";
import { buildHttpServer, createLocalSessionAuthenticator, registerProjectPlanRoutes } from "../../../dist/transport/index.js";
import { ProjectPlanError } from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify that the renderer can only send exact phase and proposal decisions and typed edits. */
export async function verifyContract() {
  const TOKEN = "project-plan-route-token-with-thirty-two-bytes";
  const headers = { "x-orchestra-session": TOKEN };

  /** A session-authenticated server whose decision ports record commands or fail on script. */
  async function fixture(failure) {
    const stages = [];
    const proposals = [];
    const edits = [];
    const outlines = [];
    const server = await buildHttpServer({
      authenticator: createLocalSessionAuthenticator({ sessionToken: TOKEN, tenantId: "tenant-1", subjectId: "user:owner" }),
      requestIds: { nextId: () => "request-plan-1" },
      correlationIds: { nextId: () => "correlation-plan-1" },
      registerRoutes(instance) {
        registerProjectPlanRoutes(instance, {
          async decideStage(command) { if (failure) throw new ProjectPlanError(failure); stages.push(command); return { version: command.expectedVersion + 1 }; },
          async decideProposal(command) { if (failure) throw new ProjectPlanError(failure); proposals.push(command); return { version: command.expectedVersion + 1 }; },
          async edit(command) { if (failure) throw new ProjectPlanError(failure); edits.push(command); return { version: command.expectedVersion + 1 }; },
          async editOutline(command) { if (failure) throw new ProjectPlanError(failure); outlines.push(command); return { version: command.expectedVersion + 1 }; },
        });
      },
    });
    return { server, stages, proposals, edits, outlines };
  }

  const stageUrl = "/projects/project-1/plan/stages/phase-0/decision";
  const approve = { expectedVersion: 4, approvalId: "approval:plan:abc", decision: "approve", idempotencyKey: "decision-1" };

  await assertContractCase("PM-104/UI-157/UI-171: the human approves a phase or asks for another round with feedback", async () => {
    const context = await fixture();
    try {
      const approved = await context.server.inject({ method: "POST", url: stageUrl, headers, payload: approve });
      assert.equal(approved.statusCode, 202);
      assert.deepEqual(approved.json(), { accepted: true, version: 5 });
      assert.deepEqual(context.stages[0], { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", expectedVersion: 4,
        stageId: "phase-0", approvalId: "approval:plan:abc", decision: "approve", idempotencyKey: "decision-1" });
      const again = await context.server.inject({ method: "POST", url: stageUrl, headers,
        payload: { ...approve, decision: "anotherRound", feedback: "  Cuter slime, please.  ", idempotencyKey: "decision-2" } });
      assert.equal(again.statusCode, 202);
      assert.equal(context.stages[1].feedback, "Cuter slime, please.");
      const proposal = await context.server.inject({ method: "POST", url: "/projects/project-1/plan/proposals/proposal-1/decision", headers,
        payload: { expectedVersion: 6, decision: "decline", reason: "Not yet", idempotencyKey: "decision-3" } });
      assert.equal(proposal.statusCode, 202);
      assert.deepEqual(context.proposals[0], { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", expectedVersion: 6,
        proposalId: "proposal-1", decision: "decline", reason: "Not yet", idempotencyKey: "decision-3" });
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-157/NFR-SEC-001: anonymous, widened or malformed plan commands change nothing", async () => {
    const context = await fixture();
    try {
      const rejected = [
        { headers: {}, payload: approve, status: 401 },
        { payload: { ...approve, stageTitle: "Renamed" } },
        { payload: { ...approve, decision: "skip" } },
        { payload: { ...approve, feedback: "An approval carries no feedback" } },
        { payload: { ...approve, decision: "anotherRound" } },
        { payload: { ...approve, decision: "anotherRound", feedback: " " } },
        { payload: { ...approve, expectedVersion: 0 } },
        { payload: { ...approve, approvalId: "../other" } },
        { url: "/projects/project-1/plan/stages/Phase 0/decision", payload: approve },
      ];
      for (const attempt of rejected) {
        const response = await context.server.inject({ method: "POST", url: attempt.url ?? stageUrl, headers: attempt.headers ?? headers, payload: attempt.payload });
        assert.equal(response.statusCode, attempt.status ?? 400, JSON.stringify(attempt.payload));
      }
      assert.equal(context.stages.length, 0);
    } finally {
      await context.server.close();
    }
  });

  const editUrl = "/projects/project-1/plan/edits";
  const answer = { expectedVersion: 7, ops: [{ op: "completeTask", taskId: "art-style", choice: "Cozy pastel" }], idempotencyKey: "edit-1" };

  await assertContractCase("PM-135/UI-171: the human's own edits are one typed batch; a plan starts at version 0", async () => {
    const context = await fixture();
    try {
      const answered = await context.server.inject({ method: "POST", url: editUrl, headers, payload: answer });
      assert.equal(answered.statusCode, 202);
      assert.deepEqual(answered.json(), { accepted: true, version: 8 });
      assert.deepEqual(context.edits[0], { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", expectedVersion: 7,
        ops: answer.ops, idempotencyKey: "edit-1" });
      const started = await context.server.inject({ method: "POST", url: editUrl, headers,
        payload: { expectedVersion: 0, ops: [{ op: "setGoal", goal: "A cozy dungeon crawler" }], idempotencyKey: "edit-2" } });
      assert.equal(started.statusCode, 202);
      // ADR-311 step 4: starting from a playbook is the same typed edit.
      const playbook = await context.server.inject({ method: "POST", url: editUrl, headers,
        payload: { expectedVersion: 0, ops: [{ op: "applyPlaybook", playbookId: "game" }], idempotencyKey: "edit-3" } });
      assert.equal(playbook.statusCode, 202);
      assert.deepEqual(context.edits[2].ops, [{ op: "applyPlaybook", playbookId: "game" }]);
      const rejected = [
        { headers: {}, payload: answer, status: 401 },
        { payload: { ...answer, ops: [] } },
        { payload: { ...answer, ops: { op: "setGoal" } } },
        { payload: { ...answer, ops: Array.from({ length: 65 }, () => answer.ops[0]) } },
        { payload: { ...answer, expectedVersion: -1 } },
        { payload: { ...answer, expectedVersion: "7" } },
        { payload: { ...answer, author: "agent" } },
        { payload: { ...answer, idempotencyKey: "../other" } },
      ];
      for (const attempt of rejected) {
        const response = await context.server.inject({ method: "POST", url: editUrl, headers: attempt.headers ?? headers, payload: attempt.payload });
        assert.equal(response.statusCode, attempt.status ?? 400, JSON.stringify(attempt.payload));
      }
      assert.equal(context.edits.length, 3);
    } finally {
      await context.server.close();
    }
  });

  await assertContractCase("UI-171/ADR-312: the human's outline is posted as text, bounded and exact", async () => {
    const context = await fixture();
    const outline = { expectedVersion: 3, text: "Goal: A tiny puzzle game\nPhase 0: Planning\n  Pick the cast (you)\n", idempotencyKey: "outline-1" };
    try {
      const saved = await context.server.inject({ method: "POST", url: "/projects/project-1/plan/outline", headers, payload: outline });
      assert.equal(saved.statusCode, 202);
      assert.deepEqual(saved.json(), { accepted: true, version: 4 });
      assert.deepEqual(context.outlines[0], { tenantId: "tenant-1", subjectId: "user:owner", projectId: "project-1", ...outline });
      for (const payload of [{ ...outline, text: 7 }, { ...outline, text: "x".repeat(16_001) }, { ...outline, text: "a\u0000b" },
        { ...outline, expectedVersion: -1 }, { ...outline, ops: [] }]) {
        const response = await context.server.inject({ method: "POST", url: "/projects/project-1/plan/outline", headers, payload });
        assert.equal(response.statusCode, 400, JSON.stringify(payload).slice(0, 80));
      }
      const anonymous = await context.server.inject({ method: "POST", url: "/projects/project-1/plan/outline", payload: outline });
      assert.equal(anonymous.statusCode, 401);
      assert.equal(context.outlines.length, 1);
    } finally {
      await context.server.close();
    }
    const refused = await fixture("PLAN_OUTLINE_INVALID");
    try {
      const response = await refused.server.inject({ method: "POST", url: "/projects/project-1/plan/outline", headers, payload: outline });
      assert.deepEqual([response.statusCode, response.json().code], [400, "PLAN_OUTLINE_INVALID"]);
    } finally {
      await refused.server.close();
    }
  });

  await assertContractCase("PM-135/NFR-REL-001: plan rejections keep their stable codes", async () => {
    for (const [code, status] of [["PLAN_VERSION_CONFLICT", 409], ["PLAN_REVIEW_NOT_PENDING", 409], ["PLAN_NOT_FOUND", 404], ["PLAN_EDIT_INVALID", 400]]) {
      const context = await fixture(code);
      try {
        const response = await context.server.inject({ method: "POST", url: stageUrl, headers, payload: approve });
        assert.equal(response.statusCode, status, code);
        if (status !== 404) assert.equal(response.json().code, code);
      } finally {
        await context.server.close();
      }
    }
    // An edit's malformed operations are the request's fault; a done or missing task is the plan's state.
    for (const [code, status] of [["PLAN_CHOICE_INVALID", 400], ["PLAN_ID_INVALID", 400], ["PLAN_TASK_DONE", 409], ["PLAN_TASK_NOT_FOUND", 404],
      ["PLAN_STAGE_IN_REVIEW", 409], ["PLAN_PLAYBOOK_NOT_FOUND", 404], ["PLAN_NOT_EMPTY", 409], ["PLAN_ALREADY_ACCEPTED", 409]]) {
      const context = await fixture(code);
      try {
        const response = await context.server.inject({ method: "POST", url: editUrl, headers, payload: answer });
        assert.equal(response.statusCode, status, code);
        if (status !== 404) assert.equal(response.json().code, code);
      } finally {
        await context.server.close();
      }
    }
  });
}
