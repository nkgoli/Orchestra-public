// Runs remote worker enrollment, discovery, credentials, and revocation contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../domain/tests/remote-worker.checks.mjs";
import { verifyContract as verify1 } from "../../infrastructure/remote/tests/file-remote-worker-catalog.checks.mjs";
import { verifyContract as verify2 } from "../../infrastructure/remote/tests/native-remote-pairing-credential-store.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/remote/tests/nearby-remote-worker-discovery.checks.mjs";
import { verifyContract as verify4 } from "../../transport/tests/remote-worker-routes.checks.mjs";
import { verifyContract as verify5 } from "../../application/tests/remote-chat-relay.checks.mjs";
import { verifyContract as verify6 } from "../../transport/tests/remote-chat-gateway.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/remote-chat/tests/remote-chat-bridge.checks.mjs";
import { verifyContract as verify8 } from "../../application/tests/remote-chat-access.checks.mjs";
import { verifyContract as verify9 } from "../../transport/tests/remote-chat-access-routes.checks.mjs";

test("FR-REMOTE-001/008/009/010: remote enrollment, custody and revocation, and phone access (ADR-368)", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("remote-worker", () => runContractModule(() => verify0()));
  await t.test("file-remote-worker-catalog", () => runContractModule(() => verify1()));
  await t.test("native-remote-pairing-credential-store", () => runContractModule(() => verify2()));
  await t.test("nearby-remote-worker-discovery", () => runContractModule(() => verify3()));
  await t.test("remote-worker-routes", () => runContractModule(() => verify4()));
  await t.test("remote-chat-relay", () => runContractModule(() => verify5()));
  await t.test("remote-chat-gateway", () => runContractModule(() => verify6()));
  await t.test("remote-chat-bridge", () => runContractModule(() => verify7()));
  await t.test("remote-chat-access", () => runContractModule(() => verify8()));
  await t.test("remote-chat-access-routes", () => runContractModule(() => verify9()));
});
