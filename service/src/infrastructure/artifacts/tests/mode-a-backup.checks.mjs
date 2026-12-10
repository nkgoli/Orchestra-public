/** Backup contracts using a temporary SQLite database and its referenced encrypted artifact. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BackupIntegrityError,
  EncryptedFileArtifactBlobStore,
  ModeABackupService,
} from "../../../../dist/infrastructure/artifacts/index.js";
import {
  FakeArtifactKeyProvider,
  artifactVersion,
  byteChunks,
} from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify complete backup restoration, rejection of missing ciphertext and explicit database-only coverage. */
export async function verifyContract() {

  /** Seed one referenced artifact and count backup quiescer entry in an isolated data root. */
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-backup-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const databasePath = join(root, "service.db");
    const artifactDataRoot = join(root, "artifact-data");
    const backupRoot = join(root, "backups");
    const keys = new FakeArtifactKeyProvider();
    const blobs = new EncryptedFileArtifactBlobStore({
      dataRoot: artifactDataRoot,
      keys,
    });
    const staged = await blobs.stage({
      ingestionId: "ingestion-1",
      boundary: {
        tenantId: "tenant-1",
        projectId: "project-1",
        classification: ["internal"],
        residency: "local-us",
        encryptionKeyRef: "key-1",
        retentionPolicyId: "retention-1",
      },
      maxBytes: 1024,
      chunks: byteChunks("backup content"),
      now: "2026-06-01T00:00:00.000Z",
    });
    const blob = await blobs.finalize({
      staged,
      expectedDigest: staged.digest,
      now: "2026-06-01T00:00:01.000Z",
    });
    const version = artifactVersion({
      opaqueContentRef: blob.opaqueRef,
      contentDigest: blob.digest,
      byteLength: blob.byteLength,
    });
    const database = new DatabaseSync(databasePath);
    database.exec(
      `CREATE TABLE artifact_versions (
         version_json TEXT NOT NULL,
         deleted_at TEXT
       )`,
    );
    database
      .prepare("INSERT INTO artifact_versions (version_json, deleted_at) VALUES (?, NULL)")
      .run(JSON.stringify(version));
    database.close();
    let entered = 0;
    const backup = new ModeABackupService({
      databasePath,
      artifactDataRoot,
      backupRoot,
      keys,
      quiescer: {

        /** Count the requested exclusive section and execute it without simulating competing writers. */
        async exclusive(work) {
          entered += 1;
          return work();
        },
      },
    });
    return { root, databasePath, artifactDataRoot, backupRoot, keys, blob, backup, entered: () => entered };
  }

  await assertContractCase("NFR-REL-002: a complete backup verifies database and referenced ciphertext before atomic promotion", async (t) => {
    const context = await fixture(t);
    const result = await context.backup.create({
      backupId: "backup-1",
      createdAt: "2026-06-01T01:00:00.000Z",
      includeArtifacts: true,
    });
    assert.equal(result.manifest.coverage, "database_and_artifacts");
    assert.equal(result.manifest.sqliteIntegrity, "ok");
    assert.equal(result.manifest.artifactVersions.length, 1);
    assert.equal(context.entered(), 1);
    const storedManifest = JSON.parse(
      await readFile(join(result.path, "manifest.json"), "utf8"),
    );
    assert.deepEqual(storedManifest, result.manifest);
    const restoredDb = new DatabaseSync(join(result.path, "service.db"), {
      readOnly: true,
    });
    assert.equal(restoredDb.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    restoredDb.close();
    const restoredBlobs = new EncryptedFileArtifactBlobStore({
      dataRoot: join(result.path, "artifacts"),
      keys: context.keys,
    });
    assert.equal(await restoredBlobs.verify(context.blob), true);
  });

  await assertContractCase("NFR-REL-002: an incomplete artifact set is rejected and never promoted", async (t) => {
    const context = await fixture(t);
    await unlink(
      join(
        context.artifactDataRoot,
        "blobs",
        `${context.blob.opaqueRef}.blob`,
      ),
    );
    await assert.rejects(
      context.backup.create({
        backupId: "backup-bad",
        createdAt: "2026-06-01T01:00:00.000Z",
        includeArtifacts: true,
      }),
      BackupIntegrityError,
    );
    await assert.rejects(readFile(join(context.backupRoot, "backup-bad", "manifest.json")));
  });

  await assertContractCase("NFR-REL-002: database-only backup declares that artifact bytes are excluded", async (t) => {
    const context = await fixture(t);
    const result = await context.backup.create({
      backupId: "backup-db-only",
      createdAt: "2026-06-01T01:00:00.000Z",
      includeArtifacts: false,
    });
    assert.equal(result.manifest.coverage, "database_only");
    assert.deepEqual(result.manifest.artifactVersions, []);
  });
}
