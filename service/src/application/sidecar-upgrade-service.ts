/** Coordinate sidecar generation upgrades through a durable journal and idempotent backend effects. Recovery follows observed migration state so a committed schema change cannot silently return to the old binary. */
import type {
  SidecarUpgradePort,
  SidecarUpgradeTarget,
  UpgradeCheckpoint,
  UpgradeJournalPort,
  UpgradeJournalRecord,
} from "../ports/index.js";

export interface SidecarUpgradeServiceDependencies {
  readonly backend: SidecarUpgradePort;
  readonly journal: UpgradeJournalPort;
}

export type SidecarUpgradeResult =
  | {
      readonly status: "completed";
      readonly operationId: string;
      readonly generation: number;
    }
  | {
      readonly status: "rolledBack";
      readonly operationId: string;
      readonly generation: number;
    };

/**
 * Journalled coordinator for the data-sensitive half of a Mode A sidecar upgrade.
 *
 * Every effect is idempotent and every completed boundary is durably checkpointed.
 * Recovery observes migration truth instead of guessing from the last journal write:
 * a committed forward migration must continue on the new binary, while an incomplete
 * migration restores the verified backup before the old binary is selected.
 */
export class SidecarUpgradeService {
  readonly #backend: SidecarUpgradePort;
  readonly #journal: UpgradeJournalPort;

  /** Retain the native upgrade backend and journal that serializes each operation. */
  constructor(dependencies: SidecarUpgradeServiceDependencies) {
    this.#backend = dependencies.backend;
    this.#journal = dependencies.journal;
  }

  /** Verify a new release or resume the same recorded target under the operation’s exclusive journal lock. */
  async upgrade(target: SidecarUpgradeTarget): Promise<SidecarUpgradeResult> {
    validateTarget(target);
    return this.#journal.exclusive(target.operationId, async () => {
      const existing = await this.#journal.load(target.operationId);
      if (existing !== undefined) {
        assertSameTarget(existing, target);
        return this.#resume(existing);
      }

      await this.#backend.verifyRelease(target);
      const first = await this.#checkpoint(target, "releaseVerified");
      return this.#resume(first);
    });
  }

  /** Resume an existing journaled upgrade by operation ID; do not invent a replacement target. */
  async recover(operationId: string): Promise<SidecarUpgradeResult> {
    validateOperationId(operationId);
    return this.#journal.exclusive(operationId, async () => {
      const record = await this.#journal.load(operationId);
      if (record === undefined) {
        throw new Error("UPGRADE_OPERATION_NOT_FOUND");
      }
      return this.#resume(record);
    });
  }

  /** Advance recorded boundaries in order, journaling migration start before execution and flagging failures that require migration reconciliation. */
  async #resume(
    initial: UpgradeJournalRecord,
  ): Promise<SidecarUpgradeResult> {
    let record = initial;
    try {
      for (;;) {
        switch (record.checkpoint) {
          case "releaseVerified":
            await this.#backend.stageRelease(record);
            record = await this.#advance(record, "releaseStaged");
            break;
          case "releaseStaged":
            await this.#backend.quiesce(record);
            record = await this.#advance(record, "quiesced");
            break;
          case "quiesced": {
            const backup = await this.#backend.createVerifiedBackup(record);
            record = await this.#advance(record, "backupVerified", { backup });
            break;
          }
          case "backupVerified":
            await this.#backend.stopOldGeneration(record);
            record = await this.#advance(record, "oldGenerationStopped");
            break;
          case "oldGenerationStopped":
            await this.#backend.selectTargetGeneration(record);
            record = await this.#advance(
              record,
              "targetGenerationSelected",
            );
            break;
          case "targetGenerationSelected":
            record = await this.#advance(record, "migrationStarted");
            await this.#backend.migrateForward(record);
            if (
              (await this.#backend.observeMigration(record)) !== "committed"
            ) {
              throw new Error("UPGRADE_MIGRATION_NOT_COMMITTED");
            }
            record = await this.#advance(record, "migrationCommitted");
            break;
          case "migrationStarted":
          case "recoveryRequired":
            return this.#reconcileMigration(record);
          case "migrationCommitted":
            await this.#backend.startSelectedGeneration(record);
            record = await this.#advance(record, "targetGenerationStarted");
            break;
          case "targetGenerationStarted":
            await this.#backend.verifySelectedGeneration(record);
            record = await this.#advance(
              record,
              "targetGenerationHealthy",
            );
            break;
          case "targetGenerationHealthy":
            await this.#backend.markTargetCurrent(record);
            record = await this.#advance(
              record,
              "targetGenerationCurrent",
            );
            break;
          case "targetGenerationCurrent":
            await this.#backend.reopenAdmission(record);
            record = await this.#advance(record, "completed");
            break;
          case "completed":
            return {
              status: "completed",
              operationId: record.operationId,
              generation: record.targetGeneration,
            };
          case "rolledBack":
            return {
              status: "rolledBack",
              operationId: record.operationId,
              generation: record.oldGeneration,
            };
        }
      }
    } catch (error) {
      if (requiresMigrationReconciliation(record.checkpoint)) {
        await this.#journal.save({
          ...record,
          checkpoint: "recoveryRequired",
          failureCode: stableFailureCode(error),
        });
      }
      throw error;
    }
  }

  /** Continue forward after a committed migration; otherwise restore the verified backup before selecting and reopening the old generation. */
  async #reconcileMigration(
    record: UpgradeJournalRecord,
  ): Promise<SidecarUpgradeResult> {
    const migration = await this.#backend.observeMigration(record);
    if (migration === "committed") {
      const committed = await this.#advance(record, "migrationCommitted");
      return this.#resume(committed);
    }
    if (record.backup === undefined) {
      throw new Error("UPGRADE_VERIFIED_BACKUP_MISSING");
    }

    await this.#backend.restoreVerifiedBackup(record, record.backup);
    await this.#backend.selectOldGeneration(record);
    await this.#backend.startSelectedGeneration(record);
    await this.#backend.verifySelectedGeneration(record);
    await this.#backend.reopenAdmission(record);
    const rolledBack = await this.#advance(record, "rolledBack");
    return {
      status: "rolledBack",
      operationId: rolledBack.operationId,
      generation: rolledBack.oldGeneration,
    };
  }

  /** Persist the initial target and verified-release boundary before staging begins. */
  async #checkpoint(
    target: SidecarUpgradeTarget,
    checkpoint: UpgradeCheckpoint,
  ): Promise<UpgradeJournalRecord> {
    const record: UpgradeJournalRecord = { ...target, checkpoint };
    await this.#journal.save(record);
    return record;
  }

  /** Save the next boundary, retaining the verified backup for later reconciliation. */
  async #advance(
    record: UpgradeJournalRecord,
    checkpoint: UpgradeCheckpoint,
    additions?: Pick<UpgradeJournalRecord, "backup">,
  ): Promise<UpgradeJournalRecord> {
    const next: UpgradeJournalRecord = {
      ...record,
      checkpoint,
      ...(additions?.backup === undefined
        ? {}
        : { backup: additions.backup }),
    };
    await this.#journal.save(next);
    return next;
  }
}

/** Identify checkpoints where recovery must inspect migration truth before choosing a generation. */
function requiresMigrationReconciliation(
  checkpoint: UpgradeCheckpoint,
): boolean {
  return [
    "migrationStarted",
    "migrationCommitted",
    "targetGenerationStarted",
    "targetGenerationHealthy",
    "targetGenerationCurrent",
    "recoveryRequired",
  ].includes(checkpoint);
}

/** Retain only bounded symbolic errors in the journal, replacing arbitrary exception text with a generic code. */
function stableFailureCode(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)) {
    return error.message;
  }
  return "UPGRADE_OPERATION_FAILED";
}

/** Require a strictly newer generation, positive schema version and bounded portable service-version label. */
function validateTarget(target: SidecarUpgradeTarget): void {
  validateOperationId(target.operationId);
  if (
    !Number.isSafeInteger(target.oldGeneration) ||
    target.oldGeneration < 0 ||
    !Number.isSafeInteger(target.targetGeneration) ||
    target.targetGeneration <= target.oldGeneration ||
    !Number.isSafeInteger(target.targetSchemaVersion) ||
    target.targetSchemaVersion < 1 ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/.test(target.targetServiceVersion)
  ) {
    throw new Error("INVALID_UPGRADE_TARGET");
  }
}

/** Admit a bounded portable operation key suitable for journal lookup and locking. */
function validateOperationId(operationId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(operationId)) {
    throw new Error("INVALID_UPGRADE_OPERATION_ID");
  }
}

/** Reject reuse of an operation ID for different generation, binary-version or schema coordinates. */
function assertSameTarget(
  record: UpgradeJournalRecord,
  target: SidecarUpgradeTarget,
): void {
  if (
    record.oldGeneration !== target.oldGeneration ||
    record.targetGeneration !== target.targetGeneration ||
    record.targetServiceVersion !== target.targetServiceVersion ||
    record.targetSchemaVersion !== target.targetSchemaVersion
  ) {
    throw new Error("UPGRADE_IDEMPOTENCY_CONFLICT");
  }
}
