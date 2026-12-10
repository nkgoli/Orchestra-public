/**
 * ADR-027 §1/§2/§3 — how backups and restores are presented.
 *
 * The mechanics live in the service (`ModeABackupService`). What lives here is the honesty
 * layer, and the two rules it exists to hold:
 *
 *   - a database-only backup is never labelled complete. That lie is discovered during a
 *     restore, which is exactly when it cannot be fixed (§1);
 *   - a restore is a recorded discontinuity, not time travel. External effects already
 *     emitted are never presented as reversed (§3).
 */

/** Mirrors the service's `ArtifactBackupManifest.coverage`. */
export type BackupCoverage = "database_only" | "database_and_artifacts";

export interface BackupSummary {
  readonly backupId: string;
  readonly createdAt: string;
  readonly coverage: BackupCoverage;
  readonly schemaVersion: string;
  readonly serviceVersion: string;
  /** Server-evaluated; a held backup cannot be destroyed by a restore (§2). */
  readonly underLegalHold: boolean;
}

/**
 * The label for a backup kind. There is deliberately no path that yields "complete" for a
 * database-only backup.
 */
export function backupKindLabel(coverage: BackupCoverage): string {
  return coverage === "database_and_artifacts"
    ? "Complete project backup"
    : "Orchestration state only — artifact files not included";
}

/** Recognize artifact-inclusive coverage so state-only backups cannot be presented as complete. */
export function isCompleteBackup(coverage: BackupCoverage): boolean {
  return coverage === "database_and_artifacts";
}

export type RestoreRefusal =
  | "legalHold"
  | "schemaNewerThanService"
  | "unverified"
  | "notConfirmed";

export interface RestorePreconditions {
  readonly backup: BackupSummary;
  /** The running service's schema version. */
  readonly serviceSchemaVersion: string;
  /** Whether the backup's integrity has been verified by the service. */
  readonly verified: boolean;
  /** Whether the user completed the destructive confirmation (§2). */
  readonly confirmed: boolean;
  /** Compare two schema versions: negative when left is older. */
  readonly compareSchema: (left: string, right: string) => number;
}

/**
 * Decide whether a restore may proceed, or why not.
 *
 * Every refusal leaves the current version running; none of them is a warning the user can
 * click through.
 */
export function refuseRestoreReason(
  preconditions: RestorePreconditions,
): RestoreRefusal | undefined {
  if (!preconditions.verified) return "unverified";
  if (preconditions.backup.underLegalHold) return "legalHold";
  // Forward-only, consistent with ADR-021 §7 and ADR-025 §5: a backup newer than the
  // running service is refused, and the service is upgraded first.
  if (
    preconditions.compareSchema(
      preconditions.backup.schemaVersion,
      preconditions.serviceSchemaVersion,
    ) > 0
  ) {
    return "schemaNewerThanService";
  }
  if (!preconditions.confirmed) return "notConfirmed";
  return undefined;
}

/**
 * The consequences a restore confirmation must state (§2).
 *
 * Returned as data rather than prose so the copy cannot drift away from the rules, and so
 * a test can assert the discontinuity warning is present.
 */
export interface RestoreConsequences {
  readonly destroysCommittedHistorySince: string;
  readonly takesPreRestoreSafetyBackup: true;
  readonly externalEffectsNotReversed: true;
  readonly coverage: BackupCoverage;
}

/** Build the confirmation facts from the selected backup, preserving the safety-backup and irreversible-external-effects notices. */
export function restoreConsequences(backup: BackupSummary): RestoreConsequences {
  return {
    // Everything committed after the backup was taken is not in it.
    destroysCommittedHistorySince: backup.createdAt,
    // §2: a mistaken restore must itself be recoverable.
    takesPreRestoreSafetyBackup: true,
    // §3: spend, commits, messages, approvals, and notifications already emitted stand.
    externalEffectsNotReversed: true,
    coverage: backup.coverage,
  };
}

/**
 * A completed restore's discontinuity record (§3).
 *
 * The client renders the interval as a gap; it never presents restored state as continuous
 * history, and it never infers this record — it is server-supplied.
 */
export interface RestoreDiscontinuity {
  readonly restoredBy: string;
  readonly restoredAt: string;
  readonly backupId: string;
  readonly backupCreatedAt: string;
  readonly storeGenerationBefore: number;
  readonly storeGenerationAfter: number;
}

/** Describe the recorded local-history gap after restore without claiming that external effects were undone. */
export function discontinuityGapLabel(record: RestoreDiscontinuity): string {
  return (
    `Committed history between ${record.backupCreatedAt} and ${record.restoredAt} ` +
    `is no longer held locally. Effects already sent were not reversed.`
  );
}
