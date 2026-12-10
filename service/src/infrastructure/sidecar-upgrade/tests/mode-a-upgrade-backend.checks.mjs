/** SQLite upgrade and restore contracts with simulated release state and isolated process-kill fixtures. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SidecarUpgradeService } from "../../../../dist/application/index.js";
import { ModeABackupService } from "../../../../dist/infrastructure/artifacts/index.js";
import { ModeASidecarUpgradeBackend } from "../../../../dist/infrastructure/sidecar-upgrade/index.js";
import { FakeArtifactKeyProvider, FakeUpgradeJournal } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify backup reuse, migration rollback, tamper refusal and recovery from interrupted database replacement. */
export async function verifyContract() {
  const target = {
    operationId: "mode-a-upgrade-test-0001",
    oldGeneration: 1,
    targetGeneration: 2,
    targetServiceVersion: "2.0.0",
    targetSchemaVersion: 2,
  };

  /** Model release selection, readiness and admission in memory without launching a service. */
  class FakeReleaseOperations {

    /** Begin on the healthy old generation with admission open. */
    constructor() {
      this.currentGeneration = 1;
      this.selectedGeneration = 1;
      this.admissionOpen = true;
      this.healthy = true;
    }

    /** Accept the fixture release without cryptographic verification. */
    async verifyRelease() {}

    /** Skip packaging because this fixture exercises database migration. */
    async stageRelease() {}

    /** Close simulated admission before backup. */
    async quiesce() {
      this.admissionOpen = false;
    }

    /** Mark the simulated old process unhealthy. */
    async stopOldGeneration() {
      this.healthy = false;
    }

    /** Select fixture generation two without making it current. */
    async selectTargetGeneration() {
      this.selectedGeneration = 2;
    }

    /** Mark the selected simulated process healthy. */
    async startSelectedGeneration() {
      this.healthy = true;
    }

    /** Reject an unhealthy simulated generation. */
    async verifySelectedGeneration() {
      if (!this.healthy) throw new Error("UNHEALTHY");
    }

    /** Commit the successful upgrade to generation two. */
    async markTargetCurrent() {
      this.currentGeneration = 2;
    }

    /** Restore selection and current identity to generation one. */
    async selectOldGeneration() {
      this.currentGeneration = 1;
      this.selectedGeneration = 1;
    }

    /** Reopen admission only after the simulated generation is healthy. */
    async reopenAdmission() {
      if (!this.healthy) throw new Error("UNHEALTHY");
      this.admissionOpen = true;
    }
  }

  /** Seed a version-one database, fake release controls and additive migration under a temporary root. */
  async function fixture(t, options = {}) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-mode-a-upgrade-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const databasePath = join(root, "service.db");
    const backupRoot = join(root, "backups");
    const database = new DatabaseSync(databasePath);
    database.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE acknowledged_state (
        id INTEGER PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO acknowledged_state (id, value) VALUES (1, 'before-upgrade');
    `);
    database.close();
    const release = new FakeReleaseOperations();
    const backup = new ModeABackupService({
      databasePath,
      artifactDataRoot: join(root, "artifacts"),
      backupRoot,
      keys: new FakeArtifactKeyProvider(),
      quiescer: {

        /** Require simulated admission to be closed before running the backup callback. */
        async exclusive(work) {
          if (release.admissionOpen) {
            throw new Error("BACKUP_REQUIRES_QUIESCENCE");
          }
          return work();
        },
      },
    });
    const backend = new ModeASidecarUpgradeBackend({
      databasePath,
      backupRoot,
      backup,
      release,
      now: () => "2026-07-24T12:00:00.000Z",
      migrations: [
        {
          fromVersion: 1,
          toVersion: 2,

          /** Add the version-two fixture table within the migration transaction. */
          apply(db) {
            db.exec(
              "CREATE TABLE additive_v2 (id INTEGER PRIMARY KEY, note TEXT)",
            );
          },
        },
      ],
      ...(options.beforeMigrationCommit === undefined
        ? {}
        : { beforeMigrationCommit: options.beforeMigrationCommit }),
    });
    const journal = new FakeUpgradeJournal();
    return {
      root,
      databasePath,
      backupRoot,
      release,
      backend,
      journal,
      service: new SidecarUpgradeService({ backend, journal }),
    };
  }

  /** Read schema version, acknowledged content and migration table presence from a database. */
  function databaseFacts(path) {
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      const version = database.prepare("PRAGMA user_version").get().user_version;
      const value = database
        .prepare("SELECT value FROM acknowledged_state WHERE id = 1")
        .get().value;
      const additive = database
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'additive_v2'",
        )
        .get();
      return { version, value, additive: additive !== undefined };
    } finally {
      database.close();
    }
  }

  await assertContractCase("NFR-REL-001: Mode A takes a quiesced verified backup before one forward-only SQLite transaction", async (t) => {
    const context = await fixture(t);
    assert.equal((await context.service.upgrade(target)).status, "completed");

    assert.deepEqual(databaseFacts(context.databasePath), {
      version: 2,
      value: "before-upgrade",
      additive: true,
    });
    assert.equal(context.release.currentGeneration, 2);
    assert.equal(context.release.admissionOpen, true);
    const journal = await context.journal.load(target.operationId);
    const manifest = JSON.parse(
      await readFile(
        join(context.backupRoot, journal.backup.backupRef, "manifest.json"),
        "utf8",
      ),
    );
    assert.equal(manifest.sqliteIntegrity, "ok");
    assert.equal(manifest.coverage, "database_only");
  });

  await assertContractCase("NFR-REL-001: retry after backup promotion but before journal acknowledgement reuses the verified backup", async (t) => {
    const context = await fixture(t);
    const originalSave = context.journal.save.bind(context.journal);
    let killBeforeAcknowledgement = true;
    context.journal.save = async (record) => {
      if (
        killBeforeAcknowledgement &&
        record.checkpoint === "backupVerified"
      ) {
        killBeforeAcknowledgement = false;
        throw new Error("KILL_AFTER_BACKUP_PROMOTION");
      }
      await originalSave(record);
    };

    await assert.rejects(
      context.service.upgrade(target),
      /KILL_AFTER_BACKUP_PROMOTION/,
    );
    assert.equal(
      (await context.journal.load(target.operationId)).checkpoint,
      "quiesced",
    );
    assert.equal((await context.service.upgrade(target)).status, "completed");
    assert.equal(context.release.currentGeneration, 2);
    assert.equal(databaseFacts(context.databasePath).version, 2);
  });

  await assertContractCase("NFR-REL-001: a killed/failed migration transaction restores acknowledged state and the old generation", async (t) => {
    const context = await fixture(t, {

      /** Interrupt migration before commit with the fixture failure used to exercise rollback. */
      beforeMigrationCommit() {
        throw new Error("SIMULATED_MID_MIGRATION_KILL");
      },
    });
    await assert.rejects(
      context.service.upgrade(target),
      /SIMULATED_MID_MIGRATION_KILL/,
    );
    assert.equal(
      (await context.journal.load(target.operationId)).checkpoint,
      "recoveryRequired",
    );

    assert.equal(
      (await context.service.recover(target.operationId)).status,
      "rolledBack",
    );
    assert.deepEqual(databaseFacts(context.databasePath), {
      version: 1,
      value: "before-upgrade",
      additive: false,
    });
    assert.equal(context.release.currentGeneration, 1);
    assert.equal(context.release.admissionOpen, true);
  });

  await assertContractCase("NFR-REL-001: a tampered backup is rejected before replacing the live database", async (t) => {
    const context = await fixture(t, {

      /** Interrupt migration before commit with the fixture failure used to exercise rollback. */
      beforeMigrationCommit() {
        throw new Error("SIMULATED_MID_MIGRATION_KILL");
      },
    });
    await assert.rejects(context.service.upgrade(target));
    const journal = await context.journal.load(target.operationId);
    const manifestPath = join(
      context.backupRoot,
      journal.backup.backupRef,
      "manifest.json",
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(
      manifestPath,
      JSON.stringify({ ...manifest, databaseDigest: `sha256:${"0".repeat(64)}` }),
      "utf8",
    );

    await assert.rejects(
      context.service.recover(target.operationId),
      /UPGRADE_BACKUP_INVALID/,
    );
    assert.deepEqual(databaseFacts(context.databasePath), {
      version: 1,
      value: "before-upgrade",
      additive: false,
    });
    assert.equal(context.release.currentGeneration, 1);
  });

  await assertContractCase("NFR-REL-001: restart reconciles a process kill inside the database file swap", async (t) => {
    const context = await fixture(t, {

      /** Interrupt migration before commit with the fixture failure used to exercise rollback. */
      beforeMigrationCommit() {
        throw new Error("SIMULATED_MID_MIGRATION_KILL");
      },
    });
    await assert.rejects(context.service.upgrade(target));
    const journal = await context.journal.load(target.operationId);
    const backupRef = journal.backup.backupRef;
    const temporary = `${context.databasePath}.${backupRef}.restore`;
    const displaced = `${context.databasePath}.${backupRef}.displaced`;
    await copyFile(
      join(context.backupRoot, backupRef, "service.db"),
      temporary,
    );
    await rename(context.databasePath, displaced);

    assert.equal(
      (await context.service.recover(target.operationId)).status,
      "rolledBack",
    );
    assert.deepEqual(databaseFacts(context.databasePath), {
      version: 1,
      value: "before-upgrade",
      additive: false,
    });
    assert.equal(context.release.currentGeneration, 1);
    assert.equal(context.release.admissionOpen, true);
  });

  await assertContractCase("NFR-REL-001: TerminateProcess mid-SQLite migration restores the verified backup on restart", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-real-migration-kill-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const worker = join(import.meta.dirname, "mode-a-migration-kill-worker.mjs");
    const killed = spawnSync(
      process.execPath,
      ["--no-warnings", worker, root, "kill"],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.notEqual(killed.status, 0);

    const recovered = spawnSync(
      process.execPath,
      ["--no-warnings", worker, root, "recover"],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), {
      status: "rolledBack",
      operationId: "real-sqlite-kill-0001",
      generation: 1,
    });
    assert.deepEqual(databaseFacts(join(root, "service.db")), {
      version: 1,
      value: "durable",
      additive: false,
    });
    const releaseState = JSON.parse(
      await readFile(join(root, "release-state.json"), "utf8"),
    );
    assert.equal(releaseState.currentGeneration, 1);
    assert.equal(releaseState.admissionOpen, true);
    assert.equal(releaseState.healthy, true);
  });
}
