/** Runs memory-record and corpus-citation compatibility checks. */

import test from "node:test";
import { runContractModule } from "../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../memory-record.checks.mjs";
import { verifyContract as verify1 } from "../project-corpus.checks.mjs";

test("MEM-103/REQ-106/NFR-COMP-001: memory and corpus contracts", () => runContractModule(async () => {
  await verify0();
  await verify1();
}));
