// Runs Manager-led sidecar, native MCP, and workflow-owner journeys.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyOwners } from "../../application/tests/workflow-owners.checks.mjs";
import { verifyContract as verifyHumanAgentInputs } from "../../application/tests/human-agent-input-owner.checks.mjs";
import { verifyContract as verifySubagentSlots } from "../../application/tests/subagent-turn-slots.checks.mjs";
import { verifyContract as verifySettlementQueue } from "../../application/tests/project-settlement-queue.checks.mjs";
import { verifyContract as verifySubagentInbox } from "../../application/tests/subagent-inbox.checks.mjs";
import { verifyContract as verifyTaskRecoveryCoordinator } from "../../application/tests/task-recovery-coordinator.checks.mjs";
import { verifyContract as verifyMcp } from "../../composition/sidecar/tests/manager-mcp.checks.mjs";
import { verifyContract as verifyHandoffRestart } from "../../composition/sidecar/tests/manager-handoff-restart.checks.mjs";
import { verifyContract as verify0 } from "../../composition/sidecar/tests/runtime.checks.mjs";
import { verifyContract as verifyReceiptBatching } from "../../composition/sidecar/tests/manager-receipt-batching.checks.mjs";
import { verifyContract as verifyStartupRecovery } from "../../composition/sidecar/tests/project-startup-recovery.checks.mjs";
import { verifyContract as verifyTakeoverDecisions } from "../../composition/sidecar/tests/task-takeover-decisions.checks.mjs";
import { verifyContract as verifyTakeover } from "../../composition/sidecar/tests/task-takeover.checks.mjs";
import { verifyContract as verifyAgentQuestion } from "../../composition/sidecar/tests/agent-question.checks.mjs";
import { verifyContract as verifyTaskCheckIn } from "../../composition/sidecar/tests/task-check-in.checks.mjs";
import { verifyContract as verifyReviewCoverage } from "../../composition/sidecar/tests/manager-review-coverage.checks.mjs";
import { verifyContract as verifyReviewRecovery } from "../../composition/sidecar/tests/manager-review-recovery.checks.mjs";

test("PM-125/REQ-106/111/112/UI-158: Manager-led sidecar journeys and regressions", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("workflow-owners", () => runContractModule(() => verifyOwners()));
  await t.test("human-agent-input-owner", () => runContractModule(() => verifyHumanAgentInputs()));
  await t.test("subagent-turn-slots", () => runContractModule(() => verifySubagentSlots()));
  // ADR-382: Orchestra's settlement queue and each subagent's inbox for the Agent's waiting decisions.
  await t.test("project-settlement-queue", () => runContractModule(() => verifySettlementQueue()));
  await t.test("subagent-inbox", () => runContractModule(() => verifySubagentInbox()));
  await t.test("task-recovery-coordinator", () => runContractModule(() => verifyTaskRecoveryCoordinator()));
  await t.test("manager-mcp", () => runContractModule(() => verifyMcp()));
  await t.test("manager-handoff-restart", () => runContractModule(() => verifyHandoffRestart()));
  await t.test("manager-receipt-batching", () => runContractModule(() => verifyReceiptBatching()));
  await t.test("project-startup-recovery", () => runContractModule(() => verifyStartupRecovery()));
  await t.test("task-takeover-decisions", () => runContractModule(() => verifyTakeoverDecisions()));
  await t.test("task-takeover", () => runContractModule(() => verifyTakeover()));
  // ADR-323: the Agent asks the human in the flyout, and the human's answer wakes it.
  await t.test("agent-question", () => runContractModule(() => verifyAgentQuestion()));
  // ADR-326: a finished Task wakes the Agent to keep subagents busy while its request still works.
  await t.test("task-check-in", () => runContractModule(() => verifyTaskCheckIn()));
  // ADR-447: late submission delivery and response recovery retain exact review coverage without dropping new results.
  await t.test("manager-review-coverage", () => runContractModule(() => verifyReviewCoverage()));
  await t.test("manager-review-recovery", () => runContractModule(() => verifyReviewRecovery()));
  await t.test("runtime", () => runContractModule(() => verify0()));
});
