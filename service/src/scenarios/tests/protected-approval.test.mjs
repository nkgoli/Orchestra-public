// Runs protected-action approval, token, and persistence contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/approval-service.checks.mjs";
import { verifyContract as verify1 } from "../../domain/tests/approval.checks.mjs";

test("FR-ORC-007/NFR-SEC-001: protected approval decisions", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("approval-service", () => runContractModule(() => verify0()));
  await t.test("approval", () => runContractModule(() => verify1()));
});
