/** Present backup coverage, restore consequences and definition-transfer callbacks with the current destination scope. */

import { memo, useState, type ReactNode } from "react";
import {
  backupKindLabel,
  isCompleteBackup,
  refuseRestoreReason,
  restoreConsequences,
  type BackupSummary,
} from "../core/backup.js";
import type { ScopeDescriptor } from "../core/scope.js";

export interface SettingsDataOperationsProps {
  readonly projectBackup?: ReactNode;
  readonly projectStorage?: ReactNode;
  readonly backups: readonly BackupSummary[];
  readonly serviceSchemaVersion: string;
  readonly compareSchema: (left: string, right: string) => number;
  /** Live scope, re-rendered in every destination-writing confirmation (ADR-027 §1). */
  readonly scope: ScopeDescriptor | undefined;
  readonly onCreateBackup?: (coverage: BackupSummary["coverage"]) => void;
  readonly onRestore?: (backupId: string) => void;
  readonly onExportDefinition?: () => void;
  readonly onChooseImportFile?: () => void;
}

/**
 * Settings → local data operations (Plan §2.0, ADR-027).
 *
 * The renderer holds no filesystem path: choosing a destination or a source goes through
 * the ADR-021 §3 shell ports, and the service writes and reads the bytes (§6).
 */
function SettingsDataOperationsView({
  projectBackup,
  projectStorage,
  backups,
  serviceSchemaVersion,
  compareSchema,
  scope,
  onCreateBackup,
  onRestore,
  onExportDefinition,
  onChooseImportFile,
}: SettingsDataOperationsProps) {
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  const backupAvailable =
    onCreateBackup !== undefined && onRestore !== undefined;

  return (
    <section className="settings-data" aria-label="Data operations">
      {projectStorage}
      {projectBackup ?? <section aria-label="Backups">
        <h3>Backups</h3>
        {/* Say what protects the data today instead of showing controls that cannot work. */}
        {!backupAvailable ? (
          <p className="settings-data__unavailable" role="status">
            Orchestra saves a copy of its database before an update changes it, and puts that copy
            back if the update fails. Making or restoring your own backups here isn&apos;t available yet.
          </p>
        ) : (
        <div className="settings-data__actions">
          <button
            type="button"
            disabled={!backupAvailable}
            onClick={() => onCreateBackup?.("database_and_artifacts")}
            data-testid="create-complete-backup"
          >
            Create complete backup
          </button>
          <button
            type="button"
            disabled={!backupAvailable}
            onClick={() => onCreateBackup?.("database_only")}
            data-testid="create-state-backup"
          >
            Create orchestration-state backup
          </button>
        </div>
        )}

        <ul className="settings-data__backups">
          {backups.map((backup) => {
            const refusal = refuseRestoreReason({
              backup,
              serviceSchemaVersion,
              verified: true,
              confirmed: confirming === backup.backupId,
              compareSchema,
            });
            const consequences = restoreConsequences(backup);
            return (
              <li key={backup.backupId} data-testid={`backup-${backup.backupId}`}>
                <span>{backup.createdAt}</span>
                {/*
                  §1: the kind is always stated. There is no path that labels a
                  database-only backup "complete".
                */}
                <span data-testid={`backup-kind-${backup.backupId}`}>
                  {backupKindLabel(backup.coverage)}
                </span>
                {!isCompleteBackup(backup.coverage) && (
                  <span data-testid={`backup-incomplete-${backup.backupId}`}>
                    Restoring this will not recover artifact files.
                  </span>
                )}

                {confirming === backup.backupId ? (
                  <div
                    className="settings-data__confirm"
                    role="group"
                    aria-label="Confirm restore"
                    data-testid={`confirm-${backup.backupId}`}
                  >
                    {/* Exact scope, re-rendered live rather than remembered (UI-102). */}
                    <p data-testid={`confirm-scope-${backup.backupId}`}>
                      {scope === undefined
                        ? "Scope unavailable — restore is disabled."
                        : `${scope.organization} / ${scope.environment} / ${scope.projectName} (${scope.dataClassification})`}
                    </p>
                    <p data-testid={`confirm-consequences-${backup.backupId}`}>
                      Committed history since {consequences.destroysCommittedHistorySince}{" "}
                      will be destroyed. A safety backup of the current state is taken
                      first. Work already sent — spend, commits, messages, approvals, and
                      notifications — is not reversed.
                    </p>
                    <button
                      type="button"
                      disabled={
                        refusal !== undefined ||
                        scope === undefined ||
                        onRestore === undefined
                      }
                      onClick={() => onRestore?.(backup.backupId)}
                      data-testid={`confirm-restore-${backup.backupId}`}
                    >
                      Restore and destroy newer history
                    </button>
                    <button type="button" onClick={() => setConfirming(undefined)}>
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirming(backup.backupId)}
                    data-testid={`restore-${backup.backupId}`}
                  >
                    Restore…
                  </button>
                )}

                {/* Refusals are stated, not hidden behind a disabled control. */}
                {refusal === "legalHold" && (
                  <span role="alert" data-testid={`refusal-${backup.backupId}`}>
                    Restore is blocked: this backup is under legal hold.
                  </span>
                )}
                {refusal === "schemaNewerThanService" && (
                  <span role="alert" data-testid={`refusal-${backup.backupId}`}>
                    Restore is blocked: this backup is newer than the running service.
                    Upgrade first.
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </section>}

      <section aria-label="Project definition">
        <h3>Project definition</h3>
        <p>
          Configuration only — no runs, messages, work items, or credentials are included.
        </p>
        {onExportDefinition !== undefined && (
          <button type="button" onClick={onExportDefinition} data-testid="export-definition">
            Export definition…
          </button>
        )}
        <button
          type="button"
          disabled={onChooseImportFile === undefined}
          onClick={onChooseImportFile}
          data-testid="import-definition"
        >
          Import definition…
        </button>
      </section>
    </section>
  );
}

export const SettingsDataOperations = memo(SettingsDataOperationsView);
