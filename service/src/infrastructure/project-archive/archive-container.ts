/**
 * ADR-353: the project archive's container, a gzip-compressed POSIX tar of regular files only.
 * The writer streams each file and checks it against the digest the manifest promised; the reader
 * extracts into an empty quarantine folder, refusing links, devices, unsafe or duplicate paths and
 * anything past fixed bounds, and returns every entry's size and SHA-256.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

/** Fixed bounds that protect the importing machine; they guard a contract, not a preference (ADR-327). */
export const PROJECT_ARCHIVE_BOUNDS = {
  maxEntries: 250_000,
  /** The largest size a ustar header can state. */
  maxEntryBytes: 8 * 1024 ** 3 - 1,
  maxTotalBytes: 32 * 1024 ** 3,
  maxPathBytes: 1024,
  maxSegmentBytes: 255,
  maxPaxBytes: 64 * 1024,
} as const;

export type ProjectArchiveBounds = { readonly [Key in keyof typeof PROJECT_ARCHIVE_BOUNDS]: number };

/** One entry to write: bytes in hand, or a local file whose size and digest the manifest already states. */
export type ArchiveEntrySource =
  | { readonly path: string; readonly bytes: Uint8Array }
  | { readonly path: string; readonly file: string; readonly expected: ArchiveEntryDigest };

/** An entry's archive path, size and SHA-256 in lowercase hex. */
export interface ArchiveEntryDigest {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** A typed archive failure; the reason is the public message. */
export class ProjectArchiveError extends Error {
  override readonly name = "ProjectArchiveError";
  constructor(readonly reasonCode: string) {
    super(reasonCode);
  }
}

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);
const MAX_TRAILING_BYTES = 1024 * 1024;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/iu;

/** True for a relative path that is safe to create on Windows and POSIX alike. */
export function archivePathValid(path: string, bounds: ProjectArchiveBounds = PROJECT_ARCHIVE_BOUNDS): boolean {
  if (typeof path !== "string" || path.length === 0 || Buffer.byteLength(path, "utf8") > bounds.maxPathBytes) return false;
  if (path !== path.normalize("NFC") || /[\u0000-\u001f\u007f\\:*?"<>|]/u.test(path)) return false;
  return path.split("/").every((segment) =>
    segment.length > 0 && segment !== "." && segment !== ".." &&
    Buffer.byteLength(segment, "utf8") <= bounds.maxSegmentBytes &&
    !/[. ]$/u.test(segment) && !WINDOWS_RESERVED.test(segment));
}

/** Read a file's size and SHA-256 in one pass. */
export async function digestFile(file: string): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * List a folder's regular files as archive paths under `prefix`, sorted, refusing links and
 * anything but files and folders so an archive never carries what a reader would refuse.
 */
export async function listArchiveFiles(root: string, prefix: string): Promise<readonly { readonly path: string; readonly file: string }[]> {
  const found: { path: string; file: string }[] = [];
  const visit = async (directory: string, relative: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((left, right) => compareText(left.name, right.name))) {
      const file = join(directory, entry.name);
      const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
      const info = await lstat(file);
      if (info.isSymbolicLink()) throw new ProjectArchiveError("PROJECT_ARCHIVE_SOURCE_LINK");
      if (info.isDirectory()) await visit(file, path);
      else if (info.isFile()) found.push({ path: `${prefix}/${path}`, file });
      else throw new ProjectArchiveError("PROJECT_ARCHIVE_SOURCE_UNSUPPORTED");
    }
  };
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (info === undefined) return [];
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ProjectArchiveError("PROJECT_ARCHIVE_SOURCE_LINK");
  await visit(root, "");
  return found;
}

/**
 * Write the entries, in the order given, to `target`. The archive is written beside the target and
 * renamed over it only when complete, so a failure leaves any earlier file untouched.
 */
export async function writeArchive(target: string, entries: readonly ArchiveEntrySource[],
  bounds: ProjectArchiveBounds = PROJECT_ARCHIVE_BOUNDS): Promise<{ readonly bytes: number }> {
  if (entries.length === 0 || entries.length > bounds.maxEntries) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_COUNT_INVALID");
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!archivePathValid(entry.path, bounds)) throw new ProjectArchiveError("PROJECT_ARCHIVE_PATH_INVALID");
    const key = foldedPath(entry.path);
    if (seen.has(key)) throw new ProjectArchiveError("PROJECT_ARCHIVE_PATH_DUPLICATE");
    seen.add(key);
  }
  const partial = join(dirname(target), `.${basename(target)}.${randomUUID()}.partial`);
  try {
    await pipeline(archiveBlocks(entries, bounds), createGzip({ level: 6 }), createWriteStream(partial, { flags: "wx" }));
    const handle = await open(partial, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
    await rename(partial, target);
    return { bytes: (await lstat(target)).size };
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Produce the tar stream: a header (and a pax header for long or non-ASCII paths) per entry, the data, padding and the end marker. */
async function* archiveBlocks(entries: readonly ArchiveEntrySource[], bounds: ProjectArchiveBounds): AsyncGenerator<Buffer> {
  let total = 0;
  for (const [index, entry] of entries.entries()) {
    const size = "bytes" in entry ? entry.bytes.byteLength : entry.expected.bytes;
    if (!Number.isSafeInteger(size) || size < 0 || size > bounds.maxEntryBytes) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_TOO_LARGE");
    total += size;
    if (total > bounds.maxTotalBytes) throw new ProjectArchiveError("PROJECT_ARCHIVE_TOO_LARGE");
    const split = ustarName(entry.path);
    if (split === undefined) {
      const record = paxRecord("path", entry.path);
      yield header({ name: `PaxHeaders/${index}`, prefix: "", size: record.length, type: "x" });
      yield record;
      yield padding(record.length);
      yield header({ name: `entry-${index}`, prefix: "", size, type: "0" });
    } else {
      yield header({ ...split, size, type: "0" });
    }
    if ("bytes" in entry) {
      yield Buffer.from(entry.bytes);
    } else {
      const hash = createHash("sha256");
      let written = 0;
      for await (const chunk of createReadStream(entry.file)) {
        const buffer = chunk as Buffer;
        written += buffer.length;
        if (written > size) throw new ProjectArchiveError("PROJECT_ARCHIVE_SOURCE_CHANGED");
        hash.update(buffer);
        yield buffer;
      }
      if (written !== size || hash.digest("hex") !== entry.expected.sha256) throw new ProjectArchiveError("PROJECT_ARCHIVE_SOURCE_CHANGED");
    }
    yield padding(size);
  }
  yield ZERO_BLOCK;
  yield ZERO_BLOCK;
}

/** Split a path into ustar name and prefix fields, or return undefined when it needs a pax header. */
function ustarName(path: string): { readonly name: string; readonly prefix: string } | undefined {
  if (!/^[\x20-\x7e]+$/u.test(path)) return undefined;
  if (path.length <= 100) return { name: path, prefix: "" };
  for (let cut = path.indexOf("/"); cut !== -1; cut = path.indexOf("/", cut + 1)) {
    const prefix = path.slice(0, cut);
    const name = path.slice(cut + 1);
    if (prefix.length <= 155 && name.length <= 100 && name.length > 0) return { name, prefix };
  }
  return undefined;
}

/** One pax record, "<length> <key>=<value>\n", whose length counts its own digits. */
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, "utf8");
  let length = bodyBytes + String(bodyBytes).length;
  if (String(length).length !== String(bodyBytes).length) length = bodyBytes + String(length).length;
  return Buffer.from(`${length}${body}`, "utf8");
}

/** A ustar header block with a fixed mode, owner and time, so archives reveal nothing about the machine. */
function header(input: { readonly name: string; readonly prefix: string; readonly size: number; readonly type: "0" | "x" }): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(input.name, 0, 100, "utf8");
  block.write("0000644\0", 100, 8, "ascii");
  block.write("0000000\0", 108, 8, "ascii");
  block.write("0000000\0", 116, 8, "ascii");
  block.write(`${input.size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  block.write("00000000000\0", 136, 12, "ascii");
  block.write("        ", 148, 8, "ascii");
  block.write(input.type, 156, 1, "ascii");
  block.write("ustar\0", 257, 6, "ascii");
  block.write("00", 263, 2, "ascii");
  block.write(input.prefix, 345, 155, "utf8");
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return block;
}

/** Zero bytes up to the next block boundary. */
function padding(size: number): Buffer {
  const remainder = size % BLOCK;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - remainder);
}

/**
 * Extract `source` into `destination`, which must be an empty folder. Every entry must be a regular
 * file (pax `path` headers allowed) under a safe, unique path; folders are created as needed.
 */
export async function readArchive(source: string, destination: string,
  bounds: ProjectArchiveBounds = PROJECT_ARCHIVE_BOUNDS): Promise<readonly ArchiveEntryDigest[]> {
  const info = await lstat(destination);
  if (!info.isDirectory() || info.isSymbolicLink() || (await readdir(destination)).length !== 0) {
    throw new ProjectArchiveError("PROJECT_ARCHIVE_QUARANTINE_INVALID");
  }
  const reader = new TarReader(destination, bounds);
  // The pipeline may report its own abort before the reader's refusal settles; keep the refusal.
  let refusal: unknown;
  try {
    await pipeline(createReadStream(source), createGunzip(), async (stream: AsyncIterable<Buffer>) => {
      for await (const chunk of stream) {
        try { await reader.push(chunk); } catch (error) { refusal = error; throw error; }
      }
    });
  } catch (error) {
    await reader.abort();
    const cause = refusal ?? error;
    if (cause instanceof ProjectArchiveError) throw cause;
    throw new ProjectArchiveError("PROJECT_ARCHIVE_UNREADABLE");
  }
  return reader.finish();
}

type ReaderState =
  | { readonly kind: "header" }
  | { readonly kind: "pax"; readonly remaining: number; readonly padding: number }
  | { readonly kind: "data"; readonly entry: ArchiveEntryDigest; remaining: number; readonly padding: number;
      readonly hash: ReturnType<typeof createHash>; readonly handle: FileHandle }
  | { readonly kind: "padding"; remaining: number }
  | { readonly kind: "end" };

/** A push parser over the decompressed tar stream that writes files as their bytes arrive. */
class TarReader {
  readonly #root: string;
  readonly #bounds: ProjectArchiveBounds;
  readonly #entries: ArchiveEntryDigest[] = [];
  readonly #seen = new Set<string>();
  #state: ReaderState = { kind: "header" };
  #buffer: Buffer = Buffer.alloc(0);
  #total = 0;
  #paxPath: string | undefined;
  #zeroBlocks = 0;
  #trailing = 0;

  constructor(root: string, bounds: ProjectArchiveBounds) {
    this.#root = root;
    this.#bounds = bounds;
  }

  /** Consume one decompressed chunk. */
  async push(chunk: Buffer): Promise<void> {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const state = this.#state;
      if (state.kind === "end") {
        // Tar tools pad to a record size with zeros; anything else, or zeros without end, is refused.
        this.#trailing += this.#buffer.length;
        if (this.#buffer.some((byte) => byte !== 0) || this.#trailing > MAX_TRAILING_BYTES) {
          throw new ProjectArchiveError("PROJECT_ARCHIVE_TRAILING_DATA");
        }
        this.#buffer = Buffer.alloc(0);
        return;
      }
      if (state.kind === "header") {
        if (this.#buffer.length < BLOCK) return;
        const block = this.#take(BLOCK);
        await this.#header(block);
        continue;
      }
      if (state.kind === "padding") {
        const count = Math.min(state.remaining, this.#buffer.length);
        if (count === 0 && state.remaining > 0) return;
        if (this.#take(count).some((byte) => byte !== 0)) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_INVALID");
        state.remaining -= count;
        if (state.remaining === 0) this.#state = { kind: "header" };
        continue;
      }
      if (state.kind === "pax") {
        if (this.#buffer.length < state.remaining + state.padding) return;
        const record = Buffer.from(this.#take(state.remaining));
        this.#take(state.padding);
        this.#paxPath = parsePax(record);
        this.#state = { kind: "header" };
        continue;
      }
      if (state.remaining === 0) {
        await state.handle.close();
        const sha256 = state.hash.digest("hex");
        this.#entries.push({ ...state.entry, sha256 });
        this.#state = { kind: "padding", remaining: state.padding };
        continue;
      }
      if (this.#buffer.length === 0) return;
      const data = this.#take(Math.min(state.remaining, this.#buffer.length));
      state.hash.update(data);
      await state.handle.write(data);
      state.remaining -= data.length;
    }
  }

  /** Require the end marker and return the extracted entries in archive order. */
  async finish(): Promise<readonly ArchiveEntryDigest[]> {
    if (this.#state.kind !== "end" || this.#buffer.some((byte) => byte !== 0)) {
      await this.abort();
      throw new ProjectArchiveError("PROJECT_ARCHIVE_TRUNCATED");
    }
    return this.#entries;
  }

  /** Close an open entry after a failure; the caller removes the quarantine folder. */
  async abort(): Promise<void> {
    if (this.#state.kind === "data") await this.#state.handle.close().catch(() => undefined);
    this.#state = { kind: "end" };
  }

  #take(count: number): Buffer {
    const taken = this.#buffer.subarray(0, count);
    this.#buffer = this.#buffer.subarray(count);
    return taken;
  }

  /** Interpret one header block: the end marker, a pax header or a regular file. */
  async #header(block: Buffer): Promise<void> {
    if (block.every((byte) => byte === 0)) {
      this.#zeroBlocks += 1;
      if (this.#paxPath !== undefined) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_INVALID");
      if (this.#zeroBlocks === 2) this.#state = { kind: "end" };
      return;
    }
    if (this.#zeroBlocks !== 0) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_INVALID");
    if (block.toString("ascii", 257, 263) !== "ustar\0" || block.toString("ascii", 263, 265) !== "00") {
      throw new ProjectArchiveError("PROJECT_ARCHIVE_FORMAT_UNSUPPORTED");
    }
    const stated = octal(block, 148, 8);
    const sum = block.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (stated !== sum) throw new ProjectArchiveError("PROJECT_ARCHIVE_HEADER_INVALID");
    const type = String.fromCharCode(block[156]!);
    const size = octal(block, 124, 12);
    if (type === "x") {
      if (this.#paxPath !== undefined || size < 1 || size > this.#bounds.maxPaxBytes) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_INVALID");
      this.#state = { kind: "pax", remaining: size, padding: paddingLength(size) };
      return;
    }
    if (type !== "0" && type !== "\0") throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_TYPE_UNSUPPORTED");
    const path = this.#paxPath ?? joinUstar(field(block, 345, 155), field(block, 0, 100));
    this.#paxPath = undefined;
    if (!archivePathValid(path, this.#bounds)) throw new ProjectArchiveError("PROJECT_ARCHIVE_PATH_INVALID");
    const key = foldedPath(path);
    if (this.#seen.has(key)) throw new ProjectArchiveError("PROJECT_ARCHIVE_PATH_DUPLICATE");
    this.#seen.add(key);
    if (this.#entries.length + 1 > this.#bounds.maxEntries) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_COUNT_INVALID");
    if (size > this.#bounds.maxEntryBytes) throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_TOO_LARGE");
    this.#total += size;
    if (this.#total > this.#bounds.maxTotalBytes) throw new ProjectArchiveError("PROJECT_ARCHIVE_TOO_LARGE");
    const file = join(this.#root, ...path.split("/"));
    await mkdir(dirname(file), { recursive: true });
    const handle = await open(file, "wx").catch((error: NodeJS.ErrnoException) => {
      throw new ProjectArchiveError(error.code === "EEXIST" ? "PROJECT_ARCHIVE_PATH_DUPLICATE" : "PROJECT_ARCHIVE_PATH_INVALID");
    });
    this.#state = { kind: "data", entry: { path, bytes: size, sha256: "" }, remaining: size,
      padding: paddingLength(size), hash: createHash("sha256"), handle };
  }
}

/** Read a NUL- or space-terminated octal field. */
function octal(block: Buffer, offset: number, length: number): number {
  const text = block.toString("ascii", offset, offset + length).replace(/[\0 ]+$/u, "").replace(/^ +/u, "");
  if (!/^[0-7]{1,12}$/u.test(text)) throw new ProjectArchiveError("PROJECT_ARCHIVE_HEADER_INVALID");
  return Number.parseInt(text, 8);
}

/** Read a NUL-terminated UTF-8 text field. */
function field(block: Buffer, offset: number, length: number): string {
  const bytes = block.subarray(offset, offset + length);
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? length : end).toString("utf8");
}

function joinUstar(prefix: string, name: string): string {
  return prefix === "" ? name : `${prefix}/${name}`;
}

function paddingLength(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/** Accept a pax header holding exactly one well-formed `path` record. */
function parsePax(data: Buffer): string {
  const text = data.toString("utf8");
  const match = /^(\d+) path=([^\n]*)\n$/u.exec(text);
  if (match === null || Number(match[1]) !== data.length || match[2]!.length === 0) {
    throw new ProjectArchiveError("PROJECT_ARCHIVE_ENTRY_INVALID");
  }
  return match[2]!;
}

/** Compare paths as a case-insensitive file system would. */
function foldedPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** Order names by code unit so every machine lists a folder the same way. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
