// Runs human staffing, transition, cutover, and crash-recovery contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/staffing-kill-battery.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/staffing-projection.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/staffing-service.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/staffing-suggestion-service.checks.mjs";
import { verifyContract as verify4 } from "../../application/tests/staffing-transition-kill-battery.checks.mjs";
import { verifyContract as verify5 } from "../../composition/sidecar/tests/simple-team.checks.mjs";
import { verifyContract as verify6 } from "../../domain/tests/staffing-suggestion.checks.mjs";
import { verifyContract as verify7 } from "../../domain/tests/staffing.checks.mjs";
import { verifyContract as verify8 } from "../../domain/tests/simple-team.checks.mjs";
import { verifyContract as verify9 } from "../../transport/tests/staffing-routes.checks.mjs";
import { verifyContract as verify10 } from "../../domain/tests/subagent.checks.mjs";

test("STAFF-101/110/111/112/113: human staffing and crash-safe cutover", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("staffing-kill-battery", () => runContractModule(() => verify0()));
  await t.test("staffing-projection", () => runContractModule(() => verify1()));
  await t.test("staffing-service", () => runContractModule(() => verify2()));
  await t.test("staffing-suggestion-service", () => runContractModule(() => verify3()));
  await t.test("staffing-transition-kill-battery", () => runContractModule(() => verify4()));
  await t.test("simple-team", () => runContractModule(() => verify5()));
  await t.test("staffing-suggestion", () => runContractModule(() => verify6()));
  await t.test("staffing", () => runContractModule(() => verify7()));
  await t.test("simple-team", () => runContractModule(() => verify8()));
  await t.test("staffing-routes", () => runContractModule(() => verify9()));
  await t.test("subagent", () => runContractModule(() => verify10()));
});
