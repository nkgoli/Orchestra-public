/** NFR-SEC-001/NFR-REL-001: real link fixtures without changing Windows privileges. Test-only. */
import assert from "node:assert/strict";
import { lstat, readFile, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Windows directory junctions need neither elevation nor Developer Mode. POSIX
 * keeps file-symlink coverage. Return the path that reaches the original file
 * through the link; callers can test both the linked leaf and linked ancestors.
 */
export async function createFileLinkFixture(target, link) {
  const file = resolve(target);
  const directoryLink = process.platform === "win32";
  await symlink(directoryLink ? dirname(file) : file, link, directoryLink ? "junction" : "file");
  assert.equal((await lstat(link)).isSymbolicLink(), true, "fixture must be a real filesystem link");
  const linkedFile = directoryLink ? join(link, basename(file)) : link;
  assert.deepEqual(await readFile(linkedFile), await readFile(file), "link must reach the original file");
  return linkedFile;
}
