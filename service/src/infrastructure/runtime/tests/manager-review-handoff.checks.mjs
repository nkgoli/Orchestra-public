/** Checks review contracts retain exact authorization references and subject coordinates. */

import assert from "node:assert/strict";
import { parseReviewTaskContract, TaskReviewInvariantError } from "../../../../dist/domain/index.js";
import { parseManagerTurnDecision } from "../../../../dist/infrastructure/runtime/coding-agent-manager-turn.js";
import { consolidatedReview, managerReviewDecisions } from "./manager-review-sample.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies review shapes across Manager routes and bounded feedback without repairing contracts or leaking raw failures. */
export async function verifyContract() {
  await assertContractCase("P10CTX-07/PM-124/REQ-111: all review handoff routes retain exact prefixed authority and review output", () => {
    const contracts = [
      ...["human-message:exact", "requirement-set:accepted-v3", "plan-version:accepted-v2"].map((authorizationRef) => ({ ...consolidatedReview, authorizationRef })),
      { kind: "findingFix", reviewWorkItemId: "task:review", findings: [{ findingId: "finding:1", expectedGeneration: 2 }] },
      { kind: "focusedRecheck", reviewWorkItemId: "task:review", fixWorkItemId: "task:fix", findings: [{ findingId: "finding:1", expectedGeneration: 2 }] },
    ];
    for (const contract of contracts) {
      assert.deepEqual(parseReviewTaskContract(contract), contract);
      for (const [route, decision] of Object.entries(managerReviewDecisions(contract))) {
        const before = structuredClone(decision);
        const parsed = parseManagerTurnDecision(JSON.stringify(decision));
        const actual = route === "projectWork" ? parsed.features[0].reviewTask
          : parsed.actions[0].content.features[0].reviewTask;
        assert.deepEqual(actual, contract, route);
        assert.deepEqual(decision, before, "the caller's contract is never repaired");
      }
    }
  });

  await assertContractCase("P10CTX-07/PM-124: every malformed review route retains its closed actionable reason code", () => {
    for (const authorizationRef of ["review-request", "manager-opinion:review-it", "Bearer fixture-secret-canary", "https://invalid.example/secret-canary"]) {
      const invalid = { ...consolidatedReview, authorizationRef };
      assert.throws(() => parseReviewTaskContract(invalid), (error) => {
        assert.ok(error instanceof TaskReviewInvariantError);
        assert.equal(error.reasonCode, "REVIEW_AUTHORIZATION_REF_INVALID");
        assert.ok(!error.message.includes(authorizationRef));
        return true;
      });
      for (const [route, decision] of Object.entries(managerReviewDecisions(invalid))) {
        assert.throws(() => parseManagerTurnDecision(JSON.stringify(decision)), { message: "MANAGER_TURN_REVIEW_AUTHORIZATION_INVALID" }, route);
      }
    }
    for (const invalid of [
      { kind: "consolidatedReview", authorizationRef: consolidatedReview.authorizationRef },
      { ...consolidatedReview, subjectVersion: 0 },
      { ...consolidatedReview, unexpected: "fixture-secret-canary" },
      { kind: "findingFix", reviewWorkItemId: "task:review", findings: [] },
      { kind: "focusedRecheck", reviewWorkItemId: "task:review", findings: [{ findingId: "finding:1", expectedGeneration: 2 }] },
    ]) {
      for (const [route, decision] of Object.entries(managerReviewDecisions(invalid))) {
        assert.throws(() => parseManagerTurnDecision(JSON.stringify(decision)), { message: "MANAGER_TURN_REVIEW_CONTRACT_INVALID" }, route);
      }
    }
  });
}
