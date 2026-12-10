/** Implement database backup, forward migration and interrupted-restore recovery for sidecar upgrades. Native release and process operations are delegated to the injected release adapter. */
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  MigrationObservation,
  SidecarUpgradePort,
  SidecarUpgradeTarget,
  VerifiedUpgradeBackup,
} from "../../ports/index.js";
import type { ModeABackupService } from "../artifacts/index.js";

export interface SidecarReleaseOperations {
  verifyRelease(target: SidecarUpgradeTarget): Promise<void>;
  stageRelease(target: SidecarUpgradeTarget): Promise<void>;
  quiesce(target: SidecarUpgradeTarget): Promise<void>;
  stopOldGeneration(target: SidecarUpgradeTarget): Promise<void>;
  selectTargetGeneration(target: SidecarUpgradeTarget): Promise<void>;
  startSelectedGeneration(target: SidecarUpgradeTarget): Promise<void>;
  verifySelectedGeneration(target: SidecarUpgradeTarget): Promise<void>;
  markTargetCurrent(target: SidecarUpgradeTarget): Promise<void>;
  selectOldGeneration(target: SidecarUpgradeTarget): Promise<void>;
  reopenAdmission(target: SidecarUpgradeTarget): Promise<void>;
}

export interface SqliteForwardMigration {
  readonly fromVersion: number;
  readonly toVersion: number;
  apply(database: DatabaseSync): void;
}

export interface ModeASidecarUpgradeOptions {
  readonly databasePath: string;
  readonly backupRoot: string;
  readonly backup: ModeABackupService;
  readonly release: SidecarReleaseOperations;
  readonly migrations: readonly SqliteForwardMigration[];
  readonly now: () => string;
  /** Kill-test seam immediately before the SQLite migration transaction commits. */
  readonly beforeMigrationCommit?: () => void;
}

/**
 * Production Mode A backend: native release/process effects stay behind the injected
 * shell port, while SQLite backup, forward migration, observation, and restore stay in
 * the sidecar-owned storage adapter.
 */
export class ModeASidecarUpgradeBackend implements SidecarUpgradePort {
  readonly #options: ModeASidecarUpgradeOptions;

  /** Bind database/backup locations, migration catalog and native release operations for this upgrade backend. */
  constructor(options: ModeASidecarUpgradeOptions) {
    this.#options = options;
  }

  /** Delegate release trust verification before staging or changing the database. */
  verifyRelease(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.verifyRelease(target);
  }

  /** Delegate payload staging to the configured release adapter. */
  stageRelease(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.stageRelease(target);
  }

  /** Delegate admission closure and quiescence before the upgrade takes its database backup. */
  quiesce(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.quiesce(target);
  }

  /** Reuse the operation-derived backup only after digest/integrity checks, otherwise create a database-only backup and bind its manifest. */
  async createVerifiedBackup(
    target: SidecarUpgradeTarget,
  ): Promise<VerifiedUpgradeBackup> {
    const backupId = `upgrade-${createHash("sha256")
      .update(target.operationId)
      .digest("hex")
      .slice(0, 40)}`;
    const existing = await readVerifiedBackup(
      this.#options.backupRoot,
      backupId,
    );
    if (existing !== undefined) return existing;
    const result = await this.#options.backup.create({
      backupId,
      createdAt: this.#options.now(),
      includeArtifacts: false,
    });
    const manifestBytes = await readFile(join(result.path, "manifest.json"));
    return {
      backupRef: backupId,
      manifestDigest: digest(manifestBytes),
    };
  }

  /** Delegate stopping the old generation before selecting and migrating the target. */
  stopOldGeneration(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.stopOldGeneration(target);
  }

  /** Delegate selection of the admitted target generation. */
  selectTargetGeneration(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.selectTargetGeneration(target);
  }

  /** Apply the unique forward migration path in one immediate SQLite transaction; refuse schema downgrades and close the database on every exit. */
  async migrateForward(target: SidecarUpgradeTarget): Promise<void> {
    const database = new DatabaseSync(resolve(this.#options.databasePath));
    try {
      const current = userVersion(database);
      if (current === target.targetSchemaVersion) return;
      if (current > target.targetSchemaVersion) {
        throw new Error("SCHEMA_DOWNGRADE_REFUSED");
      }
      const path = migrationPath(
        current,
        target.targetSchemaVersion,
        this.#options.migrations,
      );
      database.exec("BEGIN IMMEDIATE");
      try {
        for (const migration of path) {
          migration.apply(database);
          database.exec(`PRAGMA user_version = ${migration.toVersion}`);
        }
        this.#options.beforeMigrationCommit?.();
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } finally {
      database.close();
    }
  }

  /** Read the committed schema version, using restore intermediates to distinguish a missing live database from interrupted recovery. */
  async observeMigration(
    target: SidecarUpgradeTarget,
  ): Promise<MigrationObservation> {
    const live = resolve(this.#options.databasePath);
    if (!(await exists(live))) {
      const backupRef = `upgrade-${createHash("sha256")
        .update(target.operationId)
        .digest("hex")
        .slice(0, 40)}`;
      if (
        (await exists(`${live}.${backupRef}.restore`)) ||
        (await exists(`${live}.${backupRef}.displaced`))
      ) {
        return "incomplete";
      }
      throw new Error("UPGRADE_DATABASE_MISSING");
    }
    const database = new DatabaseSync(live, {
      readOnly: true,
    });
    try {
      const version = userVersion(database);
      if (version === target.targetSchemaVersion) return "committed";
      return version < target.targetSchemaVersion
        ? "notStarted"
        : "incomplete";
    } finally {
      database.close();
    }
  }

  /** Delegate starting the selected generation after migration or restoration. */
  startSelectedGeneration(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.startSelectedGeneration(target);
  }

  /** Delegate health verification of the selected generation. */
  verifySelectedGeneration(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.verifySelectedGeneration(target);
  }

  /** Delegate recording the verified target as current. */
  markTargetCurrent(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.markTargetCurrent(target);
  }

  /** Recheck the manifest, database digest and SQLite integrity, then resume or perform the temporary/displaced-file swap without trusting an incomplete promotion. */
  async restoreVerifiedBackup(
    _target: SidecarUpgradeTarget,
    backup: VerifiedUpgradeBackup,
  ): Promise<void> {
    validateBackupRef(backup.backupRef);
    const backupRoot = resolve(this.#options.backupRoot);
    const backupDirectory = resolve(backupRoot, backup.backupRef);
    if (dirname(backupDirectory) !== backupRoot) {
      throw new Error("UPGRADE_BACKUP_INVALID");
    }
    const manifestBytes = await readFile(
      join(backupDirectory, "manifest.json"),
    );
    if (digest(manifestBytes) !== backup.manifestDigest) {
      throw new Error("UPGRADE_BACKUP_INVALID");
    }
    const manifest = parseBackupManifest(
      JSON.parse(manifestBytes.toString("utf8")) as unknown,
    );
    const backupDatabase = join(backupDirectory, manifest.databaseFile);
    const bytes = await readFile(backupDatabase);
    if (digest(bytes) !== manifest.databaseDigest) {
      throw new Error("UPGRADE_BACKUP_INVALID");
    }
    verifyIntegrity(backupDatabase);

    const live = resolve(this.#options.databasePath);
    const temporary = `${live}.${backup.backupRef}.restore`;
    const displaced = `${live}.${backup.backupRef}.displaced`;
    if ((await fileDigest(live)) === manifest.databaseDigest) {
      verifyIntegrity(live);
      await rm(temporary, { force: true });
      await rm(displaced, { force: true });
      return;
    }
    if (!(await exists(live))) {
      if ((await fileDigest(temporary)) === manifest.databaseDigest) {
        verifyIntegrity(temporary);
        await rename(temporary, live);
        await rm(displaced, { force: true });
        return;
      }
      if (await exists(displaced)) {
        await rename(displaced, live);
      } else {
        throw new Error("UPGRADE_RESTORE_STATE_INVALID");
      }
    } else if (await exists(displaced)) {
      // A previous restore reached the swap but did not leave a valid promoted database.
      // Prefer the displaced live store, then retry from the already-verified backup.
      await rm(live, { force: true });
      await rename(displaced, live);
    }
    await rm(temporary, { force: true });
    await copyFile(backupDatabase, temporary);
    verifyIntegrity(temporary);
    await rename(live, displaced);
    try {
      await rename(temporary, live);
    } catch (error) {
      await rename(displaced, live);
      throw error;
    }
    await rm(displaced, { force: true });
  }

  /** Delegate selection of the previous generation during rollback. */
  selectOldGeneration(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.selectOldGeneration(target);
  }

  /** Delegate reopening work admission after the selected generation is ready. */
  reopenAdmission(target: SidecarUpgradeTarget): Promise<void> {
    return this.#options.release.reopenAdmission(target);
  }
}

/** Build a single advancing path from the current schema to the target, rejecting duplicate starts, gaps and overshoots. */
function migrationPath(
  from: number,
  target: number,
  migrations: readonly SqliteForwardMigration[],
): readonly SqliteForwardMigration[] {
  const byFrom = new Map<number, SqliteForwardMigration>();
  for (const migration of migrations) {
    if (
      !Number.isSafeInteger(migration.fromVersion) ||
      !Number.isSafeInteger(migration.toVersion) ||
      migration.toVersion <= migration.fromVersion ||
      byFrom.has(migration.fromVersion)
    ) {
      throw new Error("INVALID_MIGRATION_CATALOG");
    }
    byFrom.set(migration.fromVersion, migration);
  }
  const path: SqliteForwardMigration[] = [];
  let version = from;
  while (version < target) {
    const migration = byFrom.get(version);
    if (
      migration === undefined ||
      migration.toVersion > target
    ) {
      throw new Error("MIGRATION_PATH_UNAVAILABLE");
    }
    path.push(migration);
    version = migration.toVersion;
  }
  return path;
}

/** Read and validate SQLite’s persisted nonnegative schema version. */
function userVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as
    | Record<string, unknown>
    | undefined;
  const value = row === undefined ? undefined : Object.values(row)[0];
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error("SQLITE_SCHEMA_VERSION_INVALID");
  }
  return value as number;
}

/** Require SQLite integrity_check to return ok and always close the read-only handle. */
function verifyIntegrity(path: string): void {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database.prepare("PRAGMA integrity_check").get() as
      | Record<string, unknown>
      | undefined;
    if (row === undefined || Object.values(row)[0] !== "ok") {
      throw new Error("UPGRADE_BACKUP_INVALID");
    }
  } finally {
    database.close();
  }
}

/** Accept only the fixed service.db backup filename and a SHA-256 database digest. */
function parseBackupManifest(value: unknown): {
  readonly databaseFile: string;
  readonly databaseDigest: string;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("UPGRADE_BACKUP_INVALID");
  }
  const record = value as Record<string, unknown>;
  if (
    record["databaseFile"] !== "service.db" ||
    typeof record["databaseDigest"] !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(record["databaseDigest"])
  ) {
    throw new Error("UPGRADE_BACKUP_INVALID");
  }
  return {
    databaseFile: record["databaseFile"],
    databaseDigest: record["databaseDigest"],
  };
}

/** Require a single bounded backup directory name before resolving it under the backup root. */
function validateBackupRef(value: string): void {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) ||
    basename(value) !== value
  ) {
    throw new Error("UPGRADE_BACKUP_INVALID");
  }
}

/** Produce the prefixed SHA-256 spelling used by backup manifests and journal receipts. */
function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Reuse an existing backup only after its manifest, database digest and SQLite integrity agree. */
async function readVerifiedBackup(
  backupRoot: string,
  backupRef: string,
): Promise<VerifiedUpgradeBackup | undefined> {
  const directory = join(resolve(backupRoot), backupRef);
  let manifestBytes: Buffer;
  try {
    manifestBytes = await readFile(join(directory, "manifest.json"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  const manifest = parseBackupManifest(
    JSON.parse(manifestBytes.toString("utf8")) as unknown,
  );
  const databasePath = join(directory, manifest.databaseFile);
  if (digest(await readFile(databasePath)) !== manifest.databaseDigest) {
    throw new Error("UPGRADE_BACKUP_INVALID");
  }
  verifyIntegrity(databasePath);
  return {
    backupRef,
    manifestDigest: digest(manifestBytes),
  };
}

/** Match a typed filesystem failure when distinguishing absent backups or restore files. */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === code
  );
}

/** Return false only for absence; propagate access and other filesystem failures. */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

/** Hash an existing recovery file, returning undefined only when it is absent. */
async function fileDigest(path: string): Promise<string | undefined> {
  try {
    return digest(await readFile(path));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}
