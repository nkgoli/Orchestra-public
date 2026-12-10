/** Contract cases for deterministic Requirement Sets and exact accepted Plan bindings. */

import assert from "node:assert/strict";
import {
  FakeRequirementAcceptanceGuard,
  FakeRequirementHasher,
  FakeRequirementSetBindingStore,
  FakeRequirementSetFactory,
} from "../src/index.mjs";
import { assertContractCase } from "../scenarios/contract-case.mjs";

/** Checks reproducible content, copied guard results, and rejection of a changed accepted-version coordinate. */
export async function verifyContract() {
  const binding = {
    tenantId: "tenant-1",
    projectId: "project-1",
    requirementSetId: "requirements-1",
    requirementSetVersionId: "requirements-v1",
    requirementSetOrdinal: 1,
    requirementSetContentHash: `sha256:${"a".repeat(64)}`,
  };
  const mappings = [
    {
      taskKey: "TASK-1",
      requirementKeys: ["REQ-101"],
      acceptanceCriterionKeys: ["AC-REQ-001"],
    },
  ];

  await assertContractCase("REQ-101: Requirement Set factory and hasher are deterministic", () => {
    const factory = new FakeRequirementSetFactory();
    const hasher = new FakeRequirementHasher();
    assert.deepEqual(factory.content(), factory.content());
    assert.equal(hasher.hash(factory.content()), hasher.hash(factory.content()));
  });

  await assertContractCase("REQ-104: fake acceptance guard is deny-capable and isolated", async () => {
    const guard = new FakeRequirementAcceptanceGuard({ policyHold: true });
    const first = await guard.evaluate();
    first.missingRequiredSourceKeys.push("mutated");
    assert.deepEqual(await guard.evaluate(), {
      missingRequiredSourceKeys: [],
      invalidCriterionKeys: [],
      policyHold: true,
      requiredApprovalsSatisfied: true,
      unknownImpactBlocks: true,
    });
  });

  await assertContractCase("REQ-106: fake Plan binding accepts exact coordinates and mappings only", async () => {
    const store = new FakeRequirementSetBindingStore();
    store.accept(binding, mappings);
    assert.equal(
      (
        await store.validatePlanBinding({
          binding,
          taskMappings: mappings,
          allowHistoricalAcceptedVersion: false,
        })
      ).status,
      "accepted",
    );
    assert.equal(
      (
        await store.validatePlanBinding({
          binding: { ...binding, requirementSetOrdinal: 2 },
          taskMappings: mappings,
          allowHistoricalAcceptedVersion: false,
        })
      ).status,
      "notAccepted",
    );
  });
}
