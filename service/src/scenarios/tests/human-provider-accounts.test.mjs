// Runs human-managed provider account, custom model, and HTTP adapter contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verifySharedProviderHttp } from "../../infrastructure/runtime/tests/provider-http-proxy.checks.mjs";
import { verifyContract as verifyCustomModels } from "../../infrastructure/runtime/tests/custom-model.checks.mjs";
import { verifyContract as verifyOpenRouter } from "../../infrastructure/runtime/tests/openrouter-provider.checks.mjs";
import { verifyContract as verify0 } from "../../application/tests/provider-account-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/provider-model-metrics.checks.mjs";
import { verifyContract as verify2 } from "../../domain/tests/provider-account.checks.mjs";
import { verifyContract as verify3 } from "../../infrastructure/runtime/tests/native-provider-adapter-launcher.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/runtime/tests/nvidia-kimi-provider-adapter.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/runtime/tests/provider-auth-driver-registry.checks.mjs";
import { verifyContract as verifyCapabilities } from "../../transport/tests/provider-capabilities.checks.mjs";
import { verifyContract as verify6 } from "../../transport/tests/provider-account-routes.checks.mjs";
import { verifyContract as verifyAgentSignIn } from "../../application/tests/agent-sign-in-service.checks.mjs";
import { verifyContract as verifyAcpAgentSignIn } from "../../infrastructure/runtime/tests/acp-agent-sign-in.checks.mjs";
import { verifyContract as verifyAgentBilling } from "../../domain/tests/agent-billing.checks.mjs";
import { verifyContract as verifyTeamRoles } from "../../domain/tests/team-roles.checks.mjs";

test("STAFF-101/FR-RUNTIME-002/005: human provider accounts and credentials", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("custom-model", () => runContractModule(() => verifyCustomModels()));
  await t.test("provider-http-proxy", () => runContractModule(() => verifySharedProviderHttp()));
  await t.test("openrouter-provider", () => runContractModule(() => verifyOpenRouter()));
  await t.test("provider-account-service", () => runContractModule(() => verify0()));
  await t.test("provider-model-metrics", () => runContractModule(() => verify1()));
  await t.test("provider-account", () => runContractModule(() => verify2()));
  await t.test("native-provider-adapter-launcher", () => runContractModule(() => verify3()));
  await t.test("nvidia-kimi-provider-adapter", () => runContractModule(() => verify4()));
  await t.test("provider-auth-driver-registry", () => runContractModule(() => verify5()));
  await t.test("provider-capabilities", () => runContractModule(() => verifyCapabilities()));
  await t.test("provider-account-routes", () => runContractModule(() => verify6()));
  await t.test("agent-sign-in-service", () => runContractModule(() => verifyAgentSignIn()));
  await t.test("acp-agent-sign-in", () => runContractModule(() => verifyAcpAgentSignIn()));
  await t.test("agent-billing", () => runContractModule(() => verifyAgentBilling()));
  await t.test("team-roles", () => runContractModule(() => verifyTeamRoles()));
});
