/** Explicit Settings measurements only. No path or authored content crosses the loopback boundary. */
import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ProjectStorageCategory } from "@orchestra/schemas/wire/project-archive";
import type { ProjectGitWorkspacePort } from "../../ports/index.js";

type Usage = { bytes: number; entries: number; partial: boolean };
const empty = (): Usage => ({ bytes: 0, entries: 0, partial: false });

/** Check every component before descending. Links, junctions and unexpected file types are never followed. */
async function directory(path: string): Promise<boolean> {
  const entry = await lstat(path);
  return entry.isDirectory() && !entry.isSymbolicLink() && relative(path, await realpath(path)) === "";
}

/** Stream names in small batches. Yield to the service on every batch and stop once the caller leaves. */
async function measure(root: string, parts: readonly string[], usage: Usage, signal: AbortSignal): Promise<void> {
  let path = root;
  try {
    if (!await directory(root)) { usage.partial = true; return; }
    for (const part of parts) {
      path = join(path, part);
      if (!await directory(path)) { usage.partial = true; return; }
    }
  } catch (error) {
    // An unused store often has no directory. A missing workspace itself is an incomplete reading.
    if (path === root || (error as NodeJS.ErrnoException).code !== "ENOENT") usage.partial = true;
    return;
  }

  async function walk(current: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    try {
      if (depth > 128 || !await directory(current)) { usage.partial = true; return; }
      const files: string[] = [];
      const count = async () => {
        signal.throwIfAborted();
        await Promise.all(files.splice(0).map(async file => {
          try {
            const info = await lstat(file);
            if (!info.isFile() || info.isSymbolicLink()) { usage.partial = true; return; }
            usage.bytes += info.size;
            usage.entries++;
          } catch { usage.partial = true; }
        }));
      };
      for await (const entry of await opendir(current)) {
        signal.throwIfAborted();
        if (entry.isSymbolicLink()) { usage.partial = true; continue; }
        const child = join(current, entry.name);
        if (entry.isDirectory()) await walk(child, depth + 1);
        else if (entry.isFile()) {
          files.push(child);
          if (files.length === 16) await count();
        } else usage.partial = true;
      }
      await count();
    } catch {
      signal.throwIfAborted();
      usage.partial = true;
    }
  }
  await walk(path, 0);
}

/** The shared compressed object store cannot be billed to one project. Report it separately, on request. */
export async function measureProjectStorage(dataRoot: string, git: ProjectGitWorkspacePort | undefined,
  projectId: string, category: ProjectStorageCategory, signal: AbortSignal): Promise<Usage> {
  const usage = empty();
  const key = createHash("sha256").update(projectId).digest("hex");
  const scan = (root: string, ...parts: string[]) => measure(root, parts, usage, signal);
  signal.throwIfAborted();
  try {
    switch (category) {
      case "artifacts":
        for (const folder of ["project-inputs", "generated-chat-images", "design-images", "project-output", "project-reports", "project-evidence"]) {
          await scan(dataRoot, folder, key);
        }
        // The installed executor keeps current data and revisions under a shorter project digest.
        // Do not call ensureOutputDirectory here. A measurement must never create files.
        await scan(dataRoot, "workspaces", "autonomous", key.slice(0, 24), "project-output");
        break;
      case "git":
        await scan(dataRoot, "project-git", key);
        break;
      case "checkouts": {
        if (!git?.storageWorkspaceRoot) { usage.partial = true; break; }
        const root = await git.storageWorkspaceRoot(projectId);
        if (root !== undefined) {
          await scan(root, ".orchestra", "workspaces");
          await scan(root, ".orchestra", "checks");
        }
        break;
      }
      case "archives":
        if (!git?.archivedCheckoutUsage) { usage.partial = true; break; }
        return await git.archivedCheckoutUsage(projectId, signal);
      case "archiveStore":
        await scan(dataRoot, "project-git", "checkout-archives");
        break;
    }
  } catch {
    signal.throwIfAborted();
    usage.partial = true;
  }
  return usage;
}
