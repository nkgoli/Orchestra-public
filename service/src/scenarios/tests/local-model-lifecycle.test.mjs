// Runs local model admission and OpenCode configuration contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify2 } from "../../infrastructure/runtime/tests/opencode-config.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/runtime/tests/local-model-admission.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/runtime/tests/ollama-local-model-catalog.checks.mjs";

test("FR-RUNTIME-007/008: admitted local-model lifecycle", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("opencode-config", () => runContractModule(() => verify2()));
  await t.test("local-model-admission", () => runContractModule(() => verify3()));
  await t.test("ollama-local-model-catalog", () => runContractModule(() => verify7()));
});
