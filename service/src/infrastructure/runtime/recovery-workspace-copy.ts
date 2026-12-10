/** Copy retained work into an explicitly authorized recovery lease while excluding runtime controls and rejecting links, aliases into the source, and oversized trees. */
import { copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Caller must first prove the old execution tree stopped. Originals are never changed. */
export async function copyRecoveryWorkspace(source: string, destination: string, excludedRoots: readonly string[] = [],
  reservedDestination = false): Promise<void> {
  if (!isAbsolute(source) || !isAbsolute(destination) || resolve(source) === resolve(destination)) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
  const root = await realpath(source);
  const targetDistance = relative(root, resolve(destination));
  if (!isAbsolute(targetDistance) && targetDistance !== ".." && !targetDistance.startsWith(`..${sep}`)) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
  if ((await lstat(source)).isSymbolicLink()) throw new Error("TASK_RECOVERY_COPY_LINK_UNSUPPORTED");
  const excluded = new Set([".orchestra", ".codex", ".claude", ".agents", ".npm-cache", "node_modules", "inputs", ...excludedRoots]);
  let files = 0;
  let productBytes = 0;
  let historyBytes = 0;
  // Reject linked ancestors before creating anything. Native aliases such as
  // Windows 8.3 names are valid and are compared after physical resolution.
  for (let cursor = resolve(dirname(destination)); cursor !== dirname(cursor); cursor = dirname(cursor)) {
    const info = await lstat(cursor).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory())) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
  }
  await mkdir(dirname(destination), { recursive: true });
  const destinationParent = await realpath(dirname(destination));
  const canonicalDistance = relative(root, join(destinationParent, basename(destination)));
  if (!isAbsolute(canonicalDistance) && canonicalDistance !== ".." && !canonicalDistance.startsWith(`..${sep}`)) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
  // An allocated, unstarted retry lease may contain service-generated controls.
  // Its product area must be unseeded to preserve deletions in the predecessor.
  // Ordinary recovery still requires a new directory.
  const target = await lstat(destination).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; });
  if (target && (target.isSymbolicLink() || !target.isDirectory())) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
  await mkdir(destination, { recursive: reservedDestination });

  /** Copy regular files with separate Git-history and product-byte budgets; validate every entry before writing it. */
  async function copy(directory: string, target: string, prefix: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (prefix === "" && excluded.has(entry.name)) continue;
      const sourcePath = join(directory, entry.name);
      const targetPath = join(target, entry.name);
      if (reservedDestination) {
        const existing = await lstat(targetPath).catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; });
        if (existing?.isSymbolicLink()) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const stat = await lstat(sourcePath);
      if (stat.isSymbolicLink()) throw new Error("TASK_RECOVERY_COPY_LINK_UNSUPPORTED");
      const distance = relative(root, await realpath(sourcePath));
      if (distance.startsWith(`..${sep}`) || isAbsolute(distance)) throw new Error("TASK_RECOVERY_COPY_SCOPE_INVALID");
      if (stat.isDirectory()) { await mkdir(targetPath, { recursive: reservedDestination }); await copy(sourcePath, targetPath, path); }
      else if (stat.isFile()) {
        files += 1;
        if (path.startsWith(".git/")) historyBytes += stat.size; else productBytes += stat.size;
        if (files > 100_000 || historyBytes > 256 * 1024 * 1024 || productBytes > 64 * 1024 * 1024) {
          throw new Error("TASK_RECOVERY_COPY_LIMIT");
        }
        await copyFile(sourcePath, targetPath);
      } else throw new Error("TASK_RECOVERY_COPY_FILE_UNSUPPORTED");
    }
  }
  await copy(root, destination, "");
}
