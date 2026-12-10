// Runs authority, memory, context-receipt, and agent-bridge contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/agent-bridge-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/agent-task-context-receipt-service.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/automatic-communication-memory.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/coding-agent-task-context-service.checks.mjs";
import { verifyContract as verify4 } from "../../application/tests/project-memory-context.checks.mjs";
import { verifyContract as verify5 } from "../../composition/sidecar/tests/cockpit-memory-command.checks.mjs";
import { verifyContract as verify6 } from "../../domain/tests/context-receipt.checks.mjs";
import { verifyContract as verify7 } from "../../domain/tests/memory-record.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/runtime/tests/project-memory-mcp-tool.checks.mjs";
import { verifyContract as verify9 } from "../../transport/tests/agent-bridge-routes.checks.mjs";

test("MEM-103/110/REQ-106: authorized memory and exact context receipts", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("agent-bridge-service", () => runContractModule(() => verify0()));
  await t.test("agent-task-context-receipt-service", () => runContractModule(() => verify1()));
  await t.test("automatic-communication-memory", () => runContractModule(() => verify2()));
  await t.test("coding-agent-task-context-service", () => runContractModule(() => verify3()));
  await t.test("project-memory-context", () => runContractModule(() => verify4()));
  await t.test("cockpit-memory-command", () => runContractModule(() => verify5()));
  await t.test("context-receipt", () => runContractModule(() => verify6()));
  await t.test("memory-record", () => runContractModule(() => verify7()));
  await t.test("project-memory-mcp-tool", () => runContractModule(() => verify8()));
  await t.test("agent-bridge-routes", () => runContractModule(() => verify9()));
});
