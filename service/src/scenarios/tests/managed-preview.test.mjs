// Runs managed Preview supervision, browser isolation, and delivery contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../infrastructure/runtime/tests/delivery-preview-supervisor.checks.mjs";
import { verifyContract as verify1 } from "../../infrastructure/runtime/tests/private-node-preview-runtime.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/runtime/tests/runnerd-node-preview-launcher.checks.mjs";
import { verifyContract as verify3 } from "../../transport/tests/delivery-preview-routes.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/review-preview.checks.mjs";

test("UI-159/160/FR-RUNTIME-004: exact managed Preview lifecycle", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("delivery-preview-supervisor", () => runContractModule(() => verify0()));
  await t.test("private-node-preview-runtime", () => runContractModule(() => verify1()));
  await t.test("runnerd-node-preview-launcher", () => runContractModule(() => verify2()));
  await t.test("review-preview", () => runContractModule(() => verify4()));
  await t.test("delivery-preview-routes", () => runContractModule(() => verify3()));
});
