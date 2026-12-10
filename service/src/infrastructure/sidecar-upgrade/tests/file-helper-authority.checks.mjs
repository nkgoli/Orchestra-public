/** File-backed lifecycle confirmations and development upgrade staging contracts. */

import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  FileLifecycleConfirmation,
  FileStagedUpgradeCatalog,
} from "../../../../dist/infrastructure/sidecar-upgrade/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

/** Verify one-use generation-bound confirmation, concurrent consumption and staging trust-mode refusal. */
export async function verifyContract() {
  const confirmationId = "confirmation-0033";
  const operationId = "upgrade-operation-0033";
  const request = {
    confirmationId,
    operation: "upgrade",
    operationId,
    expectedGeneration: 8,
  };

  /** Allocate a private directory for lifecycle confirmation or staging fixtures. */
  async function tempRoot() {
    return mkdtemp(join(tmpdir(), "orchestra-helper-authority-"));
  }

  /** Create fixture parent directories and serialize the supplied record. */
  async function writeJson(path, value) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), "utf8");
  }

  await assertContractCase("ADR-021: a persisted in-app confirmation is exact-bound and one-use", async () => {
    const root = await tempRoot();
    try {
      const pending = join(
        root,
        "lifecycle-confirmations",
        `${confirmationId}.json`,
      );
      await writeJson(pending, request);
      const confirmations = new FileLifecycleConfirmation(root);

      assert.equal(
        await confirmations.consume({ ...request, expectedGeneration: 7 }),
        "denied",
      );
      assert.equal(await confirmations.consume(request), "authorized");
      assert.equal(await confirmations.consume(request), "alreadyConsumed");
      await assert.rejects(readFile(pending), { code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-021: concurrent helpers cannot consume the same permission twice", async () => {
    const root = await tempRoot();
    try {
      await writeJson(
        join(root, "lifecycle-confirmations", `${confirmationId}.json`),
        request,
      );
      const confirmations = new FileLifecycleConfirmation(root);
      const results = await Promise.all([
        confirmations.consume(request),
        confirmations.consume(request),
      ]);
      assert.deepEqual(results.sort(), ["alreadyConsumed", "authorized"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-021: malformed confirmation records fail closed with a stable error", async () => {
    const root = await tempRoot();
    try {
      await writeJson(
        join(root, "lifecycle-confirmations", `${confirmationId}.json`),
        "{not-json",
      );
      const confirmations = new FileLifecycleConfirmation(root);
      await assert.rejects(
        confirmations.consume(request),
        /LIFECYCLE_CONFIRMATION_INVALID/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-021: Development staging resolves only the fenced current generation", async () => {
    const root = await tempRoot();
    try {
      await writeJson(join(root, "install", "staged.json"), {
        trustMode: "development",
        fromGeneration: 8,
        fromServiceVersion: "8.0.0",
        generation: 9,
        serviceVersion: "9.0.0",
        schemaVersion: 9,
      });
      const catalog = new FileStagedUpgradeCatalog(root);
      assert.deepEqual(
        await catalog.resolve({
          operationId,
          expectedGeneration: 8,
          currentServiceVersion: "8.0.0",
        }),
        {
          operationId,
          oldGeneration: 8,
          targetGeneration: 9,
          targetServiceVersion: "9.0.0",
          targetSchemaVersion: 9,
        },
      );
      assert.equal(
        await catalog.resolve({
          operationId,
          expectedGeneration: 7,
          currentServiceVersion: "8.0.0",
        }),
        undefined,
      );
      const persisted = JSON.parse(
        await readFile(join(root, "install", "staged.json"), "utf8"),
      );
      assert.equal(persisted.trustMode, "development");
      assert.deepEqual(await readdir(join(root, "install")), ["staged.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await assertContractCase("ADR-021/ADR-025: release or malformed staging cannot enter the Development path", async () => {
    const root = await tempRoot();
    try {
      const staged = join(root, "install", "staged.json");
      await writeJson(staged, {
        trustMode: "release",
        fromGeneration: 8,
        fromServiceVersion: "8.0.0",
        generation: 9,
        serviceVersion: "9.0.0",
        schemaVersion: 9,
      });
      const catalog = new FileStagedUpgradeCatalog(root);
      await assert.rejects(
        catalog.resolve({
          operationId,
          expectedGeneration: 8,
          currentServiceVersion: "8.0.0",
        }),
        /STAGED_UPGRADE_INVALID/,
      );
      await writeFile(staged, "{not-json", "utf8");
      await assert.rejects(
        catalog.resolve({
          operationId,
          expectedGeneration: 8,
          currentServiceVersion: "8.0.0",
        }),
        /STAGED_UPGRADE_INVALID/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
