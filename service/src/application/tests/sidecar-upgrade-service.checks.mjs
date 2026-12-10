/** Sidecar upgrade state-machine contracts over in-memory journal and backend fakes. */

import assert from "node:assert/strict";
import { SidecarUpgradeService } from "../../../dist/application/index.js";
import {
  FakeSidecarUpgrade,
  FakeUpgradeJournal,
} from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Verify backup-first migration, restart recovery, rollback, exact replay and refusal without a verified backup. */
export async function verifyContract() {
  const target = {
    operationId: "upgrade-operation-0001",
    oldGeneration: 7,
    targetGeneration: 8,
    targetServiceVersion: "2.0.0",
    targetSchemaVersion: 12,
  };

  await assertContractCase("NFR-REL-001: a verified backup precedes migration and a healthy generation becomes current", async () => {
    const backend = new FakeSidecarUpgrade({ currentGeneration: 7 });
    const journal = new FakeUpgradeJournal();
    const service = new SidecarUpgradeService({ backend, journal });

    assert.deepEqual(await service.upgrade(target), {
      status: "completed",
      operationId: target.operationId,
      generation: 8,
    });
    assert.equal(backend.currentGeneration, 8);
    assert.equal(backend.selectedGeneration, 8);
    assert.equal(backend.migration, "committed");
    assert.equal(backend.admissionOpen, true);
    assert.match(backend.backup.manifestDigest, /^sha256:[a-f0-9]{64}$/);
    assert.equal(
      (await journal.load(target.operationId)).checkpoint,
      "completed",
    );
  });

  await assertContractCase("NFR-REL-001: an interrupted migration restores the verified backup and old generation", async () => {
    const backend = new FakeSidecarUpgrade({ currentGeneration: 7 });
    const journal = new FakeUpgradeJournal();
    const service = new SidecarUpgradeService({ backend, journal });
    backend.failNext("migrateForward");

    await assert.rejects(service.upgrade(target), /SCRIPTED_UPGRADE_FAILURE/);
    assert.equal(
      (await journal.load(target.operationId)).checkpoint,
      "recoveryRequired",
    );
    assert.equal(backend.migration, "incomplete");

    assert.deepEqual(await service.recover(target.operationId), {
      status: "rolledBack",
      operationId: target.operationId,
      generation: 7,
    });
    assert.equal(backend.currentGeneration, 7);
    assert.equal(backend.selectedGeneration, 7);
    assert.equal(backend.migration, "notStarted");
    assert.equal(backend.admissionOpen, true);
  });

  await assertContractCase("NFR-REL-001: a migration committed before a killed journal write resumes only on the new generation", async () => {
    const backend = new FakeSidecarUpgrade({ currentGeneration: 7 });
    const journal = new FakeUpgradeJournal();
    const service = new SidecarUpgradeService({ backend, journal });
    backend.admissionOpen = false;
    backend.healthy = false;
    backend.selectedGeneration = 8;
    backend.migration = "committed";
    backend.backup = {
      backupRef: "backup:upgrade-operation-0001",
      manifestDigest: `sha256:${"a".repeat(64)}`,
    };
    await journal.save({
      ...target,
      checkpoint: "migrationStarted",
      backup: backend.backup,
    });

    assert.equal((await service.recover(target.operationId)).status, "completed");
    assert.equal(backend.currentGeneration, 8);
    assert.equal(backend.selectedGeneration, 8);
    assert.equal(backend.admissionOpen, true);
  });

  await assertContractCase("NFR-REL-001: retry is idempotent and conflicting reuse of an operation ID is refused", async () => {
    const backend = new FakeSidecarUpgrade({ currentGeneration: 7 });
    const journal = new FakeUpgradeJournal();
    const service = new SidecarUpgradeService({ backend, journal });

    await service.upgrade(target);
    assert.equal((await service.upgrade(target)).status, "completed");
    await assert.rejects(
      service.upgrade({ ...target, targetGeneration: 9 }),
      /UPGRADE_IDEMPOTENCY_CONFLICT/,
    );
    assert.equal(backend.currentGeneration, 8);
  });

  await assertContractCase("NFR-REL-001: recovery fails closed when no verified backup is journalled", async () => {
    const backend = new FakeSidecarUpgrade({ currentGeneration: 7 });
    const journal = new FakeUpgradeJournal();
    const service = new SidecarUpgradeService({ backend, journal });
    backend.migration = "incomplete";
    await journal.save({ ...target, checkpoint: "migrationStarted" });

    await assert.rejects(
      service.recover(target.operationId),
      /UPGRADE_VERIFIED_BACKUP_MISSING/,
    );
    assert.equal(backend.currentGeneration, 7);
    assert.equal(backend.admissionOpen, true);
  });
}
