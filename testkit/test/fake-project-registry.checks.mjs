/** Registry fixture construction check for the project-context scenario. */

import assert from "node:assert/strict";
import { FakeProjectRegistryFactory } from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Verify default team display values, explicit project overrides, and distinct generated project objects. */
export async function verifyContract() {
  await assertContractCase("project registry factory provides isolated mutable test values", () => {
    const factory = new FakeProjectRegistryFactory();
    const first = factory.project();
    const second = factory.project({ id: "project-2", name: "Project Two" });

    assert.equal(first.team.manager.name, "Maya");
    assert.equal(first.team.consultants[0].name, "Eli");
    assert.equal(second.id, "project-2");
    assert.equal(second.name, "Project Two");
    assert.notEqual(first, second);
  });
}
