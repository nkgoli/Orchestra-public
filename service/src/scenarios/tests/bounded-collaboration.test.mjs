// Runs bounded human, agent, and technical-collaboration contracts, and research runs (ADR-354).
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifyHumanCommands } from "../../composition/sidecar/tests/human-direct-command.checks.mjs";
import { verifyContract as verify0 } from "../../application/tests/agent-fact-channel.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/chatroom.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/collaboration-service.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/consultation-service.checks.mjs";
import { verifyContract as verify4 } from "../../application/tests/manager-consultation-command-service.checks.mjs";
import { verifyContract as verify5 } from "../../application/tests/task-collaboration-performance.checks.mjs";
import { verifyContract as verify6 } from "../../application/tests/task-collaboration-service.checks.mjs";
import { verifyContract as verify7 } from "../../composition/sidecar/tests/chatroom-sample.checks.mjs";
import { verifyContract as verify8 } from "../../composition/sidecar/tests/task-collaboration-sample.checks.mjs";
import { verifyContract as verify9 } from "../../domain/tests/consultation.checks.mjs";
import { verifyContract as verify10 } from "../../infrastructure/runtime/tests/coding-agent-consultation-turn.checks.mjs";
import { verifyContract as verify11 } from "../../infrastructure/runtime/tests/technical-collaboration-tools.checks.mjs";
import { verifyContract as verify12 } from "../../transport/tests/chatroom-routes.checks.mjs";
import { verifyContract as verify13 } from "../../transport/tests/collaboration-routes.checks.mjs";
import { verifyContract as verify14 } from "../../transport/tests/task-collaboration-routes.checks.mjs";
import { verifyContract as verifyResearchRun } from "../../domain/tests/research-run.checks.mjs";
import { verifyContract as verifyResearchRunService } from "../../application/tests/research-run-service.checks.mjs";
import { verifyContract as verifyResearchRunRoutes } from "../../transport/tests/research-run-routes.checks.mjs";
import { verifyContract as verifyHelpers } from "../../transport/tests/task-helpers.checks.mjs";

test("PM-103/123/131/132/133/134: bounded consultation, Task collaboration and research runs", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("human-direct-command", () => runContractModule(() => verifyHumanCommands()));
  await t.test("agent-fact-channel", () => runContractModule(() => verify0()));
  await t.test("chatroom", () => runContractModule(() => verify1()));
  await t.test("collaboration-service", () => runContractModule(() => verify2()));
  await t.test("consultation-service", () => runContractModule(() => verify3()));
  await t.test("manager-consultation-command-service", () => runContractModule(() => verify4()));
  await t.test("task-collaboration-performance", () => runContractModule(() => verify5()));
  await t.test("task-collaboration-service", () => runContractModule(() => verify6()));
  await t.test("chatroom-sample", () => runContractModule(() => verify7()));
  await t.test("task-collaboration-sample", () => runContractModule(() => verify8()));
  await t.test("consultation", () => runContractModule(() => verify9()));
  await t.test("coding-agent-consultation-turn", () => runContractModule(() => verify10()));
  await t.test("technical-collaboration-tools", () => runContractModule(() => verify11()));
  await t.test("chatroom-routes", () => runContractModule(() => verify12()));
  await t.test("collaboration-routes", () => runContractModule(() => verify13()));
  await t.test("task-collaboration-routes", () => runContractModule(() => verify14()));
  await t.test("research-run", () => runContractModule(() => verifyResearchRun()));
  await t.test("research-run-service", () => runContractModule(() => verifyResearchRunService()));
  await t.test("research-run-routes", () => runContractModule(() => verifyResearchRunRoutes()));
  await t.test("task-helpers", () => runContractModule(() => verifyHelpers()));
});
