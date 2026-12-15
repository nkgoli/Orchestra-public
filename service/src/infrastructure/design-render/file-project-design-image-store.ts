/**
 * ADR-366: rendered design screens on disk, per project, under keys the service builds from the
 * design, revision, screen and renderer version. A revision never changes, so an image is written
 * once. The images are a cache: a missing one is drawn again, and they go with the project.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isPngImage, type ProjectDesignImageStorePort } from "../../ports/index.js";

/** The largest image the store reads back. */
const MAX_READ_BYTES = 128 * 1024 * 1024;

export class FileProjectDesignImageStore implements ProjectDesignImageStorePort {
  /** Keep the store's root; nothing is created until an image is kept. */
  constructor(readonly root: string) {}

  /** A fixed hexadecimal folder per project rather than a caller-supplied path. */
  #directory(projectId: string): string {
    return join(this.root, createHash("sha256").update(projectId).digest("hex"));
  }

  /** A fixed file name per key. */
  #file(projectId: string, key: string): string {
    return join(this.#directory(projectId), `${createHash("sha256").update(key).digest("hex")}.png`);
  }

  /** The PNG kept under this key, or undefined when there is none. */
  async read(projectId: string, key: string): Promise<Uint8Array | undefined> {
    try {
      const bytes = new Uint8Array(await readFile(this.#file(projectId, key)));
      return bytes.byteLength <= MAX_READ_BYTES && isPngImage(bytes) ? bytes : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Writes the PNG whole, under a temporary name first; an image already kept under the key stays. */
  async keep(projectId: string, key: string, bytes: Uint8Array): Promise<void> {
    if (!isPngImage(bytes) || bytes.byteLength > MAX_READ_BYTES) throw new Error("DESIGN_IMAGE_INVALID");
    const directory = this.#directory(projectId);
    await mkdir(directory, { recursive: true });
    if ((await lstat(directory)).isSymbolicLink()) throw new Error("DESIGN_IMAGE_PATH_REFUSED");
    const target = this.#file(projectId, key);
    if (await this.read(projectId, key) !== undefined) return;
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Look up a versioned model inventory only after its sealed game has been authorized.
   * A partial, corrupt or obsolete cache is a miss. It cannot switch the requested build. */
  async gameModels(projectId: string, revision: string, maxBytes: number) {
    const index = this.#file(projectId, "game-models-v1:" + revision) + ".json";
    try {
      const info = await lstat(index);
      if (!info.isFile() || info.size > 8192) return;
      const entries = JSON.parse(await readFile(index, "utf8")) as { name: string; count: number; hash: string }[];
      if (!Array.isArray(entries) || !entries.length || entries.length > 12) return;
      const result = [];
      let total = 0;
      for (const item of entries) {
        if (!item || typeof item.name !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(item.name) ||
            !Number.isSafeInteger(item.count) || item.count < 1 || item.count > 100000 ||
            typeof item.hash !== "string" || !/^[a-f0-9]{64}$/u.test(item.hash)) return;
        const key = "model-sheet:" + item.hash;
        const stat = await lstat(this.#file(projectId, key));
        if (!stat.isFile() || (total += stat.size) > maxBytes) return;
        const png = await this.read(projectId, key);
        if (!png || createHash("sha256").update(png).digest("hex") !== item.hash) return;
        result.push({ name: item.name, count: item.count, png });
      }
      return result;
    } catch { return undefined; }
  }

  /** Commit the inventory last. Identical views across builds share one project-owned PNG.
   * Generated inspection images never become approved inputs or change the game files. */
  async keepGameModels(projectId: string, revision: string, models: readonly { name: string; count: number; png: Uint8Array }[]) {
    const entries = [];
    for (const { name, count, png } of models) {
      const hash = createHash("sha256").update(png).digest("hex");
      await this.keep(projectId, "model-sheet:" + hash, png);
      entries.push({ name, count, hash });
    }
    const index = this.#file(projectId, "game-models-v1:" + revision) + ".json";
    const temp = index + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(entries), { flag: "wx" });
      await rename(temp, index);
    } finally { await rm(temp, { force: true }); }
  }

  /** Removes every image of the project. */
  async deleteProject(projectId: string): Promise<void> {
    await rm(this.#directory(projectId), { recursive: true, force: true });
  }
}
