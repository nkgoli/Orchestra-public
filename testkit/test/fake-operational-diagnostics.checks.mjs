/** Diagnostic-recording check for the deterministic storage scenario. */

import assert from "node:assert/strict";
import { FakeOperationalDiagnostics } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Verify the first stable diagnostic receipt and isolation from later caller mutation. */
export async function verifyContract() {
  await assertContractCase("fake operational diagnostics retain ordered copies and stable receipts", async () => {
    const diagnostics = new FakeOperationalDiagnostics();
    const event = {
      severity: "error",
      code: "SIDECAR_START_FAILED",
      retryable: true,
    };
    assert.deepEqual(await diagnostics.record(event), {
      diagnosticId: "diagnostic-1",
    });
    event.code = "MUTATED_BY_TEST";
    assert.deepEqual(diagnostics.records, [{
      severity: "error",
      code: "SIDECAR_START_FAILED",
      retryable: true,
      diagnosticId: "diagnostic-1",
    }]);
  });
}
