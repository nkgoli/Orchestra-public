// Provides the crashable process used by the sidecar-upgrade kill battery.
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { SidecarUpgradeService } from "../../../dist/application/index.js";
import { FileUpgradeJournal } from "../../../dist/infrastructure/sidecar-upgrade/index.js";

const [root, mode, killBoundary] = process.argv.slice(2);
if (root === undefined || mode === undefined) process.exit(2);

const target = {
  operationId: "upgrade-kill-battery-0001",
  oldGeneration: 7,
  targetGeneration: 8,
  targetServiceVersion: "8.0.0",
  targetSchemaVersion: 8,
};
const statePath = join(root, "backend-state.json");

/** Persists the simulated backend state atomically between worker processes. */
class PersistentBackend {
  /** Read durable state or initialize the pre-upgrade generation. */
  async #read() {
    try {
      return JSON.parse(await readFile(statePath, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      return {
        currentGeneration: 7,
        selectedGeneration: 7,
        migration: "notStarted",
        healthy: true,
        admissionOpen: true,
      };
    }
  }

  /** Replace durable state through a same-directory temporary file. */
  async #write(state) {
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(state), "utf8");
    await rename(temporary, statePath);
  }

  /** Accept the fixed test release. */
  async verifyRelease() {}

  /** Model release staging; the fixture has no external staging effect. */
  async stageRelease() {}

  /** Close admission before backup or migration. */
  async quiesce() {
    const state = await this.#read();
    await this.#write({ ...state, admissionOpen: false });
  }

  /** Record a verified backup only after admission closes. */
  async createVerifiedBackup() {
    const state = await this.#read();
    if (state.admissionOpen) throw new Error("BACKUP_REQUIRES_QUIESCENCE");
    const backup = {
      backupRef: "backup:kill-battery",
      manifestDigest: `sha256:${"c".repeat(64)}`,
    };
    await this.#write({ ...state, backup });
    return backup;
  }

  /** Mark the old generation unavailable. */
  async stopOldGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, healthy: false });
  }

  /** Select the target generation without making it current. */
  async selectTargetGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, selectedGeneration: 8 });
  }

  /** Persist an incomplete marker before committing the migration. */
  async migrateForward() {
    let state = await this.#read();
    state = { ...state, migration: "incomplete" };
    await this.#write(state);
    if (killBoundary === "midMigration") {
      process.kill(process.pid, "SIGKILL");
    }
    await this.#write({ ...state, migration: "committed" });
  }

  /** Report the durable migration state used by recovery. */
  async observeMigration() {
    return (await this.#read()).migration;
  }

  /** Start the selected generation in the simulated backend. */
  async startSelectedGeneration() {
    const state = await this.#read();
    await this.#write({ ...state, healthy: true });
  }

  /** Refuse to advance while the selected generation is unhealthy. */
  async verifySelectedGeneration() {
    if (!(await this.#read()).healthy) {
      throw new Error("SELECTED_GENERATION_UNHEALTHY");
    }
  }

  /** Make the target current only after migration commits. */
  async markTargetCurrent() {
    const state = await this.#read();
    if (state.migration !== "committed") {
      throw new Error("MIGRATION_NOT_COMMITTED");
    }
    await this.#write({ ...state, currentGeneration: 8 });
  }

  /** Roll migration state back through the exact verified backup. */
  async restoreVerifiedBackup(_target, backup) {
    const state = await this.#read();
    if (
      state.backup?.backupRef !== backup.backupRef ||
      state.backup?.manifestDigest !== backup.manifestDigest
    ) {
      throw new Error("BACKUP_NOT_VERIFIED");
    }
    await this.#write({ ...state, migration: "notStarted" });
  }

  /** Restore selection and current pointers to the old generation. */
  async selectOldGeneration() {
    const state = await this.#read();
    await this.#write({
      ...state,
      currentGeneration: 7,
      selectedGeneration: 7,
    });
  }

  /** Reopen admission only for a healthy selected generation. */
  async reopenAdmission() {
    const state = await this.#read();
    if (!state.healthy) throw new Error("ADMISSION_REQUIRES_HEALTH");
    await this.#write({ ...state, admissionOpen: true });
  }
}

/** Kills the worker immediately after a selected journal checkpoint is durable. */
class KillAfterCheckpointJournal {
  /** Wrap the durable journal used by the service. */
  constructor(inner) {
    this.inner = inner;
  }

  /** Delegate operation-level exclusion unchanged. */
  exclusive(operationId, work) {
    return this.inner.exclusive(operationId, work);
  }

  /** Delegate recovery reads unchanged. */
  load(operationId) {
    return this.inner.load(operationId);
  }

  /** Persist the checkpoint before simulating process loss. */
  async save(record) {
    await this.inner.save(record);
    if (record.checkpoint === killBoundary) {
      process.kill(process.pid, "SIGKILL");
    }
  }
}

const durableJournal = new FileUpgradeJournal(join(root, "journal"));
const journal =
  mode === "kill"
    ? new KillAfterCheckpointJournal(durableJournal)
    : durableJournal;
const service = new SidecarUpgradeService({
  backend: new PersistentBackend(),
  journal,
});
const result =
  mode === "recover"
    ? await service.recover(target.operationId)
    : await service.upgrade(target);
process.stdout.write(JSON.stringify(result));
