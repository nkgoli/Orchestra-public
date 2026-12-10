/** ADR-353: the per-project file stores an archive carries, copied out and moved back into place by relative path. */
import { copyFile, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectArchiveFilesPort } from "../../ports/index.js";
import { ProjectArchiveError, listArchiveFiles } from "./archive-container.js";

/** One store: its archive name and the folder that holds a project's files in it. */
export interface ProjectArchiveStore {
  readonly name: string;
  readonly directory: (projectId: string) => string | Promise<string>;
}

const STORE_NAME = /^[a-z][a-z0-9-]{0,63}$/u;

/** Copy stores out file by file, refusing links; restore by moving the verified quarantine folders into place. */
export class LocalProjectArchiveFiles implements ProjectArchiveFilesPort {
  readonly #stores: ReadonlyMap<string, ProjectArchiveStore>;

  /** Require distinct, simple store names; folders are resolved per project at each operation. */
  constructor(stores: readonly ProjectArchiveStore[]) {
    if (stores.some(({ name }) => !STORE_NAME.test(name)) || new Set(stores.map(({ name }) => name)).size !== stores.length) {
      throw new ProjectArchiveError("PROJECT_ARCHIVE_STORES_INVALID");
    }
    this.#stores = new Map(stores.map((store) => [store.name, store]));
  }

  /** Copy every store's files for the project under `destination/files/<store>/`. */
  async exportProject(projectId: string, destination: string): Promise<{ readonly files: number; readonly bytes: number }> {
    let files = 0;
    let bytes = 0;
    for (const store of this.#stores.values()) {
      for (const { path, file } of await listArchiveFiles(await store.directory(projectId), `files/${store.name}`)) {
        const target = join(destination, ...path.split("/"));
        await mkdir(dirname(target), { recursive: true });
        await copyFile(file, target);
        files += 1;
        bytes += (await lstat(target)).size;
      }
    }
    return { files, bytes };
  }

  /** True when any store folder for the project exists with entries. */
  async occupied(projectId: string): Promise<boolean> {
    for (const store of this.#stores.values()) {
      const entries = await readdir(await store.directory(projectId)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      if (entries.length > 0) return true;
    }
    return false;
  }

  /** Move each archived store folder into place; a store folder that already holds files is refused. */
  async restoreProject(projectId: string, source: string): Promise<void> {
    const root = join(source, "files");
    const names = await readdir(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const name of names) if (!this.#stores.has(name)) throw new ProjectArchiveError("PROJECT_ARCHIVE_STORE_UNKNOWN");
    if (await this.occupied(projectId)) throw new ProjectArchiveError("PROJECT_ARCHIVE_TARGET_PRESENT");
    for (const name of names) {
      const from = join(root, name);
      const target = await this.#stores.get(name)!.directory(projectId);
      await mkdir(dirname(target), { recursive: true });
      await rm(target, { recursive: true, force: true });
      try {
        await rename(from, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        for (const { path, file } of await listArchiveFiles(from, "")) {
          const destination = join(target, ...path.split("/").slice(1));
          await mkdir(dirname(destination), { recursive: true });
          await copyFile(file, destination);
        }
      }
    }
  }

  /** Remove the project's folder from every store. */
  async discardProject(projectId: string): Promise<void> {
    for (const store of this.#stores.values()) await rm(await store.directory(projectId), { recursive: true, force: true });
  }
}
