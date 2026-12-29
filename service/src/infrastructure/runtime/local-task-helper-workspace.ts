/** Stage only selected local Git inputs. A helper never receives checkout, scratch or .git access.
 * Its output is data for the owner to inspect and apply under the owner's ordinary permissions. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isOwnedPath } from "../../domain/index.js";
import type { TaskHelperWorkspaceInput, TaskHelperWorkspacePort } from "../../ports/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "./hardened-git.js";

function refuse(code: string): never { throw new Error("TASK_HELPER_" + code); }

async function directory(root: string) {
  if (!isAbsolute(root) || !(await lstat(root)).isDirectory() || relative(root, await realpath(root)) !== "")
    refuse("WORKSPACE_INVALID");
}

async function contents(root: string, path: string, limit: number): Promise<Buffer | null> {
  if (!isOwnedPath(path) || path.endsWith("/") || path.split("/").some(part => part.startsWith("."))) refuse("PATH_INVALID");
  await directory(root);
  let absolute = root;
  for (const segment of path.split("/")) {
    absolute = join(absolute, segment);
    const stat = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink() || (absolute !== join(root, path) && !stat.isDirectory())) refuse("PATH_INVALID");
    if (absolute === join(root, path) && (!stat.isFile() || stat.nlink !== 1)) refuse("PATH_INVALID");
  }
  if (relative(absolute, await realpath(absolute)) !== "") refuse("PATH_INVALID");
  const handle = await open(absolute, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) refuse("FILE_LIMIT");
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) refuse("SOURCE_CHANGED");
      offset += bytesRead;
    }
    const final = await handle.stat();
    if (final.mtimeMs !== stat.mtimeMs || final.size !== stat.size || data.includes(0)) refuse("SOURCE_INVALID");
    return data;
  } finally { await handle.close(); }
}

async function save(root: string, path: string, data: Uint8Array) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data, { flag: "wx", mode: 0o600 });
}

function git(cwd: string, args: string[], signal: AbortSignal, timeout: number, maxBuffer: number, diff = false): Promise<Buffer> {
  const env = { ...hardenedGitEnvironment(process.env), GIT_CEILING_DIRECTORIES: dirname(cwd),
    GIT_ATTR_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" };
  const options = hardenedGitArguments(["-C", cwd, "-c", "core.autocrlf=false", "--literal-pathspecs", ...args]);
  return new Promise((resolve, reject) => {
    execFile("git", options,
      { cwd: dirname(process.execPath), env, signal, timeout, maxBuffer, windowsHide: true, encoding: "buffer" }, (error, stdout) => {
        if (error && (!diff || error.code !== 1)) reject(new Error("TASK_HELPER_GIT_FAILED"));
        else resolve(stdout);
      });
  });
}

export class LocalTaskHelperWorkspace implements TaskHelperWorkspacePort {
  constructor(private readonly staging: string, private readonly limits: () => { file: number; total: number; gitMs: number }) {}

  async run<T>(input: TaskHelperWorkspaceInput<T>) {
    const { job, signal, inherited, assertCurrent } = input;
    const { root, scratch } = await input.workspace();
    const check = () => { signal.throwIfAborted(); assertCurrent(); };
    check();
    await directory(root);
    await directory(scratch);
    await mkdir(this.staging, { recursive: true });
    await directory(this.staging);
    const paths = [...job.paths, ...job.context];
    const limits = this.limits();
    const tracked = new Set((await git(root, ["ls-files", "--cached", "-z", "--", ...paths], signal, limits.gitMs, 1024 * 1024))
      .toString("utf8").split("\0"));
    let remaining = limits.total;
    const folder = await mkdtemp(join(this.staging, "job-"));
    const cwd = join(folder, "source");
    try {
      await mkdir(cwd);
      const sources = new Map<string, Buffer | null>();
      for (const path of paths) {
        check();
        const writer = job.mode === "implement" && job.paths.includes(path);
        const prior = inherited.get(path);
        const data = prior === undefined ? await contents(root, path, Math.min(remaining, limits.file))
          : prior === null ? null : Buffer.from(prior);
        if (prior === undefined && data && !tracked.has(path)) refuse("UNTRACKED_INPUT");
        if (!writer && !data && prior !== null) refuse("SOURCE_MISSING");
        if (data) {
          remaining -= data.length;
          if (remaining < 0) refuse("FILE_LIMIT");
          await save(cwd, path, data);
        }
        sources.set(path, data);
      }
      check();
      const value = await input.execute(cwd);
      check();
      const edits = new Map<string, Uint8Array | null>();
      const before = join(folder, "a"), after = join(folder, "b");
      await mkdir(before);
      await mkdir(after);
      remaining = limits.total;
      for (const [path, original] of sources) {
        check();
        const updated = await contents(cwd, path, Math.min(remaining, limits.file));
        remaining -= updated?.length ?? 0;
        if (original === null ? updated === null : updated !== null && original.equals(updated)) continue;
        if (job.mode !== "implement" || !job.paths.includes(path)) refuse("READ_ONLY_INPUT_CHANGED");
        if (original) await save(before, path, original);
        if (updated) await save(after, path, updated);
        edits.set(path, updated);
      }
      if (!edits.size) {
        if (job.mode === "implement") refuse("NO_EDITS");
        return { value, edits };
      }
      const patch = await git(folder, ["diff", "--no-index", "--no-prefix", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--binary", "--", "a", "b"], signal, limits.gitMs, limits.total, true);
      if (!patch.length) refuse("NO_EDITS");
      // The host exports only reviewed path names. Never write to the owner's source or index.
      const latest = await input.workspace();
      if (latest.root !== root || latest.scratch !== scratch) refuse("WORKSPACE_CHANGED");
      await directory(scratch);
      check();
      const scratchFile = "helper-" + randomUUID() + ".patch";
      const target = join(scratch, scratchFile);
      const publish = async () => {
        const current = await input.workspace();
        if (current.root !== root || current.scratch !== scratch) refuse("WORKSPACE_CHANGED");
        for (const [path, original] of sources) {
          check();
          const now = await contents(root, path, limits.file);
          if (original === null ? now !== null : !now?.equals(original)) refuse("SOURCE_CHANGED");
        }
        await directory(scratch);
        check();
        const rollback = async () => {
          await directory(scratch);
          if ((await contents(scratch, scratchFile, patch.length))?.equals(patch)) await rm(target);
        };
        await writeFile(target, patch, { flag: "wx", mode: 0o600, signal });
        return rollback;
      };
      if (!job.compare) await writeFile(target, patch, { flag: "wx", mode: 0o600, signal });
      // Bind comparison evidence to every input, including read-only context and absent files.
      const baseline = job.compare ? createHash("sha256").update(JSON.stringify(paths.slice().sort().map(path => {
        const data = sources.get(path);
        return [path, data ? createHash("sha256").update(data).digest("hex") : null];
      }))).digest("hex") : undefined;
      return { value, edits, ...(baseline ? { baseline, publish } : {}), patch: { scratchFile, sha256: createHash("sha256").update(patch).digest("hex"),
        files: [...edits.keys()] } };
    } finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
  }
}
