/** Remote package materialization and result capture in temporary directories without Git. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemRemoteWorkerResultWorkspace } from "../../../../dist/infrastructure/index.js";
import { FakeRemoteProjectContextCryptography } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify bounded added, modified and deleted entries, path traversal refusal and package identity binding. */
export async function verifyContract() {
  const budgets = {
    diskLimitBytes: 1_000_000,
    resultLimitBytes: 1_000_000,
  };

  /** Create a one-file package and write grant with fake cryptography and explicit storage bounds. */
  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "orchestra-remote-worker-"));
    const cryptography = new FakeRemoteProjectContextCryptography();
    const service = new FilesystemRemoteWorkerResultWorkspace({
      executionRoot: root,
      cryptography,
      maximumFileCount: 100,
      maximumFileBytes: 100_000,
    });
    const source = new TextEncoder().encode("export const value = 1;\n");
    const sourceSha = cryptography.digest(source);
    const grant = {
      grantSha256: cryptography.digest("grant"),
      budgets,
      classification: "internal",
      writePaths: ["src"],
    };
    const projectPackage = {
      manifestSha256: cryptography.digest("project-package"),
      entries: [{
        normalizedRelativePath: "src/main.ts",
        byteLength: source.byteLength,
        contentSha256: sourceSha,
        executable: false,
        classification: "internal",
      }],
    };
    return { root, cryptography, service, source, grant, projectPackage };
  }

  await assertContractCase("FR-REMOTE-005/006: exact Project Package materializes without Git and captures a bounded delta", async () => {
    const f = await fixture();
    try {
      const materialized = await f.service.materializeProjectPackage({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        grant: f.grant,
        projectPackage: f.projectPackage,
        files: [{
          normalizedRelativePath: "src/main.ts",
          bytes: f.source,
          executable: false,
          classification: "internal",
        }],
      });
      assert.equal(new TextDecoder().decode(await readFile(join(materialized.workspacePath, "src", "main.ts"))), "export const value = 1;\n");
      await assert.rejects(readFile(join(materialized.workspacePath, ".git")));
      await writeFile(join(materialized.workspacePath, "src", "main.ts"), "export const value = 2;\n");
      await writeFile(join(materialized.workspacePath, "src", "added.ts"), "export const added = true;\n");
      const captured = await f.service.captureResult({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        grant: f.grant,
        projectPackage: f.projectPackage,
        checkpointId: "checkpoint-1",
        outputSummarySha256: f.cryptography.digest("summary"),
        checkRefs: ["check:test"],
        evidenceRefs: ["evidence:1"],
        artifactRefs: [],
        workerCommitSha: null,
      });
      assert.deepEqual(captured.entries.map(({ normalizedRelativePath, operation }) => ({
        normalizedRelativePath,
        operation,
      })), [{ normalizedRelativePath: "src/added.ts", operation: "added" }, {
        normalizedRelativePath: "src/main.ts",
        operation: "modified",
      }]);
      assert.match(captured.resultingTreeSha256, /^sha256:[a-f0-9]{64}$/u);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });

  await assertContractCase("materialization rejects traversal, changed package identity, and records deletions", async () => {
    const f = await fixture();
    try {
      await assert.rejects(f.service.materializeProjectPackage({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-traversal",
        grant: f.grant,
        projectPackage: {
          ...f.projectPackage,
          entries: [{ ...f.projectPackage.entries[0], normalizedRelativePath: "../escape.ts" }],
        },
        files: [{
          normalizedRelativePath: "../escape.ts",
          bytes: f.source,
          executable: false,
          classification: "internal",
        }],
      }), /path|manifest|relative/iu);
      const materialized = await f.service.materializeProjectPackage({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        grant: f.grant,
        projectPackage: f.projectPackage,
        files: [{
          normalizedRelativePath: "src/main.ts",
          bytes: f.source,
          executable: false,
          classification: "internal",
        }],
      });
      await assert.rejects(f.service.materializeProjectPackage({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        grant: { ...f.grant, grantSha256: f.cryptography.digest("other-grant") },
        projectPackage: f.projectPackage,
        files: [],
      }), /changed package identity/u);
      await unlink(join(materialized.workspacePath, "src", "main.ts"));
      const captured = await f.service.captureResult({
        organizationId: "org-1",
        projectId: "project-1",
        attemptId: "attempt-1",
        grant: f.grant,
        projectPackage: f.projectPackage,
        checkpointId: null,
        outputSummarySha256: f.cryptography.digest("summary"),
        checkRefs: [],
        evidenceRefs: [],
        artifactRefs: [],
        workerCommitSha: null,
      });
      assert.equal(captured.entries.length, 1);
      assert.equal(captured.entries[0].operation, "deleted");
      assert.equal(captured.entries[0].bytes, null);
    } finally {
      await rm(f.root, { recursive: true, force: true });
    }
  });
}
