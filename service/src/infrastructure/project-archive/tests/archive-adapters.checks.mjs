/** ADR-353: the archive's file stores, issuer trust records and native picks, run against each adapter and its testkit fake. */

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileContextSigningTrust, LocalProjectArchiveFiles, LocalProjectArchiveSelections, contextSigningKeyId } from "../../../../dist/infrastructure/index.js";
import { FakeContextSigningTrust, FakeProjectArchiveFiles, FakeProjectArchiveSelections } from "../../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { createFileLinkFixture } from "../../../../../app/src-tauri/test-support/file-link-fixture.mjs";

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-archive-adapters-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function key() {
  const pair = generateKeyPairSync("ed25519");
  return { keyId: contextSigningKeyId(pair.publicKey), publicKey: pair.publicKey,
    encoded: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url") };
}

const reason = (pattern) => (error) => pattern.test(String(error.reasonCode ?? error.orchestraReasonCode ?? error.message));

/** Verify every adapter contract against the real adapter and its fake. */
export async function verifyContract() {
  for (const [name, create] of [
    ["file stores", async (t) => {
      const root = await scratch(t);
      const folder = (store) => (projectId) => join(root, "data", store, projectId);
      return { root, files: new LocalProjectArchiveFiles(["inputs", "reports"].map((store) => ({ name: store, directory: folder(store) }))),
        seed: async (projectId, store, path, bytes) => {
          await mkdir(join(folder(store)(projectId), ...path.split("/").slice(0, -1)), { recursive: true });
          await writeFile(join(folder(store)(projectId), ...path.split("/")), bytes);
        } };
    }],
    ["testkit fake", async (t) => {
      const files = new FakeProjectArchiveFiles(["inputs", "reports"]);
      return { root: await scratch(t), files, seed: async (projectId, store, path, bytes) => files.seed(projectId, store, path, bytes) };
    }],
  ]) {
    await assertContractCase(`ADR-353 (${name}): a project's stores leave by relative path and arrive only where nothing is`, async (t) => {
      const { root, files, seed } = await create(t);
      await seed("project-a", "inputs", "abc/notes.txt", "notes");
      await seed("project-a", "reports", "r.md", "# Report");
      const out = join(root, "out");
      assert.deepEqual(await files.exportProject("project-a", out), { files: 2, bytes: 13 });
      assert.equal(await readFile(join(out, "files", "inputs", "abc", "notes.txt"), "utf8"), "notes");
      assert.equal(await files.occupied("project-b"), false);
      await files.restoreProject("project-b", out);
      assert.equal(await files.occupied("project-b"), true);
      const again = join(root, "again");
      await files.exportProject("project-a", again);
      await assert.rejects(files.restoreProject("project-b", again), reason(/^PROJECT_ARCHIVE_TARGET_PRESENT$/u));
      const unknown = join(root, "unknown");
      await mkdir(join(unknown, "files", "secrets"), { recursive: true });
      await writeFile(join(unknown, "files", "secrets", "x"), "x");
      await assert.rejects(files.restoreProject("project-c", unknown), reason(/^PROJECT_ARCHIVE_STORE_UNKNOWN$/u));
      await files.discardProject("project-b");
      assert.equal(await files.occupied("project-b"), false);
    });
  }

  await assertContractCase("ADR-353: a store holding a link is never exported", async (t) => {
    const root = await scratch(t);
    const store = join(root, "inputs", "project-a");
    await mkdir(store, { recursive: true });
    await writeFile(join(root, "outside.txt"), "outside");
    await createFileLinkFixture(join(root, "outside.txt"), join(store, "link.txt"));
    const files = new LocalProjectArchiveFiles([{ name: "inputs", directory: () => store }]);
    await assert.rejects(files.exportProject("project-a", join(root, "out")), reason(/^PROJECT_ARCHIVE_SOURCE_LINK$/u));
  });

  for (const [name, create] of [
    ["trust file", async (t, current) => ({ trust: await FileContextSigningTrust.open(join(await scratch(t), "context-trust.json"), current) })],
    ["testkit fake", async (_t, current) => ({ trust: new FakeContextSigningTrust(current) })],
  ]) {
    await assertContractCase(`ADR-043/353 (${name}): this machine's key signs; an imported key only verifies, and only under its own ID`, async (t) => {
      const current = key(), imported = key(), other = key();
      const { trust } = await create(t, { keyId: current.keyId, publicKey: current.publicKey });
      assert.deepEqual(trust.currentKey(), { keyId: current.keyId, publicKey: current.encoded });
      assert.equal(trust.verificationKey(imported.keyId), undefined);
      await trust.trust({ projectId: "moving", keyId: imported.keyId, publicKey: imported.encoded });
      assert.equal(trust.verificationKey(imported.keyId).export({ format: "der", type: "spki" }).toString("base64url"), imported.encoded);
      await assert.rejects(trust.trust({ projectId: "moving", keyId: current.keyId, publicKey: other.encoded }), reason(/^PROJECT_ARCHIVE_KEY_INVALID$/u),
        "an archive cannot claim this machine's key ID for another key");
      await assert.rejects(trust.trust({ projectId: "moving", keyId: imported.keyId, publicKey: "not-a-key" }), reason(/^PROJECT_ARCHIVE_KEY_INVALID$/u));
      assert.equal(trust.verificationKey(current.keyId), current.publicKey);
    });
  }

  await assertContractCase("ADR-353: trusted keys survive a restart and a damaged record trusts nothing", async (t) => {
    const root = await scratch(t);
    const path = join(root, "context-trust.json");
    const current = key(), imported = key();
    const first = await FileContextSigningTrust.open(path, current);
    await first.trust({ projectId: "moving", keyId: imported.keyId, publicKey: imported.encoded });
    assert.ok((await FileContextSigningTrust.open(path, current)).verificationKey(imported.keyId) !== undefined);
    await writeFile(path, JSON.stringify({ version: 1, keys: [{ keyId: imported.keyId, publicKey: key().encoded, projectId: "moving" }] }));
    assert.equal((await FileContextSigningTrust.open(path, current)).verificationKey(imported.keyId), undefined, "a key whose ID is not its own is skipped");
    await writeFile(path, "{broken");
    assert.equal((await FileContextSigningTrust.open(path, current)).verificationKey(imported.keyId), undefined);
  });

  for (const [name, create] of [
    ["picked files", async (t) => {
      const root = await scratch(t);
      return { root, selections: new LocalProjectArchiveSelections({ now: () => "2026-10-05T00:00:00.000Z", createId: (() => { let n = 0; return () => `id-${++n}`; })() }) };
    }],
    ["testkit fake", async (t) => ({ root: await scratch(t), selections: new FakeProjectArchiveSelections() })],
  ]) {
    await assertContractCase(`ADR-353 (${name}): a picked archive is granted once, to the same human and for the same use`, async (t) => {
      const { root, selections } = await create(t);
      const owner = { tenantId: "local", subjectId: "local-user" };
      await assert.rejects(selections.select({ ...owner, mode: "exportArchive", selectedPath: join(root, "notes.txt") }), reason(/^PROJECT_ARCHIVE_SELECTION_INVALID$/u));
      const target = join(root, "Game.orchestra-project");
      const grant = await selections.select({ ...owner, mode: "exportArchive", selectedPath: target });
      assert.deepEqual(Object.keys(grant).sort(), ["label", "mode", "selectionId"]);
      assert.equal(grant.label, "Game.orchestra-project");
      assert.throws(() => selections.claim(grant.selectionId, "local", "someone-else", "exportArchive"), reason(/^PROJECT_ARCHIVE_SELECTION_INVALID$/u));
      assert.throws(() => selections.claim(grant.selectionId, "local", "local-user", "importArchive"), reason(/^PROJECT_ARCHIVE_SELECTION_INVALID$/u));
      assert.match(selections.claim(grant.selectionId, "local", "local-user", "exportArchive"), /Game\.orchestra-project$/u);
      assert.throws(() => selections.claim(grant.selectionId, "local", "local-user", "exportArchive"), reason(/^PROJECT_ARCHIVE_SELECTION_INVALID$/u), "a grant is spent once");
    });
  }

  await assertContractCase("ADR-353: an import pick must be an existing file; an export pick never replaces a folder or a link", async (t) => {
    const root = await scratch(t);
    const selections = new LocalProjectArchiveSelections({ now: () => "2026-10-05T00:00:00.000Z", createId: () => "id", protectedRoots: [join(root, "data")] });
    const owner = { tenantId: "local", subjectId: "local-user" };
    await assert.rejects(selections.select({ ...owner, mode: "importArchive", selectedPath: join(root, "missing.orchestra-project") }), reason(/SELECTION_INVALID/u));
    await mkdir(join(root, "folder.orchestra-project"));
    await assert.rejects(selections.select({ ...owner, mode: "exportArchive", selectedPath: join(root, "folder.orchestra-project") }), reason(/SELECTION_INVALID/u));
    await writeFile(join(root, "real.orchestra-project"), "x");
    const link = join(root, "link.orchestra-project");
    const linkedFile = await createFileLinkFixture(join(root, "real.orchestra-project"), link);
    for (const selectedPath of new Set([link, linkedFile])) {
      for (const mode of ["importArchive", "exportArchive"]) {
        await assert.rejects(selections.select({ ...owner, mode, selectedPath }), reason(/SELECTION_INVALID/u));
      }
    }
    await mkdir(join(root, "data"));
    await assert.rejects(selections.select({ ...owner, mode: "exportArchive", selectedPath: join(root, "data", "x.orchestra-project") }), reason(/SELECTION_INVALID/u));
    await assert.rejects(selections.select({ ...owner, mode: "exportArchive", selectedPath: "relative.orchestra-project" }), reason(/SELECTION_INVALID/u));
    assert.equal((await selections.select({ ...owner, mode: "importArchive", selectedPath: join(root, "real.orchestra-project") })).mode, "importArchive");
  });
}
