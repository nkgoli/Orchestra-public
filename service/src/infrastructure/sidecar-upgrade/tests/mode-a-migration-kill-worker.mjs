/** Child-process fixture that kills a SQLite migration before commit or recovers its saved upgrade journal. */

import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SidecarUpgradeService } from "../../../../dist/application/index.js";
import { ModeABackupService } from "../../../../dist/infrastructure/artifacts/index.js";
import {
  FileUpgradeJournal,
  ModeASidecarUpgradeBackend,
} from "../../../../dist/infrastructure/sidecar-upgrade/index.js";
import { FakeArtifactKeyProvider } from "../../../../../testkit/src/index.mjs";

const [root, mode] = process.argv.slice(2);
if (root === undefined || mode === undefined) process.exit(2);
const databasePath = join(root, "service.db");
const statePath = join(root, "release-state.json");
const target = {
  operationId: "real-sqlite-kill-0001",
  oldGeneration: 1,
  targetGeneration: 2,
  targetServiceVersion: "2.0.0",
  targetSchemaVersion: 2,
};

if (mode === "kill") {
  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE acknowledged_state (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO acknowledged_state (id, value) VALUES (1, 'durable');
  `);
  database.close();
  await writeFile(
    statePath,
    JSON.stringify({
      currentGeneration: 1,
      selectedGeneration: 1,
      admissionOpen: true,
      healthy: true,
    }),
    "utf8",
  );
}

/** Persist simulated release state so a second child process can verify rollback after a kill. */
class PersistentRelease {
  /** Load the release-state record shared between kill and recovery runs. */
  async #read() {
    return JSON.parse(await readFile(statePath, "utf8"));
  }

  /** Replace the state file through a process-specific temporary file. */
  async #write(state) {
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(state), "utf8");
    await rename(temporary, statePath);
  }

  /** Accept fixture release metadata without signature verification. */
  async verifyRelease() {}

  /** Skip packaging; only database recovery is under test. */
  async stageRelease() {}

  /** Persist closed admission before the backup begins. */
  async quiesce() {
    const state = await this.#read();
    await this.#write({ ...state, admissionOpen: false });
  }

  /** Persist the simulated stopped-process state. */
  async stopOldGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, healthy: false });
  }

  /** Persist selection of generation two without changing current generation. */
  async selectTargetGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, selectedGeneration: 2 });
  }

  /** Persist healthy state for the selected simulated process. */
  async startSelectedGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, healthy: true });
  }

  /** Refuse the fixture readiness check if persisted health is false. */
  async verifySelectedGeneration() {
    if (!(await this.#read()).healthy) throw new Error("UNHEALTHY");
  }

  /** Persist generation two as the current successful release. */
  async markTargetCurrent() {
    const state = await this.#read();
    await this.#write({ ...state, currentGeneration: 2 });
  }

  /** Restore both selected and current generation to one. */
  async selectOldGeneration() {
    const state = await this.#read();
    await this.#write({
      ...state,
      currentGeneration: 1,
      selectedGeneration: 1,
    });
  }

  /** Persist reopened admission after the recovery workflow completes. */
  async reopenAdmission() {
    const state = await this.#read();
    await this.#write({ ...state, admissionOpen: true });
  }
}

const release = new PersistentRelease();
const backupRoot = join(root, "backups");
const backup = new ModeABackupService({
  databasePath,
  artifactDataRoot: join(root, "artifacts"),
  backupRoot,
  keys: new FakeArtifactKeyProvider(),
  quiescer: {

    /** Run the backup callback directly; this fixture has no concurrent admission source. */
    async exclusive(work) {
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

      /** Create the additive fixture table inside the migration transaction. */
      apply(database) {
        database.exec(
          "CREATE TABLE additive_v2 (id INTEGER PRIMARY KEY, note TEXT)",
        );
      },
    },
  ],
  ...(mode === "kill"
    ? {

        /** Kill this child process while the migration transaction is still uncommitted. */
        beforeMigrationCommit() {
          process.kill(process.pid, "SIGKILL");
        },
      }
    : {}),
});
const service = new SidecarUpgradeService({
  backend,
  journal: new FileUpgradeJournal(join(root, "journal")),
});
const result =
  mode === "kill"
    ? await service.upgrade(target)
    : await service.recover(target.operationId);
process.stdout.write(JSON.stringify(result));
