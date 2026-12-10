/** Check-evidence factory check for the deterministic work scenario. */

import assert from "node:assert/strict";
import {
  FakeCheckEvidenceFactory,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Verify deterministic initial evidence identity and caller-selected outcome overrides. */
export async function verifyContract() {
  await assertContractCase("AC-WORK-007: fake evidence factory is deterministic and overridable", () => {
    const factory = new FakeCheckEvidenceFactory();
    assert.equal(factory.create().id, "evidence-1");
    assert.equal(factory.create({ outcome: "unknown" }).outcome, "unknown");
  });
}
