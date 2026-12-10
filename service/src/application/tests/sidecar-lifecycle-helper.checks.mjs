/** Native lifecycle-helper contracts with fake confirmation, staged-upgrade and sidecar backends. */

import assert from "node:assert/strict";
import {
  SidecarLifecycleHelper,
  SidecarUpgradeService,
  parseUpgradeHelperCommand,
} from "../../../dist/application/index.js";
import {
  FakeLifecycleConfirmation,
  FakeSidecarUpgrade,
  FakeStagedUpgradeCatalog,
  FakeUpgradeJournal,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify fixed argument parsing, exact one-time confirmation and generation fences without replacing a real sidecar. */
export async function verifyContract() {
  const operationId = "upgrade-operation-0033";
  const confirmationId = "confirmation-0033";
  const target = {
    operationId,
    oldGeneration: 8,
    targetGeneration: 9,
    targetServiceVersion: "9.0.0",
    targetSchemaVersion: 9,
  };
  const args = [
    "lifecycle",
    "--operation",
    "upgrade",
    "--operation-id",
    operationId,
    "--confirmation-id",
    confirmationId,
    "--expected-generation",
    "8",
    "--service-version",
    "8.0.0",
  ];

  /** Create an authorized upgrade helper with a staged target and in-memory sidecar backend. */
  function fixture() {
    const confirmations = new FakeLifecycleConfirmation();
    confirmations.authorizeExact({
      confirmationId,
      operation: "upgrade",
      operationId,
      expectedGeneration: 8,
    });
    const backend = new FakeSidecarUpgrade({ currentGeneration: 8 });
    const upgrades = new SidecarUpgradeService({
      backend,
      journal: new FakeUpgradeJournal(),
    });
    return {
      confirmations,
      backend,
      helper: new SidecarLifecycleHelper({
        confirmations,
        stagedUpgrades: new FakeStagedUpgradeCatalog([target]),
        upgrades,
      }),
    };
  }

  await assertContractCase("ADR-021: fixed native helper arguments parse without accepting paths or target authority", () => {
    assert.deepEqual(parseUpgradeHelperCommand(args), {
      operation: "upgrade",
      operationId,
      confirmationId,
      expectedGeneration: 8,
      currentServiceVersion: "8.0.0",
    });
    for (const hostile of [
      [...args, "--database", "C:\\other.db"],
      args.with(2, "start"),
      args.with(4, "..\\operation"),
      args.with(8, "-1"),
      args.with(10, "--target-version"),
      args.toSpliced(7, 2),
    ]) {
      assert.throws(
        () => parseUpgradeHelperCommand(hostile),
        /INVALID_LIFECYCLE_HELPER_COMMAND|LIFECYCLE_OPERATION_UNAVAILABLE/,
      );
    }
  });

  await assertContractCase("ADR-021/NFR-REL-001: an exact in-app confirmation and staged target drive P2-28", async () => {
    const context = fixture();
    assert.deepEqual(await context.helper.run(args), {
      status: "completed",
      operationId,
      generation: 9,
    });
    assert.equal(context.backend.currentGeneration, 9);
    assert.equal(context.backend.admissionOpen, true);
  });

  await assertContractCase("ADR-021: confirmation replay is denied before a second lifecycle effect", async () => {
    const context = fixture();
    await context.helper.run(args);
    await assert.rejects(
      context.helper.run(args),
      /LIFECYCLE_CONFIRMATION_REPLAYED/,
    );
    assert.equal(context.backend.currentGeneration, 9);
  });

  await assertContractCase("ADR-021: missing authorization, staged target, or generation fence fails closed", async () => {
    const denied = fixture();
    await assert.rejects(
      denied.helper.run(args.with(6, "unapproved-confirmation-0033")),
      /LIFECYCLE_CONFIRMATION_DENIED/,
    );
    assert.equal(denied.backend.currentGeneration, 8);

    const confirmations = new FakeLifecycleConfirmation();
    confirmations.authorizeExact({
      confirmationId,
      operation: "upgrade",
      operationId,
      expectedGeneration: 8,
    });
    const backend = new FakeSidecarUpgrade({ currentGeneration: 8 });
    const upgrades = new SidecarUpgradeService({
      backend,
      journal: new FakeUpgradeJournal(),
    });
    const absent = new SidecarLifecycleHelper({
      confirmations,
      stagedUpgrades: new FakeStagedUpgradeCatalog(),
      upgrades,
    });
    await assert.rejects(absent.run(args), /STAGED_UPGRADE_NOT_FOUND/);
    assert.equal(backend.currentGeneration, 8);

    const mismatchedConfirmation = new FakeLifecycleConfirmation();
    mismatchedConfirmation.authorizeExact({
      confirmationId,
      operation: "upgrade",
      operationId,
      expectedGeneration: 8,
    });
    const mismatched = new SidecarLifecycleHelper({
      confirmations: mismatchedConfirmation,
      stagedUpgrades: {

        /** Return a staged target whose old generation intentionally violates the confirmation fence. */
        async resolve() {
          return { ...target, oldGeneration: 7 };
        },
      },
      upgrades,
    });
    await assert.rejects(
      mismatched.run(args),
      /STAGED_UPGRADE_FENCE_MISMATCH/,
    );
    assert.equal(backend.currentGeneration, 8);
  });
}
