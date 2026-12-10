/** Upgrade recovery fixtures model observable generation, migration, backup, health, and admission state. */

import { createHash } from "node:crypto";

/**
 * Deterministic fake for ADR-021's shell↔sidecar maintenance boundary.
 *
 * State is intentionally observable so recovery tests assert user-relevant facts
 * (selected generation, migration truth, admission), not an internal call sequence.
 */
export class FakeSidecarUpgrade {
  /** Initialize a healthy current generation with admission open and no migration or backup. */
  constructor(options = {}) {
    this.currentGeneration = options.currentGeneration ?? 1;
    this.selectedGeneration = this.currentGeneration;
    this.migration = "notStarted";
    this.admissionOpen = true;
    this.healthy = true;
    this.backup = undefined;
    this.failure = undefined;
  }

  /** Arm a one-shot failure at a named lifecycle method. */
  failNext(method, error = new Error("SCRIPTED_UPGRADE_FAILURE")) {
    this.failure = { method, error };
  }

  /** Require forward generation movement; this fake does not verify release signatures or files. */
  async verifyRelease(target) {
    this.#fail("verifyRelease");
    if (target.targetGeneration <= this.currentGeneration) {
      throw new Error("UPGRADE_GENERATION_NOT_FORWARD");
    }
  }

  /** Expose the staging failure boundary without downloading or writing a release. */
  async stageRelease() {
    this.#fail("stageRelease");
  }

  /** Close admission after the optional injected failure. */
  async quiesce() {
    this.#fail("quiesce");
    this.admissionOpen = false;
  }

  /** Require quiescence and synthesize a deterministic backup reference/digest. */
  async createVerifiedBackup(target) {
    this.#fail("createVerifiedBackup");
    if (this.admissionOpen) throw new Error("BACKUP_REQUIRES_QUIESCENCE");
    const backupRef = `backup:${target.operationId}`;
    this.backup = {
      backupRef,
      manifestDigest: `sha256:${createHash("sha256")
        .update(`${backupRef}:${this.currentGeneration}`)
        .digest("hex")}`,
    };
    return structuredClone(this.backup);
  }

  /** Mark the selected runtime unhealthy without terminating a process. */
  async stopOldGeneration() {
    this.#fail("stopOldGeneration");
    this.healthy = false;
  }

  /** Select the target generation without marking it current. */
  async selectTargetGeneration(target) {
    this.#fail("selectTargetGeneration");
    this.selectedGeneration = target.targetGeneration;
  }

  /** Mark migration incomplete before the failure point, then committed on success. */
  async migrateForward() {
    this.migration = "incomplete";
    this.#fail("migrateForward");
    this.migration = "committed";
  }

  /** Return the recorded migration state after any injected observation failure. */
  async observeMigration() {
    this.#fail("observeMigration");
    return this.migration;
  }

  /** Mark the selected generation healthy without launching a process. */
  async startSelectedGeneration() {
    this.#fail("startSelectedGeneration");
    this.healthy = true;
  }

  /** Require the synthetic health flag after the configured failure boundary. */
  async verifySelectedGeneration() {
    this.#fail("verifySelectedGeneration");
    if (!this.healthy) throw new Error("SELECTED_GENERATION_UNHEALTHY");
  }

  /** Require committed migration before advancing the current generation. */
  async markTargetCurrent(target) {
    this.#fail("markTargetCurrent");
    if (this.migration !== "committed") {
      throw new Error("MIGRATION_NOT_COMMITTED");
    }
    this.currentGeneration = target.targetGeneration;
  }

  /** Require the stored backup identity and digest, then reset migration state. */
  async restoreVerifiedBackup(_target, backup) {
    this.#fail("restoreVerifiedBackup");
    if (
      this.backup === undefined ||
      backup.backupRef !== this.backup.backupRef ||
      backup.manifestDigest !== this.backup.manifestDigest
    ) {
      throw new Error("BACKUP_NOT_VERIFIED");
    }
    this.migration = "notStarted";
  }

  /** Restore both selected and current generation pointers to the predecessor. */
  async selectOldGeneration(target) {
    this.#fail("selectOldGeneration");
    this.selectedGeneration = target.oldGeneration;
    this.currentGeneration = target.oldGeneration;
  }

  /** Require a healthy generation before reopening admission. */
  async reopenAdmission() {
    this.#fail("reopenAdmission");
    if (!this.healthy) throw new Error("ADMISSION_REQUIRES_HEALTH");
    this.admissionOpen = true;
  }

  /** Consume the armed failure only when its exact method boundary is reached. */
  #fail(method) {
    if (this.failure?.method !== method) return;
    const { error } = this.failure;
    this.failure = undefined;
    throw error;
  }
}

/** Store upgrade records in memory with one global fail-fast exclusion lock. */
export class FakeUpgradeJournal {

  /** Initialize empty records and an unlocked journal. */
  constructor() {
    this.records = new Map();
    this.locked = false;
  }

  /** Reject concurrent work and release the lock after callback completion or failure. */
  async exclusive(_operationId, work) {
    if (this.locked) throw new Error("UPGRADE_OPERATION_LOCKED");
    this.locked = true;
    try {
      return await work();
    } finally {
      this.locked = false;
    }
  }

  /** Return a detached upgrade record or undefined. */
  async load(operationId) {
    const value = this.records.get(operationId);
    return value === undefined ? undefined : structuredClone(value);
  }

  /** Replace the detached record under its operation ID without a version comparison. */
  async save(record) {
    this.records.set(record.operationId, structuredClone(record));
  }
}
