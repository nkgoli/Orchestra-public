/** Lossless checkout custody, fresh guards and recoverable interrupted deletion. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { TaskCheckoutArchive } from "../../../../dist/infrastructure/runtime/task-checkout-archive.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";

const NOW = "2026-10-24T20:00:00.000Z";
const ID = createHash("sha256").update("owned-checkout").digest("hex");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
async function digest(path) { const result = createHash("sha256"); for await (const bytes of createReadStream(path)) result.update(bytes); return result.digest("hex"); }
async function missing(path) { await assert.rejects(lstat(path), { code: "ENOENT" }); }
async function fixture(body, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-checkout-archive-"));
  const sourceRoot = join(root, "workspaces", "@owned-checkout"), archiveRoot = join(root, "private-archive");
  await mkdir(sourceRoot, { recursive: true });
  let sequence = 0;
  const configuration = { root: archiveRoot, now: () => NOW, createId: () => `fixture-${++sequence}`, ...options };
  const archive = new TaskCheckoutArchive(configuration);
  const input = { id: ID, sourceRoot };
  try { await body({ root, sourceRoot, archiveRoot, archive, input, configuration }); }
  finally {
    // Only the exact uniquely created fixture root may be removed.
    assert.equal(resolve(root), root); assert.match(relative(tmpdir(), root), /^orchestra-checkout-archive-[^\\/]+$/u);
    await rm(root, { recursive: true, force: true });
  }
}
async function current(archiveRoot) {
  const slot = join(archiveRoot, "archives", ID);
  const pointer = JSON.parse(await readFile(join(slot, "current.json"), "utf8"));
  const directory = join(slot, "generations", pointer.generation);
  return { pointer, directory, ready: JSON.parse(await readFile(join(directory, "ready.json"), "utf8")) };
}
async function casObjects(archiveRoot) {
  const base = join(archiveRoot, "objects"), result = [];
  for (const prefix of await readdir(base)) for (const name of await readdir(join(base, prefix))) if (name.endsWith(".gz")) result.push(join(base, prefix, name));
  return result;
}
async function temporaryObjects(archiveRoot) {
  const result = [], base = join(archiveRoot, "objects");
  for (const prefix of await readdir(base)) for (const name of await readdir(join(base, prefix))) if (name.endsWith(".writing")) result.push(name);
  return result;
}
async function duplicatePartialQuarantine(ready, body) {
  await mkdir(ready.quarantine);
  for (const [name, bytes] of Object.entries(body)) {
    const path = join(ready.quarantine, name);
    await writeFile(path, bytes);
    await utimes(path, 1700000000, 1700000000);
  }
}

export async function verifyContract() {
  await assertContractCase("PM-125/FR-GIT-004: dirty, staged, ignored, untracked and large file bytes round-trip with external administration unchanged", async () => {
    await fixture(async ({ root, sourceRoot, archiveRoot, archive, input, configuration }) => {
      const admin = join(root, "shared-git-admin"); await mkdir(admin);
      await writeFile(join(admin, "HEAD"), "ref: refs/heads/saved-work\n");
      await writeFile(join(admin, "index"), Buffer.from([0, 1, 2, 255, 12, 10]));
      await mkdir(join(sourceRoot, "repository")); await mkdir(join(sourceRoot, "scratch")); await mkdir(join(sourceRoot, "repository", ".cache"));
      const small = new Map([
        ["repository/.git", `gitdir: ${admin}\n`], ["repository/.gitignore", ".cache/\n"],
        ["repository/staged.ts", "saved staged content\n"], ["repository/dirty.ts", "uncommitted correction\n"],
        ["repository/untracked.txt", "untracked, never drop\n"], ["repository/.cache/ignored.bin", Buffer.from([255, 0, 10, 13])],
        ["scratch/review.md", "pending review evidence\n"], ["repository/start.cmd", "@echo off\r\necho complete\r\n"],
        ["repository/readonly.txt", "read-only source is also preserved\n"],
      ]);
      for (const [path, bytes] of small) await writeFile(join(sourceRoot, path), bytes);
      await chmod(join(sourceRoot, "repository", "readonly.txt"), 0o444);
      const large = join(sourceRoot, "repository", "large.bin"), file = await open(large, "wx");
      try { for (let index = 0; index < 20; index++) await file.write(Buffer.alloc(1024 * 1024, index)); } finally { await file.close(); }
      await utimes(join(sourceRoot, "repository", "dirty.ts"), 1700000000.123, 1700000000.123);
      const before = await lstat(join(sourceRoot, "repository", "dirty.ts")), largeHash = await digest(large);
      const indexHash = await digest(join(admin, "index"));
      assert.equal(await archive.has(ID), false);
      assert.equal(await archive.needsCleanup(ID), false);
      await archive.archive(input, async () => {});
      await missing(sourceRoot); assert.equal(await archive.has(ID), true);
      assert.equal(await archive.needsCleanup(ID), false);
      const first = await current(archiveRoot);
      assert.equal(first.ready.files, small.size + 1); assert.equal(first.ready.bytes > 20 * 1024 * 1024, true);
      assert.equal(await new TaskCheckoutArchive(configuration).restore(input), true);
      assert.equal(await archive.needsCleanup(ID), false);
      for (const [path, bytes] of small) assert.deepEqual(await readFile(join(sourceRoot, path)), Buffer.from(bytes));
      assert.equal(await digest(large), largeHash); assert.equal(await digest(join(admin, "index")), indexHash);
      assert.equal((await lstat(join(sourceRoot, "repository", "readonly.txt"))).mode & 0o222, 0);
      assert.equal(await readFile(join(admin, "HEAD"), "utf8"), "ref: refs/heads/saved-work\n");
      const restored = await lstat(join(sourceRoot, "repository", "dirty.ts"));
      assert.equal(restored.mode & 0o666, before.mode & 0o666); assert.ok(Math.abs(restored.mtimeMs - before.mtimeMs) < 1);
      await writeFile(join(sourceRoot, "repository", "dirty.ts"), "later generation is also preserved\n");
      await archive.archive(input, async () => {}); const second = await current(archiveRoot);
      assert.notEqual(second.pointer.generation, first.pointer.generation);
      assert.equal(await readFile(join(first.directory, "ready.json"), "utf8"), JSON.stringify(first.ready));
      await archive.archive(input, async () => {}); // Idempotent completed cleanup after restart.
      assert.equal(await archive.restore(input), true);
      assert.equal(await readFile(join(sourceRoot, "repository", "dirty.ts"), "utf8"), "later generation is also preserved\n");
    });
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: fresh mutation guards, source changes and cancellation preserve the complete checkout", async () => {
    for (const scenario of ["guard", "source", "abort", "quarantine"]) await fixture(async ({ sourceRoot, archive, input }) => {
      await writeFile(join(sourceRoot, "result.txt"), "saved bytes\n");
      let calls = 0; const controller = new AbortController();
      const operation = archive.archive(input, async () => {
        calls++;
        if (scenario === "guard" && calls === 2) throw new Error("TASK_BECAME_ACTIVE");
        if (scenario === "source" && calls === 2) await writeFile(join(sourceRoot, "result.txt"), "changed before detach\n");
        if (scenario === "abort" && calls === 3) controller.abort();
        if (scenario === "quarantine" && calls === 3) {
          const parent = join(sourceRoot, "..");
          const name = (await readdir(parent)).find(value => value.startsWith(".orchestra-checkout-archive-"));
          assert.ok(name); await writeFile(join(parent, name, "new-untracked.txt"), "new work after detach\n");
        }
      }, controller.signal);
      await assert.rejects(operation, error => scenario === "guard" ? error.message === "TASK_BECAME_ACTIVE" :
        error.code === (scenario === "abort" ? "TASK_CHECKOUT_ARCHIVE_ABORTED" : "TASK_CHECKOUT_ARCHIVE_CHANGED"));
      assert.equal(await readFile(join(sourceRoot, "result.txt"), "utf8"), scenario === "source" ? "changed before detach\n" : "saved bytes\n");
      if (scenario === "quarantine") assert.equal(await readFile(join(sourceRoot, "new-untracked.txt"), "utf8"), "new work after detach\n");
    });
  });

  await assertContractCase("NFR-REL-001: corrupted previously verified CAS is detected again before removal and the original is put back", async () => {
    await fixture(async ({ sourceRoot, archiveRoot, archive, input }) => {
      await writeFile(join(sourceRoot, "result.txt"), "saved bytes\n");
      let calls = 0;
      await assert.rejects(archive.archive(input, async () => {
        if (++calls === 3) await writeFile((await casObjects(archiveRoot))[0], "corrupted gzip");
      }), { code: "TASK_CHECKOUT_ARCHIVE_CORRUPT" });
      assert.equal(await readFile(join(sourceRoot, "result.txt"), "utf8"), "saved bytes\n");
      assert.equal((await current(archiveRoot)).ready.files, 1, "durable recovery receipt survives the refusal");
    });
  });

  await assertContractCase("NFR-SEC-001/FR-GIT-004: links are skipped without following them, hardlinks do not change external modes, existing paths never overwrite", async () => {
    await fixture(async ({ root, sourceRoot, archive, input }) => {
      const outside = join(root, "outside"); await mkdir(outside); await writeFile(join(outside, "secret.txt"), "unowned bytes\n");
      await symlink(outside, join(sourceRoot, "linked"), "junction");
      await assert.rejects(archive.archive(input, async () => {}), { code: "TASK_CHECKOUT_ARCHIVE_UNSUPPORTED" });
      assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "unowned bytes\n");
      assert.equal((await lstat(join(sourceRoot, "linked"))).isSymbolicLink(), true);
      assert.equal(await archive.has(ID), false);
    });
    await fixture(async ({ root, sourceRoot, archive, input }) => {
      const outside = join(root, "retained-hardlink.txt"); await writeFile(outside, "shared bytes\n");
      await chmod(outside, 0o444);
      await link(outside, join(sourceRoot, "same-inode.txt")); const before = await lstat(outside);
      await archive.archive(input, async () => {}); await missing(sourceRoot);
      assert.equal(await readFile(outside, "utf8"), "shared bytes\n"); assert.equal((await lstat(outside)).mode, before.mode);
      await mkdir(sourceRoot); await writeFile(join(sourceRoot, "new-work.txt"), "never overwrite\n");
      await assert.rejects(archive.restore(input), { code: "TASK_CHECKOUT_ARCHIVE_CONFLICT" });
      assert.equal(await readFile(join(sourceRoot, "new-work.txt"), "utf8"), "never overwrite\n");
      assert.equal(await archive.restore({ ...input, id: "1".repeat(64) }), false);
    });
  });

  await assertContractCase("FR-RUNTIME-008/NFR-REL-001: a partial quarantine can restore from CAS, while unexpected quarantine work is retained and refused", async () => {
    for (const unexpected of [false, true]) await fixture(async ({ sourceRoot, archiveRoot, archive, input, configuration }) => {
      for (const name of ["a.txt", "b.txt"]) { await writeFile(join(sourceRoot, name), `${name} saved\n`); await utimes(join(sourceRoot, name), 1700000000, 1700000000); }
      await archive.archive(input, async () => {}); const { ready } = await current(archiveRoot);
      // A durable receipt and an incomplete matching directory model a crash
      // between verified unlinks. No source or Git fixture is shared externally.
      await duplicatePartialQuarantine(ready, { "a.txt": "a.txt saved\n", ...(unexpected ? { "new-work.txt": "new bytes must survive\n" } : {}) });
      const restarted = new TaskCheckoutArchive(configuration);
      assert.equal(await restarted.needsCleanup(ID), true);
      if (unexpected) {
        await assert.rejects(restarted.restore(input), { code: "TASK_CHECKOUT_ARCHIVE_CHANGED" });
        await missing(sourceRoot); assert.equal(await readFile(join(ready.quarantine, "new-work.txt"), "utf8"), "new bytes must survive\n");
      } else {
        assert.equal(await restarted.restore(input), true);
        for (const name of ["a.txt", "b.txt"]) assert.equal(await readFile(join(sourceRoot, name), "utf8"), `${name} saved\n`);
        await missing(ready.quarantine); assert.equal(await restarted.has(ID), true);
        assert.equal(await restarted.needsCleanup(ID), false);
      }
    });
  });

  await assertContractCase("FR-RUNTIME-008: expensive capture is outside the physical mutation lease and all destructive guards run inside it", async () => {
    let leased = false, acquisitions = 0;
    await fixture(async ({ sourceRoot, archive, input }) => {
      await writeFile(join(sourceRoot, "a.txt"), "same CAS bytes\n");
      let calls = 0;
      await archive.archive(input, async () => { assert.equal(leased, ++calls > 1); });
      assert.equal(calls, 3); assert.equal(acquisitions, 1);
      assert.equal(await archive.restore(input), true); assert.equal(acquisitions, 2);
    }, { withMutation: async (_source, action) => {
      assert.equal(leased, false); acquisitions++; leased = true;
      try { return await action(); } finally { leased = false; }
    } });
  });

  await assertContractCase("NFR-REL-001: concurrent groups deduplicate one complete immutable CAS object", async () => {
    await fixture(async ({ root, sourceRoot, archiveRoot, archive, input }) => {
      const other = { id: "2".repeat(64), sourceRoot: join(root, "workspaces", "@other-checkout") };
      await mkdir(other.sourceRoot);
      await writeFile(join(sourceRoot, "one.txt"), "shared immutable bytes\n");
      await writeFile(join(other.sourceRoot, "two.txt"), "shared immutable bytes\n");
      await Promise.all([archive.archive(input, async () => {}), archive.archive(other, async () => {})]);
      assert.equal((await casObjects(archiveRoot)).length, 1);
      assert.deepEqual(await Promise.all([archive.restore(input), archive.restore(other)]), [true, true]);
      assert.equal(await readFile(join(sourceRoot, "one.txt"), "utf8"), "shared immutable bytes\n");
      assert.equal(await readFile(join(other.sourceRoot, "two.txt"), "utf8"), "shared immutable bytes\n");
    });
  });

  await assertContractCase("FR-RUNTIME-008/NFR-SEC-001: only an explicitly proven root relocation translates receipt coordinates; historical custody bytes remain immutable", async () => {
    await fixture(async ({ root, sourceRoot, archiveRoot, archive, input, configuration }) => {
      await writeFile(join(sourceRoot, "a.txt"), "a.txt saved\n");
      await writeFile(join(sourceRoot, "b.txt"), "b.txt saved\n");
      for (const name of ["a.txt", "b.txt"]) await utimes(join(sourceRoot, name), 1700000000, 1700000000);
      await archive.archive(input, async () => {});
      const old = await current(archiveRoot), priorReadyBytes = await readFile(join(old.directory, "ready.json"));
      await duplicatePartialQuarantine(old.ready, { "a.txt": "a.txt saved\n" });
      const oldParent = join(root, "workspaces"), newParent = join(root, "relocated-workspaces"), newArchive = join(root, "relocated-private-archive");
      await rename(oldParent, newParent); await rename(archiveRoot, newArchive);
      const moved = { ...input, sourceRoot: join(newParent, "@owned-checkout") };
      const unproved = new TaskCheckoutArchive({ ...configuration, root: newArchive });
      await assert.rejects(unproved.restore(moved), { code: "TASK_CHECKOUT_ARCHIVE_CONFLICT" });
      await missing(moved.sourceRoot);
      const resolveSourceRoot = historical => historical.startsWith(oldParent + "/") || historical.startsWith(oldParent + "\\")
        ? join(newParent, relative(oldParent, historical)) : historical;
      const proved = new TaskCheckoutArchive({ ...configuration, root: newArchive, resolveSourceRoot });
      assert.equal(await proved.needsCleanup(ID), true);
      assert.equal(await proved.restore(moved), true);
      for (const name of ["a.txt", "b.txt"]) assert.equal(await readFile(join(moved.sourceRoot, name), "utf8"), `${name} saved\n`);
      assert.equal(await proved.needsCleanup(ID), false);
      const archivedDirectory = join(newArchive, "archives", ID, "generations", old.pointer.generation);
      assert.deepEqual(await readFile(join(archivedDirectory, "ready.json")), priorReadyBytes);
      const pointerBefore = await readFile(join(newArchive, "archives", ID, "current.json"));
      assert.equal(hash(priorReadyBytes), JSON.parse(pointerBefore).readySha256);
      await writeFile(join(moved.sourceRoot, "b.txt"), "new generation after relocation\n");
      await proved.archive(moved, async () => {});
      assert.equal((await current(newArchive)).ready.sourceRoot, moved.sourceRoot);
      assert.deepEqual(await readFile(join(archivedDirectory, "ready.json")), priorReadyBytes);
      assert.equal(await proved.restore(moved), true);
      assert.equal(await readFile(join(moved.sourceRoot, "b.txt"), "utf8"), "new generation after relocation\n");
    });
  });

  await assertContractCase("NFR-REL-001: failed or aborted CAS capture discards only its owned temporary and preserves changed source", async () => {
    for (const scenario of ["abort", "source-change"]) {
      let sequence = 0, target; const controller = new AbortController();
      await fixture(async ({ sourceRoot, archiveRoot, archive, input }) => {
        target = join(sourceRoot, "saved.txt"); await writeFile(target, "saved source\n");
        await assert.rejects(archive.archive(input, async () => {}, controller.signal),
          { code: scenario === "abort" ? "TASK_CHECKOUT_ARCHIVE_ABORTED" : "TASK_CHECKOUT_ARCHIVE_CHANGED" });
        assert.equal(await readFile(target, "utf8"), scenario === "abort" ? "saved source\n" : "new source while capture starts\n");
        assert.deepEqual(await temporaryObjects(archiveRoot), [], "no failed capture gzip remains after the owned operation settles");
        assert.equal(await archive.has(ID), false);
      }, { createId: () => {
        sequence++;
        if (sequence === 2) {
          if (scenario === "abort") controller.abort();
          else writeFileSync(target, "new source while capture starts\n");
        }
        return `failure-${sequence}`;
      } });
    }
  });

  await assertContractCase("NFR-REL-001/NFR-SEC-001: failed or cancelled restore removes its verified stage but preserves unfamiliar staged work", async () => {
    for (const scenario of ["refused", "abort", "unfamiliar", "changed"]) {
      let failPublication = false, observedStage; const controller = new AbortController();
      await fixture(async ({ sourceRoot, archiveRoot, archive, input }) => {
        await mkdir(join(sourceRoot, "nested")); await writeFile(join(sourceRoot, "nested", "saved.txt"), "retained source\n");
        await archive.archive(input, async () => {});
        const before = await current(archiveRoot); failPublication = true;
        await assert.rejects(archive.restore(input, controller.signal), error => scenario === "abort"
          ? error.code === "TASK_CHECKOUT_ARCHIVE_ABORTED" : error.message === "FIXTURE_PUBLICATION_REFUSED");
        await missing(sourceRoot);
        const remaining = (await readdir(dirname(sourceRoot))).filter(name => name.startsWith(".orchestra-checkout-restore-"));
        if (scenario === "unfamiliar" || scenario === "changed") {
          assert.equal(remaining.length, 1);
          if (scenario === "unfamiliar") assert.equal(await readFile(join(observedStage, "human-note.txt"), "utf8"), "unfamiliar work must remain\n");
          assert.equal(await readFile(join(observedStage, "nested", "saved.txt"), "utf8"),
            scenario === "changed" ? "changed staged work must remain\n" : "retained source\n");
        } else assert.deepEqual(remaining, [], "the unpublished verified staging tree is removed on failure/abort");
        assert.deepEqual((await current(archiveRoot)).ready, before.ready, "cleanup never changes durable recovery custody");
        failPublication = false;
        assert.equal(await archive.restore(input), true);
        assert.equal(await readFile(join(sourceRoot, "nested", "saved.txt"), "utf8"), "retained source\n");
      }, { withMutation: async (sourceRoot, action) => {
        if (!failPublication) return action();
        const name = (await readdir(dirname(sourceRoot))).find(value => value.startsWith(".orchestra-checkout-restore-"));
        assert.ok(name); observedStage = join(dirname(sourceRoot), name);
        if (scenario === "abort") { controller.abort(); return action(); }
        if (scenario === "unfamiliar") await writeFile(join(observedStage, "human-note.txt"), "unfamiliar work must remain\n");
        if (scenario === "changed") await writeFile(join(observedStage, "nested", "saved.txt"), "changed staged work must remain\n");
        throw new Error("FIXTURE_PUBLICATION_REFUSED");
      } });
    }
  });
}
