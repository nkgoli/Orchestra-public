/** ADR-353: the project archive's container round-trips files exactly and refuses hostile archives before they reach the disk. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  PROJECT_ARCHIVE_BOUNDS, ProjectArchiveError, archivePathValid, digestFile, listArchiveFiles, readArchive, writeArchive,
} from "../../../../dist/infrastructure/index.js";
import { assertContractCase } from "../../../../../testkit/scenarios/contract-case.mjs";
import { createFileLinkFixture } from "../../../../../app/src-tauri/test-support/file-link-fixture.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A folder for one case, removed afterwards. */
async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** A raw ustar header, for archives the writer would never produce. */
function rawHeader(name, size, type = "0", { magic = "ustar\0", corruptSum = false } = {}) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100, 8, "ascii");
  block.write("0000000\0", 108, 8, "ascii");
  block.write("0000000\0", 116, 8, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  block.write("00000000000\0", 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii");
  block.write(type, 156, 1, "ascii");
  block.write(magic, 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  const sum = block.reduce((total, byte) => total + byte, 0) + (corruptSum ? 1 : 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

/** A gzip-compressed tar of raw entries, ending with the two zero blocks unless told otherwise. */
function rawArchive(entries, { end = true, trailing = Buffer.alloc(0) } = {}) {
  const blocks = [];
  for (const { name, data = Buffer.alloc(0), type = "0", options } of entries) {
    blocks.push(rawHeader(name, data.length, type, options), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  if (end) blocks.push(Buffer.alloc(1024));
  blocks.push(trailing);
  return gzipSync(Buffer.concat(blocks));
}

/** Expect a typed archive refusal and an empty quarantine (the caller removes it). */
async function refuses(root, bytes, reasonCode, bounds) {
  const source = join(root, `hostile-${Math.random().toString(16).slice(2)}.orchestra-project`);
  await writeFile(source, bytes);
  const quarantine = join(root, `quarantine-${Math.random().toString(16).slice(2)}`);
  await mkdir(quarantine);
  await assert.rejects(readArchive(source, quarantine, bounds), (error) => {
    assert.ok(error instanceof ProjectArchiveError, String(error));
    assert.equal(error.reasonCode, reasonCode);
    return true;
  });
}

/** Verify round trips, long and Unicode paths, digests while writing, and every refusal. */
export async function verifyContract() {
  await assertContractCase("ADR-353: an archive round-trips files, long paths and Unicode names exactly", async (t) => {
    const root = await scratch(t);
    const big = Buffer.alloc(70_000, 7);
    const sourceFile = join(root, "large.bin");
    await writeFile(sourceFile, big);
    const longPath = `files/project-output/revisions/${"a".repeat(64)}/${"deep/".repeat(30)}result.txt`;
    const entries = [
      { path: "manifest.json", bytes: Buffer.from('{"format":1}') },
      { path: "history/events.jsonl", bytes: Buffer.from("") },
      { path: "files/project-evidence/large.bin", file: sourceFile, expected: { path: "files/project-evidence/large.bin", ...(await digestFile(sourceFile)) } },
      { path: longPath, bytes: Buffer.from("deep") },
      { path: "files/project-inputs/naïve résumé.md", bytes: Buffer.from("unicode") },
      { path: `files/${"b".repeat(120)}/x.txt`, bytes: Buffer.from("split") },
    ];
    const target = join(root, "Game.orchestra-project");
    const written = await writeArchive(target, entries);
    assert.ok(written.bytes > 0);
    assert.deepEqual((await readdir(root)).filter((name) => name.endsWith(".partial")), [], "no partial file remains");
    const quarantine = join(root, "quarantine");
    await mkdir(quarantine);
    const read = await readArchive(target, quarantine);
    assert.deepEqual(read.map(({ path }) => path), entries.map(({ path }) => path), "entries keep their order");
    assert.equal(read[0].path, "manifest.json");
    for (const entry of entries) {
      const bytes = "bytes" in entry ? Buffer.from(entry.bytes) : await readFile(entry.file);
      const found = read.find(({ path }) => path === entry.path);
      assert.deepEqual(found, { path: entry.path, bytes: bytes.length, sha256: sha(bytes) });
      assert.deepEqual(await readFile(join(quarantine, ...entry.path.split("/"))), bytes);
    }
  });

  await assertContractCase("ADR-353: the writer refuses a file that changed since its digest, and keeps an earlier archive", async (t) => {
    const root = await scratch(t);
    const file = join(root, "candidate.json");
    await writeFile(file, "first");
    const expected = { path: "git/candidates/a.json", ...(await digestFile(file)) };
    const target = join(root, "Game.orchestra-project");
    await writeFile(target, "earlier archive");
    await writeFile(file, "changed");
    await assert.rejects(writeArchive(target, [{ path: "git/candidates/a.json", file, expected }]),
      (error) => error instanceof ProjectArchiveError && error.reasonCode === "PROJECT_ARCHIVE_SOURCE_CHANGED");
    assert.equal(await readFile(target, "utf8"), "earlier archive");
    assert.deepEqual((await readdir(root)).sort(), ["Game.orchestra-project", "candidate.json"]);
    await assert.rejects(writeArchive(target, [{ path: "a", bytes: Buffer.from("1") }, { path: "A", bytes: Buffer.from("2") }]),
      (error) => error.reasonCode === "PROJECT_ARCHIVE_PATH_DUPLICATE");
    await assert.rejects(writeArchive(target, [{ path: "../escape", bytes: Buffer.from("1") }]),
      (error) => error.reasonCode === "PROJECT_ARCHIVE_PATH_INVALID");
  });

  await assertContractCase("ADR-353: archive paths must be safe to create on Windows and POSIX", () => {
    for (const path of ["manifest.json", "files/project-inputs/abc/def.png", "files/naïve.md"]) assert.ok(archivePathValid(path), path);
    for (const path of ["", "/abs", "a//b", "a/./b", "a/../b", "..", "a\\b", "C:/x", "a/b:stream", "a/CON", "a/nul.txt", "a/com1",
      "a/trailing.", "a/trailing ", "a/\u0000", "a/\u001b", "x".repeat(1025), `${"y".repeat(256)}/z`, "e\u0301"]) {
      assert.equal(archivePathValid(path), false, JSON.stringify(path));
    }
  });

  await assertContractCase("ADR-353: listing a store refuses links and lists files in a stable order", async (t) => {
    const root = await scratch(t);
    const store = join(root, "store");
    await mkdir(join(store, "b"), { recursive: true });
    await writeFile(join(store, "b", "2.txt"), "2");
    await writeFile(join(store, "a.txt"), "1");
    assert.deepEqual((await listArchiveFiles(store, "files/x")).map(({ path }) => path), ["files/x/a.txt", "files/x/b/2.txt"]);
    assert.deepEqual(await listArchiveFiles(join(root, "absent"), "files/y"), []);
    await createFileLinkFixture(join(store, "a.txt"), join(store, "link.txt"));
    await assert.rejects(listArchiveFiles(store, "files/x"), (error) => error.reasonCode === "PROJECT_ARCHIVE_SOURCE_LINK");
  });

  await assertContractCase("ADR-353: the reader refuses links, devices, unsafe or duplicate paths and broken headers", async (t) => {
    const root = await scratch(t);
    await refuses(root, rawArchive([{ name: "link", type: "2" }]), "PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    await refuses(root, rawArchive([{ name: "hard", type: "1" }]), "PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    await refuses(root, rawArchive([{ name: "device", type: "3" }]), "PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    await refuses(root, rawArchive([{ name: "folder/", type: "5" }]), "PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    await refuses(root, rawArchive([{ name: "gnu-long", type: "L", data: Buffer.from("x") }]), "PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    await refuses(root, rawArchive([{ name: "../escape.txt", data: Buffer.from("x") }]), "PROJECT_ARCHIVE_PATH_INVALID");
    await refuses(root, rawArchive([{ name: "/etc/passwd", data: Buffer.from("x") }]), "PROJECT_ARCHIVE_PATH_INVALID");
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1") }, { name: "A.TXT", data: Buffer.from("2") }]), "PROJECT_ARCHIVE_PATH_DUPLICATE");
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1"), options: { corruptSum: true } }]), "PROJECT_ARCHIVE_HEADER_INVALID");
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1"), options: { magic: "ustar " } }]), "PROJECT_ARCHIVE_FORMAT_UNSUPPORTED");
    const pax = (record) => [{ name: "PaxHeaders/0", type: "x", data: Buffer.from(record) }, { name: "entry", data: Buffer.from("x") }];
    await refuses(root, rawArchive(pax("13 path=../x\n")), "PROJECT_ARCHIVE_PATH_INVALID");
    await refuses(root, rawArchive(pax("13 linkpath=x\n")), "PROJECT_ARCHIVE_ENTRY_INVALID");
    await refuses(root, rawArchive(pax("99 path=a.txt\n")), "PROJECT_ARCHIVE_ENTRY_INVALID");
  });

  await assertContractCase("ADR-353: the reader refuses truncation, trailing data, bombs and a non-empty quarantine", async (t) => {
    const root = await scratch(t);
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1") }], { end: false }), "PROJECT_ARCHIVE_TRUNCATED");
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1") }], { trailing: Buffer.from("junk") }), "PROJECT_ARCHIVE_TRAILING_DATA");
    await refuses(root, rawArchive([{ name: "a.txt", data: Buffer.from("1") }], { trailing: Buffer.alloc(2 * 1024 * 1024) }), "PROJECT_ARCHIVE_TRAILING_DATA");
    const truncated = rawArchive([{ name: "a.txt", data: Buffer.alloc(4096, 1) }]);
    await refuses(root, truncated.subarray(0, truncated.length - 10), "PROJECT_ARCHIVE_UNREADABLE");
    await refuses(root, Buffer.from("not gzip at all"), "PROJECT_ARCHIVE_UNREADABLE");
    const small = { ...PROJECT_ARCHIVE_BOUNDS, maxEntries: 2, maxEntryBytes: 100, maxTotalBytes: 150 };
    await refuses(root, rawArchive([{ name: "a", data: Buffer.alloc(101) }]), "PROJECT_ARCHIVE_ENTRY_TOO_LARGE", small);
    await refuses(root, rawArchive([{ name: "a", data: Buffer.alloc(100) }, { name: "b", data: Buffer.alloc(100) }]), "PROJECT_ARCHIVE_TOO_LARGE", small);
    await refuses(root, rawArchive([{ name: "a" }, { name: "b" }, { name: "c" }]), "PROJECT_ARCHIVE_ENTRY_COUNT_INVALID", small);
    const source = join(root, "ok.orchestra-project");
    await writeFile(source, rawArchive([{ name: "a.txt", data: Buffer.from("1") }]));
    const occupied = join(root, "occupied");
    await mkdir(occupied);
    await writeFile(join(occupied, "x"), "x");
    await assert.rejects(readArchive(source, occupied), (error) => error.reasonCode === "PROJECT_ARCHIVE_QUARANTINE_INVALID");
    const fresh = join(root, "fresh");
    await mkdir(fresh);
    assert.deepEqual(await readArchive(source, fresh), [{ path: "a.txt", bytes: 1, sha256: sha(Buffer.from("1")) }]);
  });
}
