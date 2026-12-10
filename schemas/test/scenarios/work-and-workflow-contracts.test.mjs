/** Runs collaboration, checkpoint, Work Item, workflow, GitHub binding, project plan, project diagram, project design, research run and artifact catalog schema checks. */

import test from "node:test";
import { runContractModule } from "../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../task-collaboration.checks.mjs";
import { verifyContract as verify1 } from "../task-working-set.checks.mjs";
import { verifyContract as verify2 } from "../work-item.checks.mjs";
import { verifyContract as verify3 } from "../workflow.checks.mjs";
import { verifyContract as verify4 } from "../project-github.checks.mjs";
import { verifyContract as verify5 } from "../project-plan.checks.mjs";
import { verifyContract as verify6 } from "../project-diagram.checks.mjs";
import { verifyContract as verify7 } from "../research-run.checks.mjs";
import { verifyContract as verify8 } from "../project-design.checks.mjs";
import { verifyContract as verify9 } from "../artifact-catalog-wire.checks.mjs";

test("REQ-110/111/NFR-COMP-001: work and workflow contracts", () => runContractModule(async () => {
  await verify0();
  await verify1();
  await verify2();
  await verify3();
  await verify4();
  await verify5();
  await verify6();
  await verify7();
  await verify8();
  await verify9();
}));
