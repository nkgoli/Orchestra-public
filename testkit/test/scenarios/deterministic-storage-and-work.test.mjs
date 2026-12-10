/** One default scenario composes deterministic custody, clock, event, diagnostics, runner, work and limits contract checks. */

import test from "node:test";
import { runContractModule } from "../../scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../fake-artifacts.checks.mjs";
import { verifyContract as verify2 } from "../fake-clock.checks.mjs";
import { verifyContract as verify4 } from "../fake-event-store.checks.mjs";
import { verifyContract as verify6 } from "../fake-operational-diagnostics.checks.mjs";
import { verifyContract as verify7 } from "../fake-runner.checks.mjs";
import { verifyContract as verify9 } from "../fake-work-item.checks.mjs";
import { verifyContract as verify10 } from "../fake-adjustable-limits.checks.mjs";

test("NFR-REL-001/REQ-111: deterministic storage and work fakes", () => runContractModule(async () => {
  await verify0();
  await verify2();
  await verify4();
  await verify6();
  await verify7();
  await verify9();
  await verify10();
}));
