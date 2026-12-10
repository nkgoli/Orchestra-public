/** One default scenario covers remote credential custody, context cryptography, worker results, session continuity, the worker registry and remote chat contracts. */

import test from "node:test";
import { runContractModule } from "../../scenarios/contract-case.mjs";
import { verifyContract as verify4 } from "../fake-remote-pairing-credentials.checks.mjs";
import { verifyContract as verify5 } from "../fake-remote-project-context.checks.mjs";
import { verifyContract as verify6 } from "../fake-remote-result-package.checks.mjs";
import { verifyContract as verify7 } from "../fake-remote-runtime-continuity.checks.mjs";
import { verifyContract as verify9 } from "../fake-remote-worker-registry.checks.mjs";
import { verifyContract as verify10 } from "../fake-remote-chat.checks.mjs";

test("FR-REMOTE-004/005/006/008: remote security and recovery fakes", () => runContractModule(async () => {
  await verify4();
  await verify5();
  await verify6();
  await verify7();
  await verify9();
  await verify10();
}));
