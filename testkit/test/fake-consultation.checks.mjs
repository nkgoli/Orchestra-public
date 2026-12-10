/** Consultation fixture isolation check for the project-context scenario. */

import assert from "node:assert/strict";
import { FakeConsultationFactory } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Verify that mutating one generated participant perspective does not contaminate the next specification. */
export async function verifyContract() {
  await assertContractCase("FakeConsultationFactory returns isolated exact-participant specifications", () => {
    const factory = new FakeConsultationFactory();
    const first = factory.specification();
    first.participants[0].perspectives.push("mutated");
    const second = factory.specification();
    assert.deepEqual(second.participants[0].perspectives, ["specialist"]);
  });
}
