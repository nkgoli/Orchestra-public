/** One default scenario covers context integrity, collaboration, project governance, corpus, and GitHub fake contracts. */

import test from "node:test";
import { runContractModule } from "../../scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../fake-consultation.checks.mjs";
import { verifyContract as verify1 } from "../fake-context-receipt.checks.mjs";
import { verifyContract as verify5 } from "../fake-project-corpus.checks.mjs";
import { verifyContract as verify6 } from "../fake-project-lead.checks.mjs";
import { verifyContract as verify7 } from "../fake-project-registry.checks.mjs";
import { verifyContract as verify8 } from "../fake-requirement-set.checks.mjs";
import { verifyContract as verify10 } from "../fake-task-working-set.checks.mjs";
import { verifyContract as verify11 } from "../fake-project-github.checks.mjs";

test("PM-123/REQ-106/112: project context and collaboration fakes", () => runContractModule(async () => {
  await verify0();
  await verify1();
  await verify5();
  await verify6();
  await verify7();
  await verify8();
  await verify10();
  await verify11();
}));
