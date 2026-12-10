/** Explicit Mode A backup of Orchestra’s SQLite state and optional encrypted artifacts. Quiescence spans database/artifact capture; a verified manifest is written before promoting the temporary backup. */
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ArtifactVersion } from "../../domain/index.js";
import type { ArtifactEncryptionKeyProvider } from "./encrypted-file-blob-store.js";
import { EncryptedFileArtifactBlobStore } from "./encrypted-file-blob-store.js";

export interface BackupQuiescer {

  exclusive<T>(work: () => Promise<T>): Promise<T>;
}

export interface ArtifactBackupManifest {
  readonly backupId: string;
  readonly createdAt: string;
  readonly coverage: "database_only" | "database_and_artifacts";
  readonly databaseFile: string;
  readonly databaseDigest: string;
  readonly sqliteIntegrity: "ok";
  readonly artifactVersions: readonly {
    readonly artifactId: string;
    readonly versionId: string;
    readonly opaqueContentRef: string;
    readonly contentDigest: string;
    readonly byteLength: number;
  }[];
}

export interface ModeABackupOptions {
  readonly databasePath: string;
  readonly artifactDataRoot: string;
  readonly backupRoot: string;
  readonly keys: ArtifactEncryptionKeyProvider;
  readonly quiescer: BackupQuiescer;
}

/** Identify invalid backup identity or unverified database/artifact coverage. */
export class BackupIntegrityError extends Error {
  override readonly name = "BackupIntegrityError";
}

/** Build a database-only or database-and-artifacts backup with explicit coverage and digests. */
export class ModeABackupService {
  readonly #options: ModeABackupOptions;

  /** Retain backup paths, encryption-key access and the injected quiescence boundary. */
  constructor(options: ModeABackupOptions) {
    this.#options = options;
  }

  /** Capture under exclusive quiescence, verify every active referenced artifact when included, then promote the completed temporary directory. */
  async create(request: {
    readonly backupId: string;
    readonly createdAt: string;
    readonly includeArtifacts: boolean;
  }): Promise<{ readonly path: string; readonly manifest: ArtifactBackupManifest }> {
    validateBackupId(request.backupId);
    const backupRoot = resolve(this.#options.backupRoot);
    const temporary = join(backupRoot, `.tmp-${request.backupId}`);
    const promoted = join(backupRoot, request.backupId);
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    await rm(temporary, { recursive: true, force: true });
    await mkdir(temporary, { mode: 0o700 });
    try {
      const manifest = await this.#options.quiescer.exclusive(async () => {
        const databaseFile = "service.db";
        const databaseCopy = join(temporary, databaseFile);
        vacuumDatabase(this.#options.databasePath, databaseCopy);
        verifyDatabase(databaseCopy);
        const databaseDigest = digestBytes(await readFile(databaseCopy));
        const versions = activeArtifactVersions(databaseCopy);
        let entries: ArtifactBackupManifest["artifactVersions"] = [];
        if (request.includeArtifacts) {
          const destinationArtifacts = join(temporary, "artifacts");
          await mkdir(destinationArtifacts, { recursive: true, mode: 0o700 });
          await cp(
            join(resolve(this.#options.artifactDataRoot), "blobs"),
            join(destinationArtifacts, "blobs"),
            { recursive: true, force: false, errorOnExist: true },
          );
          const backupBlobs = new EncryptedFileArtifactBlobStore({
            dataRoot: destinationArtifacts,
            keys: this.#options.keys,
          });
          const inventory = await backupBlobs.inventory();
          const byRef = new Map(
            inventory.finalized.map((blob) => [blob.opaqueRef, blob]),
          );
          entries = await Promise.all(
            versions.map(async (version) => {
              const blob = byRef.get(version.opaqueContentRef);
              if (
                blob === undefined ||
                blob.digest !== version.contentDigest ||
                blob.byteLength !== version.byteLength ||
                !(await backupBlobs.verify(blob))
              ) {
                throw new BackupIntegrityError(
                  "backup is missing a referenced verifiable artifact blob",
                );
              }
              return {
                artifactId: version.artifactId,
                versionId: version.versionId,
                opaqueContentRef: version.opaqueContentRef,
                contentDigest: version.contentDigest,
                byteLength: version.byteLength,
              };
            }),
          );
        }
        return {
          backupId: request.backupId,
          createdAt: request.createdAt,
          coverage: request.includeArtifacts
            ? "database_and_artifacts"
            : "database_only",
          databaseFile,
          databaseDigest,
          sqliteIntegrity: "ok",
          artifactVersions: entries,
        } satisfies ArtifactBackupManifest;
      });
      await durableWrite(
        join(temporary, "manifest.json"),
        Buffer.from(JSON.stringify(manifest), "utf8"),
      );
      await rename(temporary, promoted);
      return { path: promoted, manifest };
    } catch (error) {
      await rm(temporary, { recursive: true, force: true });
      throw error;
    }
  }
}

/** Use SQLite VACUUM INTO for a consistent database copy and close the source connection on every path. */
function vacuumDatabase(sourcePath: string, destinationPath: string): void {
  const source = new DatabaseSync(resolve(sourcePath));
  try {
    const escaped = resolve(destinationPath).replaceAll("'", "''");
    source.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    source.close();
  }
}

/** Require SQLite’s integrity check to succeed on the copied database before publication. */
function verifyDatabase(path: string): void {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database.prepare("PRAGMA integrity_check").get() as
      | Record<string, unknown>
      | undefined;
    if (row === undefined || Object.values(row)[0] !== "ok") {
      throw new BackupIntegrityError("temporary SQLite backup failed integrity check");
    }
  } finally {
    database.close();
  }
}

/** Read undeleted artifact metadata from the backup database; pre-artifact schemas yield no references. */
function activeArtifactVersions(path: string): ArtifactVersion[] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const table = database
      .prepare(
        `SELECT 1 AS present
         FROM sqlite_master
         WHERE type = 'table' AND name = 'artifact_versions'`,
      )
      .get();
    if (table === undefined) return [];
    const rows = database
      .prepare(
        `SELECT version_json
         FROM artifact_versions
         WHERE deleted_at IS NULL`,
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => {
      if (typeof row["version_json"] !== "string") {
        throw new BackupIntegrityError("backup metadata row is invalid");
      }
      return JSON.parse(row["version_json"]) as ArtifactVersion;
    });
  } finally {
    database.close();
  }
}

/** Exclusively create and sync the manifest so an existing file cannot be silently replaced. */
async function durableWrite(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Hash copied database bytes for later backup integrity verification. */
function digestBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Restrict backup identity to one bounded filename component beneath the configured backup root. */
function validateBackupId(value: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) || basename(value) !== value) {
    throw new BackupIntegrityError("invalid backup identity");
  }
}
