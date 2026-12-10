/** ADR-353: in-memory per-project file stores, written out and read back as an archive's `files/<store>/…` folders. */
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export class FakeProjectArchiveFiles {
  #projects = new Map();
  #stores;

  /** The store names an archive may carry. */
  constructor(stores = ["inputs", "images", "reports", "evidence", "output"]) {
    this.#stores = new Set(stores);
  }

  /** Put one file in a project's store, as the product's stores would. */
  seed(projectId, store, path, bytes) {
    if (!this.#stores.has(store)) throw new Error("unknown store");
    const files = this.#projects.get(projectId) ?? new Map();
    files.set(`${store}/${path}`, Buffer.from(bytes));
    this.#projects.set(projectId, files);
  }

  /** A detached copy of one project's files, for assertions. */
  files(projectId) {
    return new Map([...(this.#projects.get(projectId) ?? new Map())].map(([path, bytes]) => [path, Buffer.from(bytes)]));
  }

  async exportProject(projectId, destination) {
    let bytes = 0;
    const files = this.#projects.get(projectId) ?? new Map();
    for (const [path, content] of files) {
      const target = join(destination, "files", ...path.split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      bytes += content.length;
    }
    return { files: files.size, bytes };
  }

  async occupied(projectId) {
    return (this.#projects.get(projectId)?.size ?? 0) > 0;
  }

  async restoreProject(projectId, source) {
    const root = join(source, "files");
    const stores = await readdir(root).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
    for (const store of stores) if (!this.#stores.has(store)) throw Object.assign(new Error("PROJECT_ARCHIVE_STORE_UNKNOWN"), { reasonCode: "PROJECT_ARCHIVE_STORE_UNKNOWN" });
    if (await this.occupied(projectId)) throw Object.assign(new Error("PROJECT_ARCHIVE_TARGET_PRESENT"), { reasonCode: "PROJECT_ARCHIVE_TARGET_PRESENT" });
    const files = new Map();
    const visit = async (directory, prefix) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await visit(join(directory, entry.name), path);
        else files.set(path, await readFile(join(directory, entry.name)));
      }
    };
    for (const store of stores) await visit(join(root, store), store);
    this.#projects.set(projectId, files);
  }

  async discardProject(projectId) {
    this.#projects.delete(projectId);
  }
}
