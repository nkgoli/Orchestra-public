// Runs remote lease, execution, context, and result-custody contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../composition/sidecar/tests/installed-remote-execution.checks.mjs";
import { verifyContract as verify1 } from "../../domain/tests/remote-project-context.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/remote/tests/file-remote-agent-backend-session-store.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/remote/tests/filesystem-remote-worker-workspace.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/remote/tests/managed-remote-worker-agent-backend.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/remote/tests/remote-agent-backend.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/remote/tests/secure-tcp-remote-agent-transport.checks.mjs";

test("FR-REMOTE-003/004/005/006/007: leased remote execution and recovery", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("installed-remote-execution", () => runContractModule(() => verify0()));
  await t.test("remote-project-context", () => runContractModule(() => verify1()));
  await t.test("file-remote-agent-backend-session-store", () => runContractModule(() => verify2()));
  await t.test("filesystem-remote-worker-workspace", () => runContractModule(() => verify3()));
  await t.test("managed-remote-worker-agent-backend", () => runContractModule(() => verify4()));
  await t.test("remote-agent-backend", () => runContractModule(() => verify5()));
  await t.test("secure-tcp-remote-agent-transport", () => runContractModule(() => verify6()));
});
