/** Runs the HTTP/SSE, error, event, and usage-record schema contracts as one boundary scenario. */

import test from "node:test";
import { runContractModule } from "../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../api-sketch.checks.mjs";
import { verifyContract as verify1 } from "../error-envelope.checks.mjs";
import { verifyContract as verify2 } from "../event-envelope.checks.mjs";
import { verifyContract as verify3 } from "../usage-ledger.checks.mjs";

test("NFR-COMP-001: event and API boundary compatibility", () => runContractModule(async () => {
  await verify0();
  await verify1();
  await verify2();
  await verify3();
}));
