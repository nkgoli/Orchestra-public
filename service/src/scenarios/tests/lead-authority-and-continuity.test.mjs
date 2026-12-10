// Runs Project Lead authority, attention, efficiency, and continuity contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/manager-attention-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/manager-context-bridge-service.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/manager-readiness-recovery.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/project-lead-context-receipt-service.checks.mjs";
import { verifyContract as verify4 } from "../../application/tests/project-lead-service.checks.mjs";
import { verifyContract as verify6 } from "../../domain/tests/project-lead.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/project-lead/tests/event-store-project-lead-store.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/runtime/tests/interactive-codex-manager-script.checks.mjs";
import { verifyContract as verify9 } from "../../infrastructure/runtime/tests/manager-continuity-context.checks.mjs";
import { verifyContract as verify11 } from "../../infrastructure/runtime/tests/manager-turn-decision-schema.checks.mjs";
import { verifyContract as verify13 } from "../../infrastructure/runtime/tests/project-team-coding-agent-executor.checks.mjs";
import { verifyContract as verify14 } from "../../transport/tests/project-lead-routes.checks.mjs";

test("PM-108/121/124/125: Lead authority, attention and continuity", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("manager-attention-service", () => runContractModule(() => verify0()));
  await t.test("manager-context-bridge-service", () => runContractModule(() => verify1()));
  await t.test("manager-readiness-recovery", () => runContractModule(() => verify2()));
  await t.test("project-lead-context-receipt-service", () => runContractModule(() => verify3()));
  await t.test("project-lead-service", () => runContractModule(() => verify4()));
  await t.test("project-lead", () => runContractModule(() => verify6()));
  await t.test("event-store-project-lead-store", () => runContractModule(() => verify7()));
  await t.test("interactive-codex-manager-script", () => runContractModule(() => verify8()));
  await t.test("manager-continuity-context", () => runContractModule(() => verify9()));
  await t.test("manager-turn-decision-schema", () => runContractModule(() => verify11()));
  await t.test("project-team-coding-agent-executor", () => runContractModule(() => verify13()));
  await t.test("project-lead-routes", () => runContractModule(() => verify14()));
});
