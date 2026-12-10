/** ADR-351: immutable generated-image bytes and committed custody metadata; gallery reads never inspect project source or Task workspaces. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { parseChatImageChunk, parseChatImageGallery, type ChatImageGalleryEntry } from "@orchestra/schemas/wire/chat-images";
import { CHAT_IMAGE_CHUNK_BYTES, MAX_CHAT_IMAGE_BYTES, MAX_CHAT_IMAGE_GALLERY_ENTRIES,
  type GeneratedChatImagePublication, type GeneratedChatImageStorePort } from "../../ports/index.js";

type Metadata = Omit<GeneratedChatImagePublication, "bytes" | "assertCurrent"> & { readonly version: 1; readonly imageId: string; readonly byteLength: number; readonly sequence: number };
type FileIdentity = { readonly ino: number; readonly dev: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number };
const IMAGE_ID = /^image:[a-f0-9]{64}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const COORDINATE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,511}$/u;

/** Private stable refusals contain no path, authored text or byte content. */
function refused(code = "CHAT_IMAGE_NOT_FOUND"): Error { return Object.assign(new Error(code), { code }); }
/** Custody is a deterministic coordinate, never a caller-provided filesystem path. */
function hash(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
/** Compare all observed file identity/change coordinates before reusing verified immutable bytes. */
function sameFile(left: FileIdentity, right: FileIdentity): boolean {
  return left.ino === right.ino && left.dev === right.dev && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
/** Require a strict descendant, rejecting sibling/prefix tricks and directory aliases. */
function contained(root: string, path: string): boolean {
  const tail = relative(root, path);
  return tail.length > 0 && tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail);
}
/** Admit the same bounded raster families as generated output, without claiming a full browser decode or artifact scan. */
function rasterType(bytes: Uint8Array): ChatImageGalleryEntry["mediaType"] | undefined {
  const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (body.length >= 4 && body[0] === 255 && body[1] === 216 && body.at(-2) === 255 && body.at(-1) === 217) return "image/jpeg";
  if (body.length >= 12 && body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (body.length >= 10 && /^GIF8[79]a$/u.test(body.toString("ascii", 0, 6))) return "image/gif";
  return undefined;
}
/** Validate private metadata before treating it as a custody grant. */
function metadata(value: unknown): Metadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refused();
  const record = value as Record<string, unknown>;
  const fields = ["version", "imageId", "projectId", "attemptId", "requestKey", "agentId", "workItemId", "createdAt", "safeName", "mediaType", "contentDigest", "byteLength", "sequence"];
  if (Object.keys(record).length !== fields.length || fields.some(key => !Object.hasOwn(record, key)) || record["version"] !== 1 ||
      typeof record["imageId"] !== "string" || !IMAGE_ID.test(record["imageId"]) ||
      ["projectId", "attemptId", "requestKey", "agentId", "workItemId"].some(key => typeof record[key] !== "string" || !COORDINATE.test(record[key] as string)) ||
      typeof record["createdAt"] !== "string" || !Number.isFinite(Date.parse(record["createdAt"])) ||
      typeof record["safeName"] !== "string" || !/^image-[0-9a-f-]{36}\.(?:png|jpg|webp|gif)$/u.test(record["safeName"]) ||
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(String(record["mediaType"])) ||
      typeof record["contentDigest"] !== "string" || !DIGEST.test(record["contentDigest"]) ||
      !Number.isSafeInteger(record["sequence"]) || Number(record["sequence"]) < 1 || Number(record["sequence"]) > MAX_CHAT_IMAGE_GALLERY_ENTRIES ||
      !Number.isSafeInteger(record["byteLength"]) || Number(record["byteLength"]) < 1 || Number(record["byteLength"]) > MAX_CHAT_IMAGE_BYTES) throw refused();
  if (record["imageId"] !== `image:${hash([record["projectId"], record["attemptId"], record["requestKey"]].join("\0"))}`) throw refused();
  return record as unknown as Metadata;
}

/** One sidecar owns this store. Writes/deletion serialize by project; one verified body is cached to avoid rereading it for every bounded chunk. */
export class FileGeneratedChatImageStore implements GeneratedChatImageStorePort {
  readonly #pending = new Map<string, Promise<void>>();
  readonly #deleted = new Set<string>();
  #cached: { readonly projectId: string; readonly imageId: string; readonly digest: string; readonly identity: FileIdentity; readonly bytes: Buffer } | undefined;

  constructor(private readonly root: string, private readonly maxBytes: () => number = () => MAX_CHAT_IMAGE_BYTES,
    private readonly temporaryId: () => string = randomUUID) {}

  /** Store content before publishing its metadata; a complete provider receipt may recover this exact publication without another provider call. */
  async publish(input: GeneratedChatImagePublication) {
    if (input.bytes.length > Math.min(MAX_CHAT_IMAGE_BYTES, this.maxBytes())) throw refused("CHAT_IMAGE_CONTENT_INVALID");
    const bytes = Buffer.from(input.bytes);
    const imageId = `image:${hash([input.projectId, input.attemptId, input.requestKey].join("\0"))}`;
    const { bytes: _body, assertCurrent, ...custody } = input;
    const candidate = metadata({ ...custody, version: 1, imageId, byteLength: bytes.length, sequence: 1 });
    if (bytes.length > Math.min(MAX_CHAT_IMAGE_BYTES, this.maxBytes()) || rasterType(bytes) !== input.mediaType || hash(bytes) !== input.contentDigest) {
      throw refused("CHAT_IMAGE_CONTENT_INVALID");
    }
    return this.#serialize(input.projectId, async () => {
      if (this.#deleted.has(input.projectId)) throw refused();
      const directory = await this.#projectDirectory(input.projectId, true);
      if (directory === undefined) throw refused();
      const slot = await this.#slot(directory, imageId, true);
      const existing = await this.#metadata(slot);
      if (existing !== undefined) {
        if (["projectId", "attemptId", "requestKey", "agentId", "workItemId", "safeName", "mediaType", "contentDigest", "byteLength"]
          .some(key => existing[key as keyof Metadata] !== candidate[key as keyof Metadata])) throw refused("CHAT_IMAGE_IDEMPOTENCY_CONFLICT");
        await this.#bytes(slot, existing);
        return { imageId, published: false };
      }
      const records = await this.#records(input.projectId);
      if (records.length >= MAX_CHAT_IMAGE_GALLERY_ENTRIES) throw refused("CHAT_IMAGE_GALLERY_TOO_LARGE");
      const sequence = records.reduce((latest, record) => Math.max(latest, record.sequence), 0) + 1;
      const record = metadata({ ...custody, version: 1, imageId, byteLength: bytes.length, sequence });
      const bodyPath = join(slot, `${input.contentDigest}.bin`);
      const retained = await lstat(bodyPath).then(() => true, error => { if (error.code === "ENOENT") return false; throw error; });
      // A precommit interruption may leave readonly bytes. Reuse their verified identity instead of replacing them on Windows.
      if (retained) await this.#bytes(slot, record);
      else await this.#install(bodyPath, bytes);
      if (this.#deleted.has(input.projectId)) throw refused();
      await this.#install(join(slot, "metadata.json"), Buffer.from(JSON.stringify(record)), async () => {
        await assertCurrent?.();
        if (this.#deleted.has(input.projectId)) throw refused();
      });
      return { imageId, published: true };
    });
  }

  /** Return exact count, order and positions from committed custody records; never cap or reorder in the renderer. */
  async gallery(projectId: string) {
    const records = await this.#records(projectId);
    if (records.length === 0) return undefined;
    records.sort((left, right) => left.sequence - right.sequence);
    return parseChatImageGallery({ galleryId: `gallery:${hash(projectId)}`, totalCount: records.length,
      images: records.map((record, index) => ({ imageId: record.imageId, position: index + 1,
        safeName: record.safeName, mediaType: record.mediaType, byteLength: record.byteLength, contentDigest: record.contentDigest })) });
  }

  /** Read one exact image under its project; offset selects only a bounded slice of verified immutable bytes. */
  async chunk(projectId: string, imageId: string, offset: number) {
    if (!IMAGE_ID.test(imageId) || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_CHAT_IMAGE_BYTES) throw refused("CHAT_IMAGE_REQUEST_INVALID");
    if (this.#deleted.has(projectId)) return undefined;
    const directory = await this.#projectDirectory(projectId, false);
    if (directory === undefined) return undefined;
    const slot = await this.#slot(directory, imageId, false);
    if (slot === undefined) return undefined;
    const record = await this.#metadata(slot);
    if (record === undefined || record.projectId !== projectId || record.imageId !== imageId) return undefined;
    if (offset >= record.byteLength) throw refused("CHAT_IMAGE_REQUEST_INVALID");
    const bytes = await this.#bytes(slot, record);
    if (this.#deleted.has(projectId)) return undefined;
    const nextOffset = Math.min(bytes.length, offset + CHAT_IMAGE_CHUNK_BYTES);
    return parseChatImageChunk({ imageId, mediaType: record.mediaType, byteLength: record.byteLength,
      contentDigest: record.contentDigest, offset, nextOffset, complete: nextOffset === bytes.length,
      base64: bytes.subarray(offset, nextOffset).toString("base64") });
  }

  /** Fence pending publication immediately, then remove only this exact project custody directory. */
  async deleteProject(projectId: string): Promise<void> {
    this.#deleted.add(projectId);
    if (this.#cached?.projectId === projectId) this.#cached = undefined;
    await this.#serialize(projectId, async () => {
      const directory = await this.#projectDirectory(projectId, false);
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    });
  }

  async #serialize<T>(projectId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#pending.get(projectId) ?? Promise.resolve();
    const result = previous.then(action);
    const pending = result.then(() => undefined, () => undefined);
    this.#pending.set(projectId, pending);
    try { return await result; }
    finally { if (this.#pending.get(projectId) === pending) this.#pending.delete(projectId); }
  }

  async #projectDirectory(projectId: string, create: boolean): Promise<string | undefined> {
    if (!COORDINATE.test(projectId)) throw refused("CHAT_IMAGE_REQUEST_INVALID");
    if (create) await mkdir(this.root, { recursive: true });
    const stat = await lstat(this.root).catch(error => { if (error.code === "ENOENT" && !create) return undefined; throw error; });
    if (stat === undefined) return undefined;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw refused();
    const root = await realpath(this.root);
    return this.#directory(root, join(root, hash(projectId)), create);
  }

  async #directory(root: string, path: string, create: boolean): Promise<string | undefined> {
    if (create) await mkdir(path, { recursive: true });
    const stat = await lstat(path).catch(error => { if (error.code === "ENOENT" && !create) return undefined; throw error; });
    if (stat === undefined) return undefined;
    const actual = await realpath(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !contained(root, actual)) throw refused();
    return actual;
  }

  async #slot(directory: string, imageId: string, create: true): Promise<string>;
  async #slot(directory: string, imageId: string, create: false): Promise<string | undefined>;
  async #slot(directory: string, imageId: string, create: boolean): Promise<string | undefined> {
    return this.#directory(directory, join(directory, imageId.replace(":", "_")), create);
  }

  async #records(projectId: string): Promise<Metadata[]> {
    if (this.#deleted.has(projectId)) return [];
    const directory = await this.#projectDirectory(projectId, false);
    if (directory === undefined) return [];
    const records: Metadata[] = [];
    for await (const entry of await opendir(directory)) {
      if (!/^image_[a-f0-9]{64}$/u.test(entry.name)) continue;
      const slot = await this.#slot(directory, entry.name.replace("_", ":"), false);
      if (slot === undefined) continue;
      const record = await this.#metadata(slot);
      if (record !== undefined) {
        if (record.projectId !== projectId || record.imageId !== entry.name.replace("_", ":")) throw refused();
        records.push(record);
        if (records.length > MAX_CHAT_IMAGE_GALLERY_ENTRIES) throw refused("CHAT_IMAGE_GALLERY_TOO_LARGE");
      }
    }
    if (new Set(records.map(record => record.sequence)).size !== records.length) throw refused();
    return records;
  }

  async #metadata(slot: string): Promise<Metadata | undefined> {
    const path = join(slot, "metadata.json");
    const stat = await lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
    if (stat === undefined) return undefined;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw refused();
    const handle = await open(path, "r");
    try {
      const before = await handle.stat();
      if (!sameFile(stat, before)) throw refused();
      const bytes = Buffer.alloc(before.size + 1);
      const read = await handle.read(bytes, 0, bytes.length, 0);
      if (read.bytesRead !== before.size || !sameFile(before, await handle.stat())) throw refused();
      try { return metadata(JSON.parse(bytes.subarray(0, read.bytesRead).toString("utf8"))); }
      catch { throw refused(); }
    } finally { await handle.close(); }
  }

  async #bytes(slot: string, record: Metadata): Promise<Buffer> {
    const path = join(slot, `${record.contentDigest}.bin`);
    const admitted = await lstat(path).catch(() => { throw refused(); });
    if (!admitted.isFile() || admitted.isSymbolicLink() || admitted.size !== record.byteLength) throw refused();
    const actual = await realpath(path);
    if (!contained(slot, actual)) throw refused();
    const cached = this.#cached;
    if (cached?.projectId === record.projectId && cached.imageId === record.imageId && cached.digest === record.contentDigest && sameFile(cached.identity, admitted)) return cached.bytes;
    const handle = await open(actual, "r");
    try {
      const before = await handle.stat();
      if (!sameFile(admitted, before)) throw refused();
      const body = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < body.length) {
        const read = await handle.read(body, offset, body.length - offset, offset);
        if (read.bytesRead === 0) break;
        offset += read.bytesRead;
      }
      const bytes = body.subarray(0, offset);
      if (offset !== record.byteLength || !sameFile(before, await handle.stat()) || hash(bytes) !== record.contentDigest || rasterType(bytes) !== record.mediaType) throw refused();
      if (!this.#deleted.has(record.projectId)) this.#cached = { projectId: record.projectId, imageId: record.imageId, digest: record.contentDigest, identity: before, bytes };
      return bytes;
    } finally { await handle.close(); }
  }

  async #install(path: string, bytes: Buffer, beforeCommit?: () => Promise<void>): Promise<void> {
    const id = this.temporaryId();
    if (!/^[A-Za-z0-9-]{1,128}$/u.test(id)) throw refused("CHAT_IMAGE_STORAGE_INVALID");
    const temporary = `${path}.${id}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      try { await handle.writeFile(bytes); await handle.sync(); await handle.chmod(0o444); }
      finally { await handle.close(); }
      await beforeCommit?.();
      await rename(temporary, path);
    }
    catch (error) { await rm(temporary, { force: true }); throw error; }
  }
}
