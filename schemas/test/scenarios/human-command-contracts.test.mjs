/** Runs provider, run, approval, staffing, and output command shape checks. */

import test from "node:test";
import { runContractModule } from "../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../provider-account.checks.mjs";
import { verifyContract as verify1 } from "../run-approval-budget-commands.checks.mjs";
import { verifyContract as verify2 } from "../staffing-commands.checks.mjs";
import { verifyContract as verify3 } from "../project-output.checks.mjs";

test("STAFF-101/FR-ORC-007/NFR-COMP-001: human command contracts", () => runContractModule(async () => {
  await verify0();
  await verify1();
  await verify2();
  await verify3();
}));
