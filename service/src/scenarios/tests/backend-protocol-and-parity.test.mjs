// Runs backend protocol, provider parity, and external-runtime contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../domain/tests/agent-backend.checks.mjs";
import { verifyContract as verify1 } from "../../domain/tests/external-runtime.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/runtime/tests/acp-agent-backend.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/runtime/tests/acp-runtime-host-client.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/agent-backend-persistent-session.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/runtime/tests/composite-agent-backend.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/runtime/tests/persistent-coding-agent-environment.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/runtime/tests/phase7-provider-parity.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/runtime/tests/prompt-attachments.checks.mjs";
import { verifyContract as verifyRecovery } from "../../infrastructure/runtime/tests/manager-runtime-recovery.checks.mjs";

import { verifyContract as verifyRelocation } from "../../infrastructure/runtime/tests/acp-data-root-relocation.checks.mjs";
import { verifyContract as verifyNativeSteering } from "../../infrastructure/runtime/tests/acp-native-steering.checks.mjs";

test("FR-RUNTIME-001/003/006/008: neutral backend protocol and parity", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("agent-backend", () => runContractModule(() => verify0()));
  await t.test("external-runtime", () => runContractModule(() => verify1()));
  await t.test("acp-agent-backend", () => runContractModule(() => verify2()));
  await t.test("acp-native-steering", () => runContractModule(() => verifyNativeSteering()));
  await t.test("manager-runtime-recovery", () => runContractModule(() => verifyRecovery()));
  await t.test("acp-data-root-relocation", () => runContractModule(() => verifyRelocation()));
  await t.test("acp-runtime-host-client", () => runContractModule(() => verify3()));
  await t.test("agent-backend-persistent-session", () => runContractModule(() => verify4()));
  await t.test("composite-agent-backend", () => runContractModule(() => verify5()));
  await t.test("persistent-coding-agent-environment", () => runContractModule(() => verify6()));
  await t.test("phase7-provider-parity", () => runContractModule(() => verify7()));
  await t.test("prompt-attachments", () => runContractModule(() => verify8()));
});
