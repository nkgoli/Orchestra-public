/** FR-GIT-001/FR-RUNTIME-004: validate the exact linked worktree issued by custody. */
import { appendFile, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export interface BoundGitWorktree {
  readonly gitDirectory: string;
  readonly gitCommonDirectory: string;
}

/** Read Git's reciprocal links; a checkout cannot nominate another repository. */
export async function boundGitWorktree(worktree: string, common: string,
  expectedDirectory?: string): Promise<BoundGitWorktree> {
  const root = await directory(worktree);
  const gitCommonDirectory = await directory(common);
  const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(await smallFile(join(root, ".git")));
  if (pointer === null) invalid();
  const gitDirectory = await directory(resolve(root, pointer[1]!));
  const registration = relative(join(gitCommonDirectory, "worktrees"), gitDirectory);
  if (!registration || registration.startsWith("..") || isAbsolute(registration) ||
      dirname(gitDirectory) !== join(gitCommonDirectory, "worktrees") ||
      expectedDirectory !== undefined && gitDirectory !== expectedDirectory) invalid();
  if (await directory(resolve(gitDirectory, (await smallFile(join(gitDirectory, "commondir"))).trim())) !== gitCommonDirectory ||
      await realpath(resolve(gitDirectory, (await smallFile(join(gitDirectory, "gitdir"))).trim())) !== await realpath(join(root, ".git"))) invalid();
  return { gitDirectory, gitCommonDirectory };
}

/** Keep Orchestra-owned files out of Git using trusted shared metadata. */
export async function excludeWorktreePaths(worktree: string, patterns: readonly string[],
  coordinates?: BoundGitWorktree): Promise<void> {
  let common: string;
  if (coordinates !== undefined) {
    common = (await boundGitWorktree(worktree, coordinates.gitCommonDirectory, coordinates.gitDirectory)).gitCommonDirectory;
  } else {
    const metadata = await lstat(join(worktree, ".git")).catch(error => {
      if (error.code === "ENOENT") return undefined; throw error;
    });
    if (metadata === undefined) return;
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) invalid();
    common = await directory(join(worktree, ".git"));
  }
  const info = join(common, "info");
  await mkdir(info, { recursive: true });
  await directory(info);
  const path = join(info, "exclude");
  const stat = await lstat(path).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
  if (stat !== undefined && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 65_536)) invalid();
  const current = stat === undefined ? "" : await readFile(path, "utf8");
  const lines = new Set(current.split(/\r?\n/u));
  const missing = patterns.filter(pattern => !lines.has(pattern));
  if (missing.length !== 0) await appendFile(path, `\n${missing.join("\n")}\n`, "utf8");
}

/** Reject symbolic-link directory components before resolving the canonical Git/worktree path. */
async function directory(path: string): Promise<string> {
  if (!isAbsolute(path)) invalid();
  for (let current = resolve(path); current !== dirname(current); current = dirname(current)) {
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid();
  }
  return realpath(path);
}
/** Read a bounded regular Git pointer file without following a symbolic link. */
async function smallFile(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) invalid();
  const text = await readFile(path, "utf8");
  if (Buffer.byteLength(text) > 4096) invalid();
  return text;
}
/** Refuse a changed or unsafe reciprocal worktree binding with a stable reason. */
function invalid(): never { throw new Error("PROJECT_GIT_WORKTREE_BINDING_CHANGED"); }
