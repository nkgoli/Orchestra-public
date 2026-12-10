/** Upgrade journal persistence, stale-lock recovery and malformed record refusal. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { FileUpgradeJournal } from "../../../../dist/infrastructure/sidecar-upgrade/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify atomic checkpoint replacement and lock reclamation after a fixture process kills itself. */
export async function verifyContract() {
  const operationId = "upgrade-journal-test-0001";
  const record = {
    operationId,
    oldGeneration: 4,
    targetGeneration: 5,
    targetServiceVersion: "5.0.0",
    targetSchemaVersion: 9,
    checkpoint: "backupVerified",
    backup: {
      backupRef: "backup:verified",
      manifestDigest: `sha256:${"a".repeat(64)}`,
    },
  };

  /** Create a journal in a temporary directory and register bounded cleanup retries. */
  async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), "orchestra-upgrade-journal-"));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    return { root, journal: new FileUpgradeJournal(root) };
  }

  await assertContractCase("NFR-REL-001: journal records survive atomic replacement and reload", async (t) => {
    const { root, journal } = await fixture(t);
    await journal.exclusive(operationId, () => journal.save(record));
    assert.deepEqual(await journal.load(operationId), record);
    assert.deepEqual(
      JSON.parse(
        await readFile(join(root, "current.json"), "utf8"),
      ),
      record,
    );

    await journal.exclusive(operationId, () =>
      journal.save({ ...record, checkpoint: "migrationStarted" }),
    );
    assert.equal((await journal.load(operationId)).checkpoint, "migrationStarted");
  });

  await assertContractCase("NFR-REL-001: a hard-killed owner leaves a durable checkpoint and its stale lock is reclaimed", async (t) => {
    const { root, journal } = await fixture(t);
    const worker = join(
      import.meta.dirname,
      "file-upgrade-journal-kill-worker.mjs",
    );
    const result = spawnSync(process.execPath, ["--no-warnings", worker, root], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0);

    assert.equal(
      (await journal.load("upgrade-kill-worker-0001")).checkpoint,
      "migrationStarted",
    );
    let entered = false;
    await journal.exclusive(operationId, async () => {
      entered = true;
    });
    assert.equal(entered, true);
  });

  await assertContractCase("NFR-SEC-001: malformed or oversized journals fail closed", async (t) => {
    const { root, journal } = await fixture(t);
    await writeFile(join(root, `${operationId}.json`), "{}", "utf8");
    await assert.rejects(journal.load(operationId), /UPGRADE_JOURNAL_INVALID/);

    await writeFile(
      join(root, `${operationId}.json`),
      "x".repeat(32 * 1024 + 1),
      "utf8",
    );
    await assert.rejects(journal.load(operationId), /UPGRADE_JOURNAL_INVALID/);
    assert.equal(
      (await readFile(join(root, `${operationId}.json`))).byteLength,
      32 * 1024 + 1,
    );
  });
}
