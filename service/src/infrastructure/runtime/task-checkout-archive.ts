/** Lossless private checkout custody. Task eligibility and physical leases belong to the caller. */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import type { Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, opendir, readdir, readlink, realpath, rename, rmdir, unlink, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

export type TaskCheckoutArchiveOptions = {
  readonly root: string;
  readonly now: () => string;
  readonly createId: () => string;
  readonly withMutation?: <T>(sourceRoot: string, action: () => Promise<T>) => Promise<T>;
  /** Translate only coordinates covered by the caller's already approved data-root relocation. */
  readonly resolveSourceRoot?: (historical: string) => string | Promise<string>;
  /** The isolated worker delegates destructive source effects to its parent custody owner. */
  readonly mutateSource?: (effect: TaskCheckoutSourceMutation) => Promise<void>;
  /** Parent-owned receipt publication fences late writes from a cancelled worker. */
  readonly publishCurrent?: (id: string, contents: string) => Promise<void>;
};
export type TaskCheckoutSourceMutation = { readonly operation: "rename"; readonly from: string; readonly to: string } |
  { readonly operation: "unlink" | "rmdir"; readonly from: string };
export type TaskCheckoutArchiveInput = { readonly id: string; readonly sourceRoot: string };
type Identity = { readonly dev: number; readonly ino: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number };
type Entry = { readonly path: string; readonly type: "file" | "directory"; readonly mode: number; readonly mtimeMs: number;
  readonly identity: Identity; readonly size?: number; readonly sha256?: string };
type Receipt = { readonly version: 1; readonly id: string; readonly sourceRoot: string; readonly generation: string;
  readonly createdAt: string; readonly manifestSha256: string; readonly entries: number; readonly files: number;
  readonly bytes: number; readonly root: Entry; readonly quarantine: string };
type Current = { readonly version: 1; readonly generation: string; readonly readySha256: string };
type ObjectIdentity = { readonly identity: Identity; readonly bytes: number };
type PartialStageFile = { readonly path: string; readonly identity: Identity };
const DIGEST = /^[a-f0-9]{64}$/u;
const TOKEN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_RECORD_BYTES = 1024 * 1024;

/** Codes carry no source paths or authored contents. */
export class TaskCheckoutArchiveError extends Error {
  constructor(readonly code: string) { super(code); this.name = "TaskCheckoutArchiveError"; }
}
function fail(suffix: string): never { throw new TaskCheckoutArchiveError(`TASK_CHECKOUT_ARCHIVE_${suffix}`); }
function aborted(signal?: AbortSignal): void { if (signal?.aborted) fail("ABORTED"); }
function code(error: unknown): string | undefined { return (error as NodeJS.ErrnoException | undefined)?.code; }
function identity(info: Stats): Identity {
  return { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
}
function sameIdentity(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
function samePath(left: string, right: string): boolean { return relative(left, right) === ""; }
function inside(root: string, child: string): boolean {
  const tail = relative(root, child);
  return tail !== "" && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if (code(error) === "ENOENT") return false; throw error; }
}
/** Canonical, non-link ancestors are checked even for paths that do not yet exist. */
async function safePath(path: string, missing = false): Promise<void> {
  const pending: string[] = [];
  let current = resolve(path);
  while (true) { pending.push(current); const parent = dirname(current); if (parent === current) break; current = parent; }
  for (const part of pending.reverse()) {
    let info: Stats;
    try { info = await lstat(part); } catch (error) { if (missing && code(error) === "ENOENT") continue; throw error; }
    if (info.isSymbolicLink() || !samePath(part, await realpath(part))) fail("UNSUPPORTED");
    if (part !== resolve(path) && !info.isDirectory()) fail("UNSUPPORTED");
  }
}
async function ensureDirectory(path: string): Promise<void> {
  await safePath(path, true);
  if (!await exists(path)) { await ensureDirectory(dirname(path)); await mkdir(path).catch(error => { if (code(error) !== "EEXIST") throw error; }); }
  await safePath(path);
  if (!(await lstat(path)).isDirectory()) fail("UNSUPPORTED");
}

/** Read directory/link metadata in the isolated worker; never read regular-file payloads or follow a saved link. */
export async function assertNoIncomingTaskCheckoutLinks(projectRoot: string, sourceRoot: string, signal: AbortSignal): Promise<void> {
  if (!isAbsolute(projectRoot) || !isAbsolute(sourceRoot) || !inside(projectRoot, sourceRoot)) fail("INVALID");
  await safePath(projectRoot);
  const candidate = toNamespacedPath(sourceRoot);
  const directories = [projectRoot];
  while (directories.length) {
    aborted(signal);
    const directory = directories.pop()!;
    if (samePath(directory, sourceRoot)) continue;
    // Recheck each directory at use rather than relying on an earlier Dirent.
    // Unsupported or concurrently replaced entries defer this one cleanup.
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(directory, await realpath(directory))) fail("UNSUPPORTED");
    const entries = await opendir(directory);
    try {
      for await (const entry of entries) {
        aborted(signal);
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          const target = toNamespacedPath(resolve(directory, await readlink(path)));
          if (samePath(candidate, target) || inside(candidate, target)) fail("REFERENCED");
        } else if (entry.isDirectory() && path !== join(projectRoot, ".git") &&
            path !== join(projectRoot, ".orchestra", "checkout-archives")) directories.push(path);
      }
    } finally { await entries.close().catch(error => { if (code(error) !== "ERR_DIR_CLOSED") throw error; }); }
  }
}
function parts(path: string): string[] {
  const result = path.split("/");
  if (!path || path.length > 32700 || result.some(value => !value || value === "." || value === ".." ||
      /[\u0000-\u001f\\:<>"|?*]/u.test(value) || /[. ]$/u.test(value) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(value))) fail("UNSUPPORTED");
  return result;
}
function pathOrder(left: string, right: string): number {
  const a = left.split("/"), b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return a.length - b.length;
}
function physicalEntry(path: string, info: Stats): Entry {
  if (info.isSymbolicLink() || !(info.isFile() || info.isDirectory()) || !Number.isSafeInteger(info.size) || info.size < 0) fail("UNSUPPORTED");
  return { path, type: info.isDirectory() ? "directory" : "file", mode: info.mode & 0o777, mtimeMs: info.mtimeMs,
    identity: identity(info), ...(info.isFile() ? { size: info.size } : {}) };
}
async function* walk(root: string, prefix = "", signal?: AbortSignal): AsyncGenerator<Entry> {
  aborted(signal);
  const directory = prefix ? join(root, ...parts(prefix)) : root;
  const names = (await readdir(directory)).sort();
  for (const name of names) {
    aborted(signal);
    const path = prefix ? `${prefix}/${name}` : name;
    parts(path);
    const absolute = join(root, ...parts(path));
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !samePath(absolute, await realpath(absolute))) fail("UNSUPPORTED");
    const entry = physicalEntry(path, info);
    yield entry;
    if (entry.type === "directory") yield* walk(root, path, signal);
  }
}
async function digestFile(path: string, signal?: AbortSignal): Promise<string> {
  aborted(signal);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path, { ...(signal ? { signal } : {}) })) { aborted(signal); digest.update(chunk); }
  return digest.digest("hex");
}
async function syncFile(path: string): Promise<void> { const file = await open(path, "r+"); try { await file.sync(); } finally { await file.close(); } }
async function syncDirectory(path: string): Promise<void> {
  try { const file = await open(path, "r"); try { await file.sync(); } finally { await file.close(); } }
  catch (error) { if (!["EISDIR", "EPERM", "EACCES", "ENOTSUP", "EINVAL"].includes(code(error) ?? "")) throw error; }
}
function parseEntry(value: unknown): Entry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail("CORRUPT");
  const row = value as Entry;
  if (typeof row.path !== "string") fail("CORRUPT");
  parts(row.path);
  if (!["file", "directory"].includes(row.type) || !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777 ||
      !Number.isFinite(row.mtimeMs) || !row.identity || [row.identity.dev, row.identity.ino, row.identity.size,
        row.identity.mtimeMs, row.identity.ctimeMs].some(number => !Number.isFinite(number)) ||
      row.type === "file" && (!Number.isSafeInteger(row.size) || row.size! < 0 || typeof row.sha256 !== "string" || !DIGEST.test(row.sha256))) fail("CORRUPT");
  return row;
}
/** Parse one bounded JSONL record at a time; corrupt gzip cannot allocate an unbounded line. */
async function* manifest(path: string, signal?: AbortSignal): AsyncGenerator<Entry> {
  const source = createReadStream(path), decoded = createGunzip();
  source.on("error", error => decoded.destroy(error));
  const stop = () => decoded.destroy(new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_ABORTED"));
  signal?.addEventListener("abort", stop, { once: true });
  source.pipe(decoded);
  let buffered = Buffer.alloc(0), previous: string | undefined;
  const parents: string[] = [];
  try {
    for await (const data of decoded) {
      aborted(signal);
      buffered = Buffer.concat([buffered, data as Buffer]);
      let newline: number;
      while ((newline = buffered.indexOf(10)) !== -1) {
        if (newline > MAX_RECORD_BYTES) fail("CORRUPT");
        const row = parseEntry(JSON.parse(buffered.subarray(0, newline).toString("utf8")));
        buffered = buffered.subarray(newline + 1);
        if (previous !== undefined && pathOrder(previous, row.path) >= 0) fail("CORRUPT");
        previous = row.path;
        const parent = row.path.includes("/") ? row.path.slice(0, row.path.lastIndexOf("/")) : "";
        while (parents.length && parents.at(-1) !== parent) parents.pop();
        if (parent && parents.at(-1) !== parent) fail("CORRUPT");
        if (row.type === "directory") parents.push(row.path);
        yield row;
      }
      if (buffered.length > MAX_RECORD_BYTES) fail("CORRUPT");
    }
    if (buffered.length) fail("CORRUPT");
  } catch (error) { if (signal?.aborted) fail("ABORTED"); if (error instanceof TaskCheckoutArchiveError) throw error; fail("CORRUPT"); }
  finally { signal?.removeEventListener("abort", stop); source.destroy(); decoded.destroy(); }
}

/** One service owns the private store; addressed operations serialize without choosing Task eligibility. */
export class TaskCheckoutArchive {
  readonly #pending = new Map<string, Promise<void>>();
  readonly #objects = new Map<string, Promise<void>>();
  constructor(private readonly options: TaskCheckoutArchiveOptions) {}

  /** Logical size from the same checked manifest receipt used for restoration. No object inflation. */
  async savedBytes(id: string): Promise<number | undefined> {
    this.#id(id);
    this.#rootName(); await safePath(this.options.root, true);
    if (!await exists(this.options.root)) return undefined;
    await this.#store(false);
    return (await this.#receipt(id))?.bytes;
  }

  async has(id: string): Promise<boolean> {
    return await this.savedBytes(id) !== undefined;
  }

  /** A private receipt/presence lookup, never a source-tree scan. */
  async needsCleanup(id: string): Promise<boolean> {
    this.#id(id);
    this.#rootName(); await safePath(this.options.root, true);
    if (!await exists(this.options.root)) return false;
    await this.#store(false);
    const receipt = await this.#receipt(id);
    if (receipt === undefined) return false;
    await safePath(dirname(receipt.quarantine), true);
    return exists(receipt.quarantine);
  }

  async archive(input: TaskCheckoutArchiveInput, validate: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    return this.#serialize(input.id, async () => {
      this.#scope(input);
      await this.#store(true);
      aborted(signal);
      await validate();
      aborted(signal);
      const old = await this.#receipt(input.id);
      if (old !== undefined && !samePath(old.sourceRoot, input.sourceRoot)) fail("CONFLICT");
      if (!await exists(input.sourceRoot)) {
        if (old === undefined || !samePath(old.sourceRoot, input.sourceRoot)) fail("CONFLICT");
        return this.#mutate(input.sourceRoot, async () => {
          await this.#verifyObjects(old, new Map(), signal);
          await validate(); aborted(signal);
          if (await exists(input.sourceRoot)) fail("CONFLICT");
          if (await exists(old.quarantine)) {
            await this.#compare(old.quarantine, old, true, false, true, signal);
            await validate(); aborted(signal);
            await this.#remove(old, signal, () => {});
          }
        });
      }
      await safePath(input.sourceRoot);
      const initial = physicalEntry("root", await lstat(input.sourceRoot));
      if (initial.type !== "directory") fail("UNSUPPORTED");
      const generation = this.#token();
      const directory = this.#generation(input.id, generation);
      await ensureDirectory(dirname(directory));
      await mkdir(directory);
      const manifestPath = join(directory, "manifest.jsonl.gz");
      let entries = 0, files = 0, bytes = 0;
      const verified = new Map<string, ObjectIdentity>();
      const rows = async function* (owner: TaskCheckoutArchive): AsyncGenerator<string> {
        for await (const row of walk(input.sourceRoot, "", signal)) {
          const captured = row.type === "file" ? { ...row, sha256: await owner.#capture(input.sourceRoot, row, verified, signal) } : row;
          entries++; if (row.type === "file") { files++; bytes += row.size!; }
          yield `${JSON.stringify(captured)}\n`;
        }
      };
      await pipeline(Readable.from(rows(this)), createGzip({ level: 1 }), createWriteStream(manifestPath, { flags: "wx", mode: 0o600 }), { ...(signal ? { signal } : {}) });
      await syncFile(manifestPath);
      const receipt: Receipt = { version: 1, ...input, generation, createdAt: this.options.now(), manifestSha256: await digestFile(manifestPath, signal),
        entries, files, bytes, root: initial, quarantine: join(dirname(input.sourceRoot), `.orchestra-checkout-archive-${input.id}-${generation}`) };
      await this.#compare(input.sourceRoot, receipt, false, true, false, signal);
      await this.#verifyObjects(receipt, verified, signal);
      await this.#writeImmutable(join(directory, "ready.json"), JSON.stringify(receipt));
      const current: Current = { version: 1, generation, readySha256: await digestFile(join(directory, "ready.json")) };
      if (this.options.publishCurrent !== undefined) await this.options.publishCurrent(input.id, JSON.stringify(current));
      else await this.#replace(join(dirname(dirname(directory)), "current.json"), JSON.stringify(current));
      return this.#mutate(input.sourceRoot, async () => {
        await validate(); aborted(signal);
        await this.#compare(input.sourceRoot, receipt, false, true, false, signal);
        if (await exists(receipt.quarantine)) fail("CONFLICT");
        await safePath(dirname(input.sourceRoot));
        await this.#sourceEffect({ operation: "rename", from: input.sourceRoot, to: receipt.quarantine });
        await syncDirectory(dirname(input.sourceRoot));
        let removed = false;
        try {
          await this.#compare(receipt.quarantine, receipt, false, true, false, signal);
          await validate(); aborted(signal);
          await this.#compare(receipt.quarantine, receipt, false, true, false, signal);
          await this.#verifyObjects(receipt, verified, signal);
          await this.#remove(receipt, signal, () => { removed = true; });
        } catch (error) {
          if (!removed && !await exists(input.sourceRoot) && await exists(receipt.quarantine)) {
            await safePath(receipt.quarantine);
            await this.#sourceEffect({ operation: "rename", from: receipt.quarantine, to: input.sourceRoot });
            await syncDirectory(dirname(input.sourceRoot));
          }
          throw error;
        }
      });
    }).catch(error => { if (signal?.aborted) fail("ABORTED"); throw error; });
  }

  async restore(input: TaskCheckoutArchiveInput, signal?: AbortSignal): Promise<boolean> {
    return this.#serialize(input.id, async () => {
      this.#scope(input);
      if (!await exists(this.options.root)) return false;
      await this.#store(false);
      const receipt = await this.#receipt(input.id);
      if (receipt === undefined) return false;
      if (!samePath(receipt.sourceRoot, input.sourceRoot)) fail("CONFLICT");
      aborted(signal);
      await safePath(input.sourceRoot, true);
      if (await exists(input.sourceRoot)) fail("CONFLICT");
      if (await exists(receipt.quarantine)) await this.#compare(receipt.quarantine, receipt, true, false, true, signal);
      await this.#verifyObjects(receipt, new Map(), signal);
      const stage = join(dirname(input.sourceRoot), `.orchestra-checkout-restore-${input.id}-${this.#token()}`);
      await safePath(dirname(stage));
      await mkdir(stage);
      const stageIdentity = identity(await lstat(stage)), createdDirectories = new Map<string, Identity>();
      const directories: Entry[] = [];
      let lastCreated: string | undefined, partial: PartialStageFile | undefined, published = false;
      try {
      for await (const row of this.#manifest(receipt, signal)) {
        aborted(signal);
        const path = join(stage, ...parts(row.path));
        if (row.type === "directory") {
          await mkdir(path); lastCreated = row.path;
          createdDirectories.set(row.path, identity(await lstat(path))); directories.push(row);
        }
        else {
          const file = await open(path, "wx", 0o600);
          lastCreated = row.path; partial = { path: row.path, identity: identity(await file.stat()) };
          const digest = createHash("sha256"); let size = 0;
          const check = new Transform({ transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length; digest.update(chunk); callback(size > row.size! ? new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_CORRUPT") : null, chunk);
          } });
          try { await pipeline(createReadStream(this.#object(row.sha256!)), createGunzip(), check,
            createWriteStream(path, { fd: file.fd, autoClose: false, emitClose: false }), { ...(signal ? { signal } : {}) }); }
          finally { await file.close(); }
          if (size !== row.size || digest.digest("hex") !== row.sha256) fail("CORRUPT");
          // The durable archive is retained. A failed staging copy can be
          // regenerated without thousands of synchronous per-file flushes.
          await this.#metadata(path, row);
          partial = undefined;
        }
      }
      for (const row of directories.reverse()) await this.#metadata(join(stage, ...parts(row.path)), row);
      await this.#metadata(stage, receipt.root);
      await this.#compare(stage, receipt, false, false, true, signal);
      return await this.#mutate(input.sourceRoot, async () => {
        aborted(signal);
        await safePath(input.sourceRoot, true);
        if (await exists(input.sourceRoot)) fail("CONFLICT");
        if (await exists(receipt.quarantine)) {
          await this.#compare(receipt.quarantine, receipt, true, false, true, signal);
          await this.#remove(receipt, signal, () => {});
        }
        aborted(signal);
        await this.#compare(stage, receipt, false, false, true, signal);
        if (await exists(input.sourceRoot)) fail("CONFLICT");
        await rename(stage, input.sourceRoot);
        published = true;
        await syncDirectory(dirname(input.sourceRoot));
        return true;
      });
      } finally {
        if (!published) await this.#discardStage(stage, receipt, stageIdentity, lastCreated, partial, createdDirectories).catch(() => {});
      }
    }).catch(error => { if (signal?.aborted) fail("ABORTED"); throw error; });
  }

  #id(id: string): void { if (!DIGEST.test(id)) fail("INVALID"); }
  #rootName(): void { if (!isAbsolute(this.options.root) || resolve(this.options.root) !== this.options.root) fail("INVALID"); }
  #scope(input: TaskCheckoutArchiveInput): void {
    this.#id(input.id);
    this.#rootName();
    if (!isAbsolute(input.sourceRoot) || resolve(input.sourceRoot) !== input.sourceRoot || !/^@[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(basename(input.sourceRoot)) ||
        samePath(this.options.root, input.sourceRoot) || inside(input.sourceRoot, this.options.root) || inside(this.options.root, input.sourceRoot)) fail("INVALID");
  }
  #token(): string { const token = this.options.createId(); if (!TOKEN.test(token)) fail("INVALID"); return token; }
  #generation(id: string, generation: string): string { return join(this.options.root, "archives", id, "generations", generation); }
  #object(digest: string): string { return join(this.options.root, "objects", digest.slice(0, 2), `${digest}.gz`); }
  async #store(create: boolean): Promise<void> {
    this.#rootName();
    if (create) await ensureDirectory(this.options.root); else await safePath(this.options.root);
    if (!(await lstat(this.options.root)).isDirectory()) fail("UNSUPPORTED");
    if (create) { await ensureDirectory(join(this.options.root, "archives")); await ensureDirectory(join(this.options.root, "objects")); }
  }
  async #mutate<T>(source: string, action: () => Promise<T>): Promise<T> { return this.options.withMutation ? this.options.withMutation(source, action) : action(); }
  async #sourceEffect(effect: TaskCheckoutSourceMutation): Promise<void> {
    if (this.options.mutateSource !== undefined) return this.options.mutateSource(effect);
    if (effect.operation === "rename") await rename(effect.from, effect.to);
    else if (effect.operation === "unlink") await unlink(effect.from);
    else await rmdir(effect.from);
  }
  async #serialize<T>(id: string, action: () => Promise<T>): Promise<T> {
    this.#id(id);
    const prior = this.#pending.get(id) ?? Promise.resolve();
    const operation = prior.catch(() => {}).then(action);
    const tail = operation.then(() => {}, () => {}); this.#pending.set(id, tail);
    try { return await operation; } finally { if (this.#pending.get(id) === tail) this.#pending.delete(id); }
  }
  async #writeImmutable(path: string, contents: string): Promise<void> {
    await safePath(dirname(path));
    const file = await open(path, "wx", 0o600); try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
    await syncDirectory(dirname(path));
  }
  async #replace(path: string, contents: string): Promise<void> {
    const temporary = `${path}.${this.#token()}.writing`;
    await this.#writeImmutable(temporary, contents); await rename(temporary, path); await syncDirectory(dirname(path));
  }
  async #json(path: string): Promise<unknown> {
    await safePath(path);
    const info = await lstat(path); if (!info.isFile() || info.size > MAX_RECORD_BYTES) fail("CORRUPT");
    const file = await open(path, "r"); try { return JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
  }
  async #receipt(id: string): Promise<Receipt | undefined> {
    const path = join(this.options.root, "archives", id, "current.json");
    if (!await exists(path)) return undefined;
    const current = await this.#json(path) as Current;
    if (current?.version !== 1 || !TOKEN.test(current.generation) || !DIGEST.test(current.readySha256)) fail("CORRUPT");
    const readyPath = join(this.#generation(id, current.generation), "ready.json");
    await safePath(readyPath);
    if (await digestFile(readyPath) !== current.readySha256) fail("CORRUPT");
    const ready = await this.#json(readyPath) as Receipt;
    if (ready?.version !== 1 || ready.id !== id || ready.generation !== current.generation || typeof ready.sourceRoot !== "string" ||
        !DIGEST.test(ready.manifestSha256) || typeof ready.createdAt !== "string" || [ready.entries, ready.files, ready.bytes].some(value => !Number.isSafeInteger(value) || value < 0)) fail("CORRUPT");
    this.#scope({ id, sourceRoot: ready.sourceRoot });
    if (ready.quarantine !== join(dirname(ready.sourceRoot), `.orchestra-checkout-archive-${id}-${ready.generation}`)) fail("CORRUPT");
    parseEntry(ready.root);
    // Authenticate the historical bytes and namespace before translating either
    // coordinate. Never rewrite old receipts, manifest headers or identities.
    if (this.options.resolveSourceRoot === undefined) return ready;
    const sourceRoot = await this.options.resolveSourceRoot(ready.sourceRoot);
    const quarantine = await this.options.resolveSourceRoot(ready.quarantine);
    this.#scope({ id, sourceRoot });
    if (quarantine !== join(dirname(sourceRoot), `.orchestra-checkout-archive-${id}-${ready.generation}`)) fail("CONFLICT");
    return { ...ready, sourceRoot, quarantine };
  }
  async *#manifest(receipt: Receipt, signal?: AbortSignal): AsyncGenerator<Entry> {
    const path = join(this.#generation(receipt.id, receipt.generation), "manifest.jsonl.gz");
    await safePath(path);
    if (!(await lstat(path)).isFile() || await digestFile(path, signal) !== receipt.manifestSha256) fail("CORRUPT");
    let entries = 0, files = 0, bytes = 0;
    for await (const row of manifest(path, signal)) { entries++; if (row.type === "file") { files++; bytes += row.size!; } yield row; }
    if (entries !== receipt.entries || files !== receipt.files || bytes !== receipt.bytes) fail("CORRUPT");
  }
  async #verifyObject(digest: string, size: number, verified: Map<string, ObjectIdentity>, signal?: AbortSignal): Promise<void> {
    aborted(signal);
    const path = this.#object(digest);
    await safePath(path);
    const info = await lstat(path); if (!info.isFile()) fail("CORRUPT");
    const cached = verified.get(digest);
    if (cached && cached.bytes === size && sameIdentity(cached.identity, identity(info))) return;
    let bytes = 0; const hash = createHash("sha256");
    const sink = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length; hash.update(chunk); callback(bytes > size ? new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_CORRUPT") : null);
    } });
    try { await pipeline(createReadStream(path), createGunzip(), sink, { ...(signal ? { signal } : {}) }); }
    catch (error) { if (signal?.aborted) fail("ABORTED"); if (error instanceof TaskCheckoutArchiveError) throw error; fail("CORRUPT"); }
    const after = await lstat(path);
    if (bytes !== size || hash.digest("hex") !== digest || !sameIdentity(identity(info), identity(after))) fail("CORRUPT");
    verified.set(digest, { identity: identity(after), bytes });
  }
  async #verifyObjects(receipt: Receipt, verified: Map<string, ObjectIdentity>, signal?: AbortSignal): Promise<void> {
    const seen = new Map<string, number>();
    for await (const row of this.#manifest(receipt, signal)) if (row.type === "file") {
      const size = seen.get(row.sha256!); if (size !== undefined && size !== row.size) fail("CORRUPT");
      if (size === undefined) { await this.#verifyObject(row.sha256!, row.size!, verified, signal); seen.set(row.sha256!, row.size!); }
    }
  }
  async #capture(root: string, row: Entry, verified: Map<string, ObjectIdentity>, signal?: AbortSignal): Promise<string> {
    const source = join(root, ...parts(row.path));
    const digest = await digestFile(source, signal);
    if (!sameIdentity(row.identity, identity(await lstat(source)))) fail("CHANGED");
    const prior = this.#objects.get(digest) ?? Promise.resolve();
    const installing = prior.catch(() => {}).then(async () => {
      const target = this.#object(digest);
      if (await exists(target)) { await this.#verifyObject(digest, row.size!, verified, signal); return; }
      await ensureDirectory(dirname(target));
      const temporary = `${target}.${this.#token()}.writing`;
      const file = await open(temporary, "wx", 0o600), owned = identity(await file.stat());
      try {
      const hash = createHash("sha256"); let size = 0;
      const check = new Transform({ transform(chunk: Buffer, _encoding, callback) { size += chunk.length; hash.update(chunk); callback(null, chunk); } });
      try { await pipeline(createReadStream(source), check, createGzip({ level: 1 }), createWriteStream(temporary, { fd: file.fd, autoClose: false, emitClose: false }), { ...(signal ? { signal } : {}) }); }
      finally { await file.close(); }
      await syncFile(temporary);
      if (size !== row.size || hash.digest("hex") !== digest || !sameIdentity(row.identity, identity(await lstat(source)))) fail("CHANGED");
      // Publish the complete synced inode atomically; another capture never
      // observes a partial copy or races the temporary inode's final unlink.
      try { await link(temporary, target); }
      catch (error) { if (code(error) !== "EEXIST") throw error; }
      await this.#discardTemporary(temporary, digest, owned);
      await this.#verifyObject(digest, row.size!, verified, signal);
      await syncDirectory(dirname(target));
      } finally {
        await file.close().catch(() => {});
        await this.#discardTemporary(temporary, digest, owned).catch(() => {});
      }
    });
    const tail = installing.then(() => {}, () => {}); this.#objects.set(digest, tail);
    try { await installing; } finally { if (this.#objects.get(digest) === tail) this.#objects.delete(digest); }
    return digest;
  }
  /** Remove only the exclusive temporary inode this capture created, never a CAS object or replacement. */
  async #discardTemporary(path: string, digest: string, owned: Identity): Promise<void> {
    const target = this.#object(digest), prefix = `${basename(target)}.`;
    if (dirname(path) !== dirname(target) || !basename(path).startsWith(prefix) || !basename(path).endsWith(".writing") ||
        !TOKEN.test(basename(path).slice(prefix.length, -".writing".length))) fail("INVALID");
    if (!await exists(path)) return;
    await safePath(path); const current = await lstat(path);
    if (!current.isFile() || current.dev !== owned.dev || current.ino !== owned.ino) fail("CHANGED");
    await unlink(path);
  }
  /** Verify a partial staging file against the exact prefix of its retained complete CAS object. */
  async #stageFile(path: string, row: Entry, partial: PartialStageFile | undefined): Promise<void> {
    await safePath(path); const before = await lstat(path);
    if (!before.isFile()) fail("CHANGED");
    let expected = row.sha256!;
    if (partial?.path === row.path) {
      if (before.dev !== partial.identity.dev || before.ino !== partial.identity.ino || before.size > row.size!) fail("CHANGED");
      const all = createHash("sha256"), prefix = createHash("sha256"); let total = 0;
      const sink = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        if (total < before.size) prefix.update(chunk.subarray(0, before.size - total));
        total += chunk.length; all.update(chunk);
        callback(total > row.size! ? new TaskCheckoutArchiveError("TASK_CHECKOUT_ARCHIVE_CORRUPT") : null);
      } });
      await pipeline(createReadStream(this.#object(row.sha256!)), createGunzip(), sink);
      if (total !== row.size || all.digest("hex") !== row.sha256) fail("CORRUPT");
      expected = prefix.digest("hex");
    } else if (before.size !== row.size || (before.mode & 0o666) !== (row.mode & 0o666) || Math.abs(before.mtimeMs - row.mtimeMs) >= 1) fail("CHANGED");
    if (await digestFile(path) !== expected || !sameIdentity(identity(before), identity(await lstat(path)))) fail("CHANGED");
  }
  /** A failed unpublished stage is removed only after its entire remaining set is proven operation-owned. */
  async #discardStage(stage: string, receipt: Receipt, owned: Identity, lastCreated: string | undefined,
    partial: PartialStageFile | undefined, directories: ReadonlyMap<string, Identity>): Promise<void> {
    const prefix = `.orchestra-checkout-restore-${receipt.id}-`;
    if (dirname(stage) !== dirname(receipt.sourceRoot) || !basename(stage).startsWith(prefix) || !TOKEN.test(basename(stage).slice(prefix.length))) fail("INVALID");
    if (!await exists(stage)) return;
    await safePath(stage); const root = await lstat(stage);
    if (!root.isDirectory() || root.dev !== owned.dev || root.ino !== owned.ino) fail("CHANGED");
    const actual = walk(stage)[Symbol.asyncIterator](); let next = await actual.next();
    try {
      for await (const row of this.#manifest(receipt)) {
        if (lastCreated === undefined || pathOrder(row.path, lastCreated) > 0) break;
        if (next.done || pathOrder(next.value.path, row.path) > 0) continue;
        if (next.value.path !== row.path || next.value.type !== row.type) fail("CHANGED");
        if (row.type === "file") await this.#stageFile(join(stage, ...parts(row.path)), row, partial);
        else {
          const prior = directories.get(row.path);
          if (prior === undefined || next.value.identity.dev !== prior.dev || next.value.identity.ino !== prior.ino) fail("CHANGED");
        }
        next = await actual.next();
      }
      if (!next.done) fail("CHANGED");
    } finally { await actual.return?.(undefined); }
    const removeDirectories: string[] = [];
    for await (const row of this.#manifest(receipt)) {
      if (lastCreated === undefined || pathOrder(row.path, lastCreated) > 0) break;
      const path = join(stage, ...parts(row.path)); if (!await exists(path)) continue;
      if (row.type === "directory") { removeDirectories.push(path); continue; }
      await this.#stageFile(path, row, partial); await unlink(path);
    }
    for (const path of removeDirectories.reverse()) {
      await safePath(path); const current = await lstat(path), prior = directories.get(relative(stage, path).split(sep).join("/"));
      if (!current.isDirectory() || prior === undefined || current.dev !== prior.dev || current.ino !== prior.ino) fail("CHANGED");
      await rmdir(path);
    }
    await safePath(stage); const after = await lstat(stage);
    if (after.dev !== owned.dev || after.ino !== owned.ino) fail("CHANGED");
    await rmdir(stage);
  }
  async #metadata(path: string, row: Entry): Promise<void> {
    await safePath(path);
    await chmod(path, row.mode); await utimes(path, row.mtimeMs / 1000, row.mtimeMs / 1000);
  }
  async #compare(root: string, receipt: Receipt, allowMissing: boolean, physical: boolean, hashes: boolean, signal?: AbortSignal): Promise<void> {
    await safePath(root);
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o666) !== (receipt.root.mode & 0o666) ||
        !allowMissing && Math.abs(info.mtimeMs - receipt.root.mtimeMs) >= 1 ||
        physical && (info.dev !== receipt.root.identity.dev || info.ino !== receipt.root.identity.ino)) fail("CHANGED");
    const actual = walk(root, "", signal)[Symbol.asyncIterator]();
    let next = await actual.next();
    try {
      for await (const row of this.#manifest(receipt, signal)) {
        if (next.done || pathOrder(next.value.path, row.path) > 0) { if (allowMissing) continue; fail("CHANGED"); }
        if (next.value.path !== row.path) fail("CHANGED");
        const found = next.value;
        if (found.type !== row.type || (found.mode & 0o666) !== (row.mode & 0o666) || row.type === "file" && found.size !== row.size ||
            !(allowMissing && row.type === "directory") && Math.abs(found.mtimeMs - row.mtimeMs) >= 1 ||
            physical && !sameIdentity(found.identity, row.identity)) fail("CHANGED");
        if (hashes && row.type === "file") {
          if (await digestFile(join(root, ...parts(row.path)), signal) !== row.sha256 ||
              !sameIdentity(found.identity, identity(await lstat(join(root, ...parts(row.path)))))) fail("CHANGED");
        }
        next = await actual.next();
      }
      if (!next.done) fail("CHANGED");
    } finally { await actual.return?.(undefined); }
  }
  async #remove(receipt: Receipt, signal: AbortSignal | undefined, removed: () => void): Promise<void> {
    const root = receipt.quarantine;
    if (!samePath(dirname(root), dirname(receipt.sourceRoot)) || basename(root) !== `.orchestra-checkout-archive-${receipt.id}-${receipt.generation}`) fail("INVALID");
    await safePath(root);
    const directories: string[] = [];
    for await (const row of this.#manifest(receipt, signal)) {
      aborted(signal);
      const path = join(root, ...parts(row.path));
      if (!await exists(path)) continue;
      await safePath(path);
      const info = await lstat(path);
      if (row.type === "directory") { if (!info.isDirectory()) fail("CHANGED"); directories.push(path); continue; }
      if (!info.isFile() || info.size !== row.size || (info.mode & 0o666) !== (row.mode & 0o666) ||
          Math.abs(info.mtimeMs - row.mtimeMs) >= 1 || await digestFile(path, signal) !== row.sha256 ||
          !sameIdentity(identity(info), identity(await lstat(path)))) fail("CHANGED");
      aborted(signal); await this.#sourceEffect({ operation: "unlink", from: path }); removed();
    }
    for (const path of directories.reverse()) { aborted(signal); await safePath(path); await this.#sourceEffect({ operation: "rmdir", from: path }); removed(); }
    aborted(signal); await safePath(root); await this.#sourceEffect({ operation: "rmdir", from: root }); await syncDirectory(dirname(root));
  }
}
