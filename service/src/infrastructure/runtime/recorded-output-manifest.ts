/** ADR-224/UI-159: presentation reads Orchestra metadata, never the submitted file tree. */
import { link, lstat, mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { taskReportPath } from "../../domain/index.js";

const MAX_BYTES = 4 * 1024 * 1024;
/** Publish a complete fsynced manifest once; identical concurrent revisions reuse the existing file. */
export async function recordOutputManifest(store: string, revision: string, files: readonly string[]): Promise<void> {
  const root = join(store, "manifests");
  await mkdir(root, { recursive: true });
  const directory = await lstat(root);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
  const value = { revision, files };
  validate(value);
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
  /** A revision has one immutable file list; an existing different list is corruption. */
  const accepts = (existing: Awaited<ReturnType<typeof readOutputManifest>>): boolean => {
    if (existing === undefined) return false;
    if (existing.revision !== revision || existing.files.length !== files.length ||
        existing.files.some((file, index) => file !== files[index])) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
    return true;
  };
  if (accepts(await readOutputManifest(store, revision))) return;
  const temporary = join(root, `${revision}.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    try { await link(temporary, join(root, `${revision}.json`)); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST" ||
          !accepts(await readOutputManifest(store, revision))) throw error;
    }
  }
  finally { await rm(temporary, { force: true }); }
}

/** Resolve a full or unique short revision and validate recorded metadata without scanning delivered files. */
export async function readOutputManifest(store: string, revision: string): Promise<{ revision: string; files: readonly string[] } | undefined> {
  if (!/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/u.test(revision)) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
  const root = join(store, "manifests");
  try {
    const directory = await lstat(root);
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
    const names = revision.length === 64 ? [`${revision}.json`] : (await readdir(root))
      .filter(name => /^[a-f0-9]{64}\.json$/u.test(name) && name.startsWith(revision));
    if (names.length === 0) return undefined;
    if (names.length !== 1) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
    const path = join(root, names[0]!);
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > MAX_BYTES) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
    const value = JSON.parse(await readFile(path, "utf8")) as { revision: string; files: readonly string[] };
    validate(value);
    if (`${value.revision}.json` !== names[0]) throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
    return value;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Require a full revision digest and bounded, unique normalized report paths. */
function validate(value: { revision: string; files: readonly string[] }): void {
  if (value === null || typeof value !== "object" || typeof value.revision !== "string" ||
    !/^[a-f0-9]{64}$/u.test(value.revision) || !Array.isArray(value.files) || value.files.length > 10_000 ||
    value.files.some(path => typeof path !== "string" || taskReportPath(path) !== path) || new Set(value.files).size !== value.files.length) {
    throw new Error("PROJECT_OUTPUT_MANIFEST_INVALID");
  }
}
