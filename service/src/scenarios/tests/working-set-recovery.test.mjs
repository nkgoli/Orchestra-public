// Runs working-set checkpoint, continuity, and current-Task recovery contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyRecovery } from "../../infrastructure/runtime/tests/current-task-recovery.checks.mjs";
import { verifyContract as verify0 } from "../../application/tests/task-working-set-checkpoint-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/task-working-set-continuity-service.checks.mjs";
import { verifyContract as verify2 } from "../../domain/tests/task-working-set.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/event-store/tests/task-working-set-sqlite-restart.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/task-working-set-runtime-supervisor.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/runtime/tests/working-set-checkpoint-tool.checks.mjs";
import { verifyContract as verify6 } from "../../transport/tests/task-working-set-audit-routes.checks.mjs";

test("REQ-112/FR-RUNTIME-008: checkpointed working-set recovery", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("current-task-recovery", () => runContractModule(() => verifyRecovery()));
  await t.test("task-working-set-checkpoint-service", () => runContractModule(() => verify0()));
  await t.test("task-working-set-continuity-service", () => runContractModule(() => verify1()));
  await t.test("task-working-set", () => runContractModule(() => verify2()));
  await t.test("task-working-set-sqlite-restart", () => runContractModule(() => verify3()));
  await t.test("task-working-set-runtime-supervisor", () => runContractModule(() => verify4()));
  await t.test("working-set-checkpoint-tool", () => runContractModule(() => verify5()));
  await t.test("task-working-set-audit-routes", () => runContractModule(() => verify6()));
});
