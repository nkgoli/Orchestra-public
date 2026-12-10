/** Compose the development lifecycle helper with file-backed confirmation, release selection and SQLite recovery. Release-build signature trust is supplied separately by the native shell. */
import { join } from "node:path";
import {
  SidecarLifecycleHelper,
  SidecarUpgradeService,
} from "../../application/index.js";
import { ModeABackupService } from "../artifacts/index.js";
import { FileDevelopmentReleaseOperations } from "./development-release-operations.js";
import {
  FileLifecycleConfirmation,
  FileStagedUpgradeCatalog,
} from "./file-helper-authority.js";
import { FileUpgradeJournal } from "./file-upgrade-journal.js";
import {
  ModeASidecarUpgradeBackend,
  type ModeASidecarUpgradeOptions,
} from "./mode-a-upgrade-backend.js";

export interface DevelopmentLifecycleCompositionOptions {
  readonly dataRoot: string;
  readonly backend?: ModeASidecarUpgradeOptions;
}

/**
 * Composition root used by the Development lifecycle-helper executable.
 *
 * The packaged Development sidecar invokes this root for its fixed lifecycle command.
 * Release trust remains a distinct fail-closed native composition.
 */
export function createDevelopmentSidecarLifecycleHelper(
  options: DevelopmentLifecycleCompositionOptions,
): SidecarLifecycleHelper {
  const databasePath = join(options.dataRoot, "orchestra.db");
  const backupRoot = join(options.dataRoot, "backups");
  const backend =
    options.backend ??
    ({
      databasePath,
      backupRoot,
      backup: new ModeABackupService({
        databasePath,
        artifactDataRoot: join(options.dataRoot, "artifacts"),
        backupRoot,
        keys: {
          /** Refuse artifact decryption in this database-only upgrade backup composition. */
          async resolveKey(): Promise<Uint8Array> {
            throw new Error("ARTIFACT_KEY_UNAVAILABLE");
          },
        },
        quiescer: {

          /** Run within the lifecycle helper’s existing upgrade exclusion; this adapter adds no independent lock. */
          async exclusive<T>(work: () => Promise<T>): Promise<T> {
            return work();
          },
        },
      }),
      release: new FileDevelopmentReleaseOperations(options.dataRoot),
      migrations: [
        {
          fromVersion: 0,
          toVersion: 1,

          /** Create this development schema marker inside the backend’s forward-migration transaction. */
          apply(database): void {
            database.exec(
              "CREATE TABLE IF NOT EXISTS orchestra_schema_v1 (applied INTEGER NOT NULL DEFAULT 1)",
            );
          },
        },
        {
          fromVersion: 1,
          toVersion: 2,

          /** Create this development schema marker inside the backend’s forward-migration transaction. */
          apply(database): void {
            database.exec(
              "CREATE TABLE IF NOT EXISTS orchestra_schema_v2 (applied INTEGER NOT NULL DEFAULT 1)",
            );
          },
        },
      ],
      now: () => new Date().toISOString(),
      ...(process.env["ORCHESTRA_UPGRADE_KILL_BEFORE_COMMIT"] === "1"
        ? {

            /** Exercise crash recovery by terminating the helper before the migration transaction commits. */
            beforeMigrationCommit(): void {
              process.kill(process.pid, "SIGKILL");
            },
          }
        : {}),
    } satisfies ModeASidecarUpgradeOptions);
  return new SidecarLifecycleHelper({
    confirmations: new FileLifecycleConfirmation(options.dataRoot),
    stagedUpgrades: new FileStagedUpgradeCatalog(options.dataRoot),
    upgrades: new SidecarUpgradeService({
      backend: new ModeASidecarUpgradeBackend(backend),
      journal: new FileUpgradeJournal(join(options.dataRoot, "upgrade-journal")),
    }),
  });
}
