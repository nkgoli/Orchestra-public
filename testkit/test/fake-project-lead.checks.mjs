/** Contract cases for Project Lead eligibility and admitted context receipts. */

import assert from "node:assert/strict";
import {
  FakeProjectLeadContextReceipts,
  FakeProjectLeadEligibility,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks that changing an assignment generation or admitted turn binding invalidates the fake authorization result. */
export async function verifyContract() {
  const assignment = {
    logicalAgentId: "agent:lead",
    assignmentId: "assignment:lead",
    assignmentGeneration: 2,
    responsibilityAssignmentId: "responsibility:lead",
    responsibilityGeneration: 3,
    roleVersion: "role:pm:v1",
    grantGeneration: 4,
  };

  await assertContractCase("PM-101: eligibility fake returns only the exact registered generations", async () => {
    const eligibility = new FakeProjectLeadEligibility();
    eligibility.register(assignment);
    assert.equal(
      (
        await eligibility.resolve({
          assignmentId: assignment.assignmentId,
          expectedAssignmentGeneration: 2,
          expectedResponsibilityGeneration: 3,
        })
      ).status,
      "eligible",
    );
    assert.equal(
      (
        await eligibility.resolve({
          assignmentId: assignment.assignmentId,
          expectedAssignmentGeneration: 1,
          expectedResponsibilityGeneration: 3,
        })
      ).reason,
      "GENERATION_CHANGED",
    );
  });

  await assertContractCase("PM-108: receipt fake binds every Project Lead authority coordinate", async () => {
    const receipts = new FakeProjectLeadContextReceipts();
    const turn = {
      bindingGeneration: 1,
      logicalAgentId: assignment.logicalAgentId,
      assignmentId: assignment.assignmentId,
      assignmentGeneration: 2,
      responsibilityAssignmentId:
        assignment.responsibilityAssignmentId,
      responsibilityGeneration: 3,
      grantGeneration: 4,
      attemptId: "attempt:lead",
      contextReceiptId: "receipt:1",
      contextReceiptHash: "sha256:receipt",
    };
    receipts.admit(turn);
    assert.equal(await receipts.validate({ turn }), true);
    assert.equal(
      await receipts.validate({
        turn: { ...turn, bindingGeneration: 2 },
      }),
      false,
    );
  });
}
