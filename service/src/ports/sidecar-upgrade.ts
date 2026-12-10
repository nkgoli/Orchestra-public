/**
 * Data-safety half of the local sidecar upgrade contract (ADR-002, ADR-021 §7).
 *
 * The desktop shell owns installed binaries. The sidecar owns writer quiescence,
 * SQLite backup/migration, and health. This port is the narrow maintenance boundary
 * between those authorities; implementations must make every method idempotent.
 */

/** Distinguishes an untouched schema, interrupted migration and committed migration during recovery. */
export type MigrationObservation =
  | "notStarted"
  | "incomplete"
  | "committed";

/** Binds one upgrade operation to its old and target binary generations and target schema. */
export interface SidecarUpgradeTarget {
  readonly operationId: string;
  readonly oldGeneration: number;
  readonly targetGeneration: number;
  readonly targetServiceVersion: string;
  readonly targetSchemaVersion: number;
}

/** Identifies the verified backup and manifest digest required for restoration. */
export interface VerifiedUpgradeBackup {
  readonly backupRef: string;
  readonly manifestDigest: string;
}

/** Exposes the idempotent maintenance steps coordinated by the upgrade journal. */
export interface SidecarUpgradePort {
  /** Verifies the selected release before staging or changing the running generation. */
  verifyRelease(target: SidecarUpgradeTarget): Promise<void>;
  /** Prepares the verified release without yet selecting it as current. */
  stageRelease(target: SidecarUpgradeTarget): Promise<void>;
  /** Stops new writer admission before backup and generation changes. */
  quiesce(target: SidecarUpgradeTarget): Promise<void>;
  /** Captures and verifies recoverable sidecar data before migration begins. */
  createVerifiedBackup(
    target: SidecarUpgradeTarget,
  ): Promise<VerifiedUpgradeBackup>;
  /** Stops the previous service generation after data is safe for transition. */
  stopOldGeneration(target: SidecarUpgradeTarget): Promise<void>;
  /** Selects the target binary generation for migration and startup. */
  selectTargetGeneration(target: SidecarUpgradeTarget): Promise<void>;
  /** Applies the target schema migration under the upgrade operation. */
  migrateForward(target: SidecarUpgradeTarget): Promise<void>;
  /** Reads migration state so recovery can distinguish committed work from an interrupted step. */
  observeMigration(target: SidecarUpgradeTarget): Promise<MigrationObservation>;
  /** Starts whichever generation the upgrade state has explicitly selected. */
  startSelectedGeneration(target: SidecarUpgradeTarget): Promise<void>;
  /** Checks the selected generation before marking the target current. */
  verifySelectedGeneration(target: SidecarUpgradeTarget): Promise<void>;
  /** Records the healthy target as the current installed generation. */
  markTargetCurrent(target: SidecarUpgradeTarget): Promise<void>;
  /** Restores the exact verified backup when the upgrade recovery path requires rollback. */
  restoreVerifiedBackup(
    target: SidecarUpgradeTarget,
    backup: VerifiedUpgradeBackup,
  ): Promise<void>;
  /** Re-selects the prior binary generation for rollback startup. */
  selectOldGeneration(target: SidecarUpgradeTarget): Promise<void>;
  /** Resumes normal admission after successful upgrade or completed rollback. */
  reopenAdmission(target: SidecarUpgradeTarget): Promise<void>;
}

/** Names durable transition points used to resume or roll back an interrupted upgrade. */
export type UpgradeCheckpoint =
  | "releaseVerified"
  | "releaseStaged"
  | "quiesced"
  | "backupVerified"
  | "oldGenerationStopped"
  | "targetGenerationSelected"
  | "migrationStarted"
  | "migrationCommitted"
  | "targetGenerationStarted"
  | "targetGenerationHealthy"
  | "targetGenerationCurrent"
  | "completed"
  | "recoveryRequired"
  | "rolledBack";

/** Retains the last checkpoint with backup custody and an optional closed failure code. */
export interface UpgradeJournalRecord extends SidecarUpgradeTarget {
  readonly checkpoint: UpgradeCheckpoint;
  readonly backup?: VerifiedUpgradeBackup;
  readonly failureCode?: string;
}

/** Serializes upgrade work and persists restart-visible progress independently of maintenance effects. */
export interface UpgradeJournalPort {

  /** Runs the operation under exclusive journal coordination. */
  exclusive<T>(operationId: string, work: () => Promise<T>): Promise<T>;
  /** Reads the retained checkpoint for an upgrade operation. */
  load(operationId: string): Promise<UpgradeJournalRecord | undefined>;
  /** Persists the next recoverable checkpoint after its associated transition. */
  save(record: UpgradeJournalRecord): Promise<void>;
}
