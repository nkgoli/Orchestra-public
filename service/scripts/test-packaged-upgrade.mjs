/** Exercise the packaged development upgrade helper against a temporary database, including interrupted migration rollback and retry. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const packaged = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "binaries",
  "orchestra-sidecar-x86_64-pc-windows-msvc.exe",
);
const dataRoot = await mkdtemp(join(tmpdir(), "orchestra-packaged-upgrade-"));
const databasePath = join(dataRoot, "orchestra.db");
const oldVersion = "0.0.1";
const targetVersion = "0.0.2";
const oldHelper = join(
  dataRoot,
  "install",
  "releases",
  oldVersion,
  "orchestra-sidecar.exe",
);
const targetHelper = join(
  dataRoot,
  "install",
  "releases",
  targetVersion,
  "orchestra-sidecar.exe",
);

try {
  await mkdir(join(dataRoot, "install", "releases", oldVersion), {
    recursive: true,
  });
  await mkdir(join(dataRoot, "install", "releases", targetVersion), {
    recursive: true,
  });
  await copyFile(packaged, oldHelper);
  await copyFile(packaged, targetHelper);
  const helperDigest = `sha256:${createHash("sha256")
    .update(await readFile(oldHelper))
    .digest("hex")}`;
  await writeJson(join(dataRoot, "install", "current.json"), {
    generation: 1,
    serviceVersion: oldVersion,
    helperRelativePath: `releases/${oldVersion}/orchestra-sidecar.exe`,
    helperSha256: helperDigest,
    trustMode: "development",
  });
  await writeJson(join(dataRoot, "install", "staged.json"), {
    trustMode: "development",
    fromGeneration: 1,
    fromServiceVersion: oldVersion,
    generation: 2,
    serviceVersion: targetVersion,
    schemaVersion: 2,
  });

  const database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE acknowledged_state (
      id INTEGER PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO acknowledged_state (id, value) VALUES (1, 'durable-before-upgrade');
  `);
  database.close();

  const killedOperation = "packaged-upgrade-kill-0001";
  const killedConfirmation = "packaged-confirm-kill-0001";
  await authorize(killedConfirmation, killedOperation);
  const killed = runHelper(killedOperation, killedConfirmation, true);
  assert.notEqual(killed.status, 0, "mid-migration helper must be terminated");
  assert.equal(readDatabase().version, 1);
  assert.equal(readDatabase().value, "durable-before-upgrade");
  assert.equal(
    JSON.parse(
      await readFile(
        join(dataRoot, "upgrade-journal", `${killedOperation}.json`),
        "utf8",
      ),
    ).checkpoint,
    "migrationStarted",
  );

  const recoveryConfirmation = "packaged-confirm-recover-001";
  await authorize(recoveryConfirmation, killedOperation);
  const recovered = runHelper(
    killedOperation,
    recoveryConfirmation,
    false,
  );
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), {
    status: "rolledBack",
    operationId: killedOperation,
    generation: 1,
  });
  assert.deepEqual(readDatabase(), {
    version: 1,
    value: "durable-before-upgrade",
    additiveV2: false,
  });

  const retryOperation = "packaged-upgrade-retry-0001";
  const retryConfirmation = "packaged-confirm-retry-0001";
  await authorize(retryConfirmation, retryOperation);
  const completed = runHelper(retryOperation, retryConfirmation, false);
  assert.equal(completed.status, 0, completed.stderr);
  assert.deepEqual(JSON.parse(completed.stdout), {
    status: "completed",
    operationId: retryOperation,
    generation: 2,
  });
  assert.deepEqual(readDatabase(), {
    version: 2,
    value: "durable-before-upgrade",
    additiveV2: true,
  });

  const releaseState = JSON.parse(
    await readFile(join(dataRoot, "install", "release-state.json"), "utf8"),
  );
  assert.deepEqual(releaseState, {
    currentGeneration: 2,
    selectedGeneration: 2,
    admissionOpen: true,
    healthy: true,
  });
  const current = JSON.parse(
    await readFile(join(dataRoot, "install", "current.json"), "utf8"),
  );
  assert.equal(current.generation, 2);
  assert.equal(current.serviceVersion, targetVersion);
  assert.equal(current.trustMode, "development");
  assert.equal(current.helperSha256, helperDigest);

  const backups = await readdir(join(dataRoot, "backups"));
  assert.equal(
    backups.filter((name) => name.startsWith("upgrade-")).length,
    2,
  );
  for (const backup of backups) {
    const manifest = JSON.parse(
      await readFile(join(dataRoot, "backups", backup, "manifest.json"), "utf8"),
    );
    assert.equal(manifest.sqliteIntegrity, "ok");
    assert.equal(manifest.coverage, "database_only");
  }

  process.stdout.write(
    "packaged_helper=ok migration_kill_recovery=ok verified_backup=ok upgrade_retry=ok\n",
  );
} finally {
  await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
}

/** Write the fixture’s explicit upgrade confirmation for the requested operation and expected generation. */
async function authorize(confirmationId, operationId) {
  const root = join(dataRoot, "lifecycle-confirmations");
  await mkdir(root, { recursive: true });
  await writeJson(join(root, `${confirmationId}.json`), {
    confirmationId,
    operation: "upgrade",
    operationId,
    expectedGeneration: 1,
  });
}

/** Invoke the copied old-generation helper with an isolated data root and optional migration fault injection. */
function runHelper(operationId, confirmationId, killBeforeCommit) {
  return spawnSync(
    oldHelper,
    [
      "lifecycle",
      "--operation",
      "upgrade",
      "--operation-id",
      operationId,
      "--confirmation-id",
      confirmationId,
      "--expected-generation",
      "1",
      "--service-version",
      oldVersion,
    ],
    {
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      env: {
        ...process.env,
        ORCHESTRA_DATA_ROOT: dataRoot,
        ...(killBeforeCommit
          ? { ORCHESTRA_UPGRADE_KILL_BEFORE_COMMIT: "1" }
          : {}),
      },
    },
  );
}

/** Read the fixture schema version and durable sentinel to verify rollback or additive migration. */
function readDatabase() {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const version = database.prepare("PRAGMA user_version").get().user_version;
    const value = database
      .prepare("SELECT value FROM acknowledged_state WHERE id = 1")
      .get().value;
    const additiveV2 =
      database
        .prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'orchestra_schema_v2'",
        )
        .get() !== undefined;
    return { version, value, additiveV2 };
  } finally {
    database.close();
  }
}

/** Write UTF-8 JSON metadata for the temporary upgrade fixture. */
async function writeJson(path, value) {
  await writeFile(path, JSON.stringify(value), "utf8");
}
