// Runs consultant execution, update, submission, and delivery contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/consultant-response-delivery-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/consultant-task-service.checks.mjs";
import { verifyContract as verify2 } from "../../domain/tests/agent-role-instructions.checks.mjs";
import { verifyContract as verify3 } from "../../domain/tests/consultant-execution-protocol.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/coding-agent-profile.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/runtime/tests/local-coding-agent-work-executor.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/runtime/tests/managed-acp-runtime-mcp-server.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/runtime/tests/task-instruction-protocol.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/runtime/tests/task-model-context.checks.mjs";
import { verifyContract as verify9 } from "../../infrastructure/runtime/tests/terminal-notification.checks.mjs";
import { verifyContract as verify10 } from "../../infrastructure/runtime/tests/tool-guidance-deduplication.checks.mjs";
import { verifyContract as verify11 } from "../../application/tests/consultant-task-context-view.checks.mjs";
import { verifyContract as verify12 } from "../../domain/tests/creative-guidance.checks.mjs";
import { verifyContract as verify13 } from "../../domain/tests/creative-requirements.checks.mjs";
import { verifyContract as verify14 } from "../../application/tests/creative-task.checks.mjs";
import { verifyContract as verify15 } from "../../transport/tests/creative-completion.checks.mjs";

test("PM-122/125/REQ-111: bounded consultant execution and submission", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("consultant-response-delivery-service", () => runContractModule(() => verify0()));
  await t.test("consultant-task-service", () => runContractModule(() => verify1()));
  await t.test("agent-role-instructions", () => runContractModule(() => verify2()));
  await t.test("consultant-execution-protocol", () => runContractModule(() => verify3()));
  await t.test("coding-agent-profile", () => runContractModule(() => verify4()));
  await t.test("local-coding-agent-work-executor", () => runContractModule(() => verify5()));
  await t.test("managed-acp-runtime-mcp-server", () => runContractModule(() => verify6()));
  await t.test("task-instruction-protocol", () => runContractModule(() => verify7()));
  await t.test("task-model-context", () => runContractModule(() => verify8()));
  await t.test("terminal-notification", () => runContractModule(() => verify9()));
  await t.test("tool-guidance-deduplication", () => runContractModule(() => verify10()));
  await t.test("consultant-task-context-view", () => runContractModule(() => verify11()));
  await t.test("creative-guidance", () => runContractModule(() => verify12()));
  await t.test("creative-requirements", () => runContractModule(() => verify13()));
  await t.test("creative-task", () => runContractModule(() => verify14()));
  await t.test("creative-completion", () => runContractModule(() => verify15()));
});
