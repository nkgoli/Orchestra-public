/** Capture requested conversation-workspace content revisions without exporting file bodies. Exclude runtime/dependency directories and inspect a managed output link only when its exact target is supplied. */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { MAX_MANAGED_WORKSPACE_BYTES } from "./managed-workspace-limits.js";

const MAX_FILES = 20_000;
const MAX_BYTES = MAX_MANAGED_WORKSPACE_BYTES;
// Runtime custody and reinstallable dependencies do not describe Task source.
// Keep this independent of agent-authored ignore files so source changes remain
// observable even when a Task changes .gitignore.
const EXCLUDED_DIRECTORIES = new Set([
  ".git", ".orchestra", "node_modules", ".npm-cache", ".venv", "venv", "__pycache__",
]);

/** A local source snapshot exceeded its bound without producing evidence. */
export class WorkspaceSnapshotEvidenceBoundError extends Error {
  /** Report that evidence could not be produced within the workspace file/byte bounds. */
  constructor() {
    super("CONVERSATIONAL_WORKSPACE_EVIDENCE_BOUND_EXCEEDED");
    this.name = "WorkspaceSnapshotEvidenceBoundError";
  }
}

export interface WorkspaceSnapshotEvidence {
  readonly digest: string;
  readonly sizeBytes: number;
  readonly fileCount: number;
  /** Bounded content revisions only; file bodies never cross this boundary. */
  readonly files: readonly WorkspaceSnapshotFileEvidence[];
}

export interface WorkspaceSnapshotFileEvidence {
  readonly relativePath: string;
  readonly digest: string;
  readonly sizeBytes: number;
  /** Flag only obvious conflicts on named evidence. Presence never certifies a render or playback. */
  readonly invalidMedia?: true;
  /** PNG frame dimensions for comparison checks, excluded from the persisted digest manifest. */
  readonly pngSize?: { readonly width: number; readonly height: number };
}

/** Screen the first KiB in memory while hashing. Never parse/decompress content or retain samples. */
function invalidMediaHeader(path: string, prefix: Buffer, size: number): boolean {
  const head = prefix.toString("latin1");
  switch (extname(path).toLowerCase()) {
    case ".png": return size < 24 || !head.startsWith("\x89PNG\r\n\x1a\n") || head.slice(12, 16) !== "IHDR";
    case ".jpg":
    case ".jpeg": return !head.startsWith("\xff\xd8\xff");
    case ".gif": return size < 10 || !/^GIF8[79]a/u.test(head);
    case ".webp": return !head.startsWith("RIFF") || head.slice(8, 12) !== "WEBP";
    case ".glb": return size < 20 || !head.startsWith("glTF") || prefix.readUInt32LE(8) !== size;
    // Legacy, extended Blender 5, gzip, Zstandard and skippable Zstandard frames.
    case ".blend": return size < 12 || !/^(?:BLENDER(?:[-_][vV]\d{3}|\d+-\d{2}v\d{4})|\x1f\x8b\x08|\x28\xb5\x2f\xfd|[\x50-\x5f]\x2a\x4d\x18)/u.test(head);
    case ".wav": return !/^(?:RIFF|RF64|RIFX|BW64)[\s\S]{4}WAVE|^riff/u.test(head);
    case ".ogg": return !head.startsWith("OggS");
    case ".mp3": return !/^(?:ID3|APETAGEX|\xff[\xe0-\xff])/u.test(head);
    case ".mp4": return !/^(?:ftyp|styp|moov|wide|free|skip|mdat|moof|sidx|uuid)$/u.test(head.slice(4, 8));
    case ".webm": return !head.startsWith("\x1a\x45\xdf\xa3");
    case ".pdf": return !head.includes("%PDF-");
    case ".stl": return !/^(?:\xef\xbb\xbf)?\s*solid\b/iu.test(head) && (size < 84 || size !== 84 + 50 * prefix.readUInt32LE(80));
    default: return false;
  }
}

/** Resolve only the service-owned Output mount for this attempt. All links below it remain forbidden. */
async function selectedLocation(root: string, physicalRoot: string, relativePath: string, managedOutputRoot?: string) {
  const parts = relativePath.replaceAll("\\", "/").split("/");
  if (parts.some(part => !part || part === "." || part === ".." || part.includes(":")) ||
    relativePath.startsWith("/") || /^[A-Za-z]:/u.test(relativePath)) {
    throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
  }
  let current = root;
  let physicalBase = physicalRoot;
  let segments = parts;
  let outputMount: string | undefined;
  if (parts[0] === "output" && parts.length > 1) {
    const mount = join(root, "output");
    const mountStat = await lstat(mount).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (mountStat?.isSymbolicLink()) {
      if (managedOutputRoot === undefined) throw new Error("PROJECT_OUTPUT_BINDING_CHANGED");
      const expected = await realpath(managedOutputRoot);
      if (await realpath(mount) !== expected) throw new Error("PROJECT_OUTPUT_BINDING_CHANGED");
      current = expected;
      physicalBase = expected;
      segments = parts.slice(1);
      outputMount = mount;
    }
  }
  return { parts, current, physicalBase, segments, outputMount };
}

/** Hash only files explicitly named by a Task owner, so build output is never submitted implicitly. */
export async function captureSelectedWorkspaceEvidence(
  root: string,
  paths: readonly string[],
  managedOutputRoot?: string,
  budget?: { remainingBytes: number; readonly signal: AbortSignal },
): Promise<WorkspaceSnapshotEvidence> {
  const files: WorkspaceSnapshotFileEvidence[] = [];
  if (paths.length > 64) throw new WorkspaceSnapshotEvidenceBoundError();
  const physicalRoot = await realpath(root);
  for (const relativePath of [...new Set(paths)].sort()) {
    const { parts, current: base, physicalBase, segments, outputMount } =
      await selectedLocation(root, physicalRoot, relativePath, managedOutputRoot);
    let current = base;
    let missing = false;
    for (const part of segments) {
      budget?.signal.throwIfAborted();
      current = join(current, part);
      const stat = await lstat(current).catch((error: unknown) => {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
        throw error;
      });
      if (stat === null) { missing = true; break; }
      if (stat.isSymbolicLink()) throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
    }
    if (missing) continue;
    const stat = await lstat(current);
    if (!stat.isFile()) throw new Error("TASK_REPORT_PATH_NOT_FILE");
    const physicalFile = await realpath(current);
    const contained = relative(physicalBase, physicalFile);
    if (!contained || isAbsolute(contained) || contained === ".." || contained.startsWith(`..${sep}`)) {
      throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
    }
    if (budget) {
      budget.signal.throwIfAborted();
      if (stat.size > budget.remainingBytes) throw new WorkspaceSnapshotEvidenceBoundError();
      // Charge even failed observations, including a file that changes while hashing.
      budget.remainingBytes -= stat.size;
    }
    const hash = createHash("sha256");
    const prefix = Buffer.alloc(Math.min(stat.size, 1024));
    let read = 0;
    const options = budget ? { signal: budget.signal, end: Math.max(0, stat.size - 1) } : undefined;
    for await (const chunk of createReadStream(current, options)) {
      if (read < prefix.length) chunk.copy(prefix, read, 0, prefix.length - read);
      read += chunk.length;
      hash.update(chunk);
    }
    const after = await lstat(current);
    if (read !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || await realpath(current) !== physicalFile ||
        outputMount !== undefined && await realpath(outputMount) !== physicalBase) {
      throw new Error("TASK_REPORT_FILE_CHANGED_DURING_CAPTURE");
    }
    const invalid = invalidMediaHeader(relativePath, prefix, stat.size);
    const pngSize = !invalid && extname(relativePath).toLowerCase() === ".png" && prefix.length >= 24
      ? { width: prefix.readUInt32BE(16), height: prefix.readUInt32BE(20) } : undefined;
    files.push({ relativePath: parts.join("/"), digest: `sha256:${hash.digest("hex")}`, sizeBytes: stat.size,
      ...(invalid ? { invalidMedia: true as const } : {}),
      ...(pngSize?.width && pngSize.height ? { pngSize } : {}) });
  }
  const manifest = createHash("sha256");
  let sizeBytes = 0;
  for (const file of files) {
    const line = `${file.relativePath}\0${file.sizeBytes}\0${file.digest}\n`;
    manifest.update(line, "utf8");
    sizeBytes += Buffer.byteLength(line);
  }
  return { digest: `sha256:${manifest.digest("hex")}`, sizeBytes: Math.max(1, sizeBytes), fileCount: files.length, files };
}

/**
 * ADR-350: read one file a Task owner cited, under the same rules as the report snapshot: a
 * workspace-relative path with only the authorized Output mount. Returns undefined when the file is missing, not a
 * regular file or larger than maxBytes. Optional automatic inspection can also reject hard links and cancel reads.
 */
export async function readSelectedWorkspaceFile(root: string, relativePath: string, maxBytes: number,
  managedOutputRoot?: string, options?: { readonly requireSingleLink: boolean; readonly signal: AbortSignal }): Promise<Uint8Array | undefined> {
  const { current: base, segments, physicalBase, outputMount } =
    await selectedLocation(root, await realpath(root), relativePath, managedOutputRoot);
  let current = base;
  for (const part of segments) {
    current = join(current, part);
    const stat = await lstat(current).catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    });
    if (stat === null) return undefined;
    if (stat.isSymbolicLink()) throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
  }
  const stat = await lstat(current);
  if (!stat.isFile() || stat.size > maxBytes || options?.requireSingleLink && stat.nlink !== 1) return undefined;
  const physicalFile = await realpath(current);
  const contained = relative(physicalBase, physicalFile);
  if (!contained || isAbsolute(contained) || contained === ".." || contained.startsWith(`..${sep}`)) {
    throw new Error("TASK_REPORT_PATH_OUTSIDE_WORKSPACE");
  }
  // Bound the read itself in case the file grows after the first stat.
  const bytes = Buffer.alloc(stat.size);
  let read = 0;
  if (stat.size) for await (const chunk of createReadStream(current, { end: stat.size - 1, signal: options?.signal })) {
    chunk.copy(bytes, read);
    read += chunk.length;
  }
  const after = await lstat(current);
  if (read !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
    options?.requireSingleLink && (after.nlink !== 1 || after.ino !== stat.ino || after.dev !== stat.dev) ||
    await realpath(current) !== physicalFile || outputMount !== undefined && await realpath(outputMount) !== physicalBase) {
    throw new Error("TASK_REPORT_FILE_CHANGED_DURING_CAPTURE");
  }
  return bytes;
}

/** Content-addressed, symlink-safe evidence for a service-managed conversation workspace. */
export async function captureWorkspaceSnapshotEvidence(
  root: string,
  managedOutputRoot?: string,
): Promise<WorkspaceSnapshotEvidence> {
  const entries: WorkspaceSnapshotFileEvidence[] = [];
  let totalBytes = 0;
  await visit(root);
  if (managedOutputRoot !== undefined) {
    // Follow only the service-owned Output binding for this exact attempt.
    const mount = join(root, "output");
    if ((await lstat(mount)).isSymbolicLink()) {
      const expected = await realpath(managedOutputRoot);
      if (await realpath(mount) !== expected) throw new Error("PROJECT_OUTPUT_BINDING_CHANGED");
      await visit(expected, expected, "output/");
      if (await realpath(mount) !== expected) throw new Error("PROJECT_OUTPUT_BINDING_CHANGED");
    }
  }
  entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath, "en"));
  const hash = createHash("sha256");
  const files: WorkspaceSnapshotFileEvidence[] = [];
  let encodedBytes = 0;
  for (const entry of entries) {
    const header = Buffer.from(
      `${entry.relativePath}\0${entry.sizeBytes}\0${entry.digest.slice(7)}\n`,
      "utf8",
    );
    hash.update(header);
    encodedBytes += header.byteLength;
    files.push(entry);
  }
  return {
    digest: `sha256:${hash.digest("hex")}`,
    sizeBytes: Math.max(1, encodedBytes),
    fileCount: entries.length,
    files,
  };

  /** Walk ordinary files within capture limits, skipping missing paths, symlinks and fixed excluded directories. */
  async function visit(path: string, base = root, prefix = ""): Promise<void> {
    let stat;
    try {
      stat = await lstat(path);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const children = await readdir(path, { withFileTypes: true });
      for (const child of children) {
        if (child.name === ".git" || child.isDirectory() && EXCLUDED_DIRECTORIES.has(child.name.toLowerCase())) continue;
        await visit(join(path, child.name), base, prefix);
      }
      return;
    }
    if (!stat.isFile()) return;
    if (entries.length >= MAX_FILES || stat.size > MAX_BYTES - totalBytes) {
      throw new WorkspaceSnapshotEvidenceBoundError();
    }
    const bytes = await readFile(path);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_BYTES) {
      throw new WorkspaceSnapshotEvidenceBoundError();
    }
    entries.push({
      relativePath: prefix + relative(base, path).split(sep).join("/"),
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      sizeBytes: bytes.byteLength,
    });
  }
}
