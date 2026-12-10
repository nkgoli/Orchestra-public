// Runs the sidecar upgrade worker through every durable crash boundary and recovery path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

// Named assertion cases are executed by the owning scenario; this module registers no tests.
/** Verify that each checkpoint resumes or rolls back to one healthy admitted generation. */
export async function verifyContract() {
  const worker = join(import.meta.dirname, "sidecar-upgrade-kill-worker.mjs");
  const boundaries = [
    "releaseVerified",
    "releaseStaged",
    "quiesced",
    "backupVerified",
    "oldGenerationStopped",
    "targetGenerationSelected",
    "midMigration",
    "migrationCommitted",
    "targetGenerationStarted",
    "targetGenerationHealthy",
    "targetGenerationCurrent",
    "completed",
  ];

  await assertContractCase("NFR-REL-001: hard kill at every upgrade boundary recovers one healthy admitted generation", async (t) => {
    for (const boundary of boundaries) {
      const root = await mkdtemp(
        join(tmpdir(), `orchestra-upgrade-kill-${boundary}-`),
      );
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));

      const killed = spawnSync(
        process.execPath,
        ["--no-warnings", worker, root, "kill", boundary],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.notEqual(killed.status, 0, `${boundary} did not kill the worker`);

      const recovered = spawnSync(
        process.execPath,
        ["--no-warnings", worker, root, "recover"],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(
        recovered.status,
        0,
        `${boundary} recovery failed: ${recovered.stderr}`,
      );
      const result = JSON.parse(recovered.stdout);
      const state = JSON.parse(await readFile(join(root, "backend-state.json")));
      assert.equal(state.healthy, true, `${boundary}: unhealthy`);
      assert.equal(state.admissionOpen, true, `${boundary}: admission closed`);
      assert.equal(
        state.currentGeneration,
        result.generation,
        `${boundary}: selected result disagrees with durable state`,
      );
      if (boundary === "midMigration") {
        assert.equal(result.status, "rolledBack");
        assert.equal(state.currentGeneration, 7);
        assert.equal(state.migration, "notStarted");
      } else {
        assert.equal(result.status, "completed");
        assert.equal(state.currentGeneration, 8);
        assert.equal(state.migration, "committed");
      }
    }
  });
}
