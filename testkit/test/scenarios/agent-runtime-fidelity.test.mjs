/** One default scenario exercises ACP/backend, coding-agent Task context, provider, and Preview fake contracts in explicit sequence. */

import test from "node:test";
import { runContractModule } from "../../scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../fake-acp-runtime-host.checks.mjs";
import { verifyContract as verify1 } from "../fake-agent-backend.checks.mjs";
import { verifyContract as verify4 } from "../fake-coding-agent-runtime.checks.mjs";
import { verifyContract as verify5 } from "../fake-delivery-preview.checks.mjs";
import { verifyContract as verify8 } from "../fake-node-web-preview-runtime.checks.mjs";
import { verifyContract as verify9 } from "../fake-provider-account.checks.mjs";
import { verifyContract as verify10 } from "../fake-provider.checks.mjs";
import { verifyContract as verify11 } from "../fake-openrouter-images.checks.mjs";

test("FR-RUNTIME-001/003/008: scripted agent and runtime fidelity", () => runContractModule(async () => {
  await verify0();
  await verify1();
  await verify4();
  await verify5();
  await verify8();
  await verify9();
  await verify10();
  await verify11();
}));
