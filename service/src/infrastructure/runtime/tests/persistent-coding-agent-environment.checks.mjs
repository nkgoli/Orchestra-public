/** Checks that managed agent children cannot inherit native credential broker authority. */

import assert from "node:assert/strict";
import {
  persistentCodingAgentEnvironment,
} from "../../../../dist/infrastructure/runtime/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verifies ordinary environment entries survive while broker port and token entries are removed. */
export async function verifyContract() {
  await assertContractCase("FR-REMOTE-008: native credential broker capability never enters a managed agent environment", () => {
    const child = persistentCodingAgentEnvironment({
      PATH: "C:\\Windows\\System32",
      TEMP: "C:\\Temp",
      ORCHESTRA_NATIVE_CREDENTIAL_BROKER_PORT: "49812",
      ORCHESTRA_NATIVE_CREDENTIAL_BROKER_TOKEN: "x".repeat(64),
    });
    assert.deepEqual(child, {
      PATH: "C:\\Windows\\System32",
      TEMP: "C:\\Temp",
    });
  });
}
