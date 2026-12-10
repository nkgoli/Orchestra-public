// Runs work activation, review, settlement, and Manager lifecycle contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyActivation } from "../../application/tests/managed-task-activation.checks.mjs";
import { verifyContract as verifyMcpLifecycle } from "../../application/tests/manager-mcp-lifecycle.checks.mjs";
import { verifyContract as verify0 } from "../../application/tests/manager-jira-command-service.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/work-item-relationship-authorizer.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/work-item-service.checks.mjs";
import { verifyContract as verify4 } from "../../domain/tests/jira-provisioning-protocol.checks.mjs";
import { verifyContract as verify5 } from "../../domain/tests/project-jira.checks.mjs";
import { verifyContract as verify6 } from "../../domain/tests/task-review.checks.mjs";
import { verifyContract as verify7 } from "../../domain/tests/work-item.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/runtime/tests/manager-review-handoff.checks.mjs";

test("REQ-110/111/PM-125: work, review and child-first lifecycle", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("managed-task-activation", () => runContractModule(() => verifyActivation()));
  await t.test("manager-mcp-lifecycle", () => runContractModule(() => verifyMcpLifecycle()));
  await t.test("manager-jira-command-service", () => runContractModule(() => verify0()));
  await t.test("work-item-relationship-authorizer", () => runContractModule(() => verify2()));
  await t.test("work-item-service", () => runContractModule(() => verify3()));
  await t.test("jira-provisioning-protocol", () => runContractModule(() => verify4()));
  await t.test("project-jira", () => runContractModule(() => verify5()));
  await t.test("task-review", () => runContractModule(() => verify6()));
  await t.test("work-item", () => runContractModule(() => verify7()));
  await t.test("manager-review-handoff", () => runContractModule(() => verify8()));
});
