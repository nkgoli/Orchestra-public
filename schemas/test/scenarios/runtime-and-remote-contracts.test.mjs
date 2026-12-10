/** Runs remote protobuf and runtime capability-pack contract checks. */

import test from "node:test";
import { runContractModule } from "../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify1 } from "../remote-protocol.checks.mjs";
import { verifyContract as verify2 } from "../runtime-capability-pack.checks.mjs";
import { verifyContract as verify3 } from "../remote-chat-wire.checks.mjs";

test("FR-RUNTIME-002/FR-REMOTE-003/NFR-COMP-001: runtime and remote contracts", () => runContractModule(async () => {
  await verify1();
  await verify2();
  await verify3();
}));
