/** Fixed local Git inspection. Inputs select data, never an executable, Git option or shell program. */
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const REV = /^(?:HEAD|[a-zA-Z0-9][a-zA-Z0-9_./-]{0,254})$/u;
const NULL_FILE = process.platform === "win32" ? "NUL" : "/dev/null";
const MAX_OUTPUT = 256 * 1024;
const MAX_INDEX = 32 * 1024 * 1024;

/** Accept only rev names and object IDs. Resolve them before passing them to a diff. */
function revisionName(value) {
  if (typeof value !== "string" || !REV.test(value) || value.includes("..")) fail("GIT_INSPECTION_INVALID_REVISION");
  return value;
}

function literalPath(value) {
  if (typeof value !== "string" || value.length > 1024 || /[\\:\x00-\x1f\x7f]/u.test(value) ||
      value.split("/").some(part => part === "" || part === "." || part === "..")) fail("GIT_INSPECTION_INVALID_PATH");
  return value;
}

export function createGitInspector({ cwd, checkWorkspace, environment = process.env }) {
  // Git runs from the host's directory, so a workspace-local executable cannot shadow it.
  const hostCwd = path.dirname(process.execPath);
  const admittedEnvironment = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "TEMP", "TMP"]);
  const env = {
    ...Object.fromEntries(Object.entries(environment).filter(([key]) => admittedEnvironment.has(key.toUpperCase()))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: NULL_FILE, GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ATTR_NOSYSTEM: "1",
  };
  return async (input, { signal } = {}) => {
    try {
      const directory = path.resolve(cwd, input.directory ?? ".");
      await checkWorkspace("read", { path: directory });
      const root = await realpath(directory);
      if (/[\r\n]/u.test(root)) fail("GIT_INSPECTION_REPOSITORY_UNAVAILABLE");
      // Require an exact worktree root. Git must not discover a repository in a parent.
      const marker = path.join(root, ".git");
      const info = await lstat(marker);
      if (!info.isDirectory() && !info.isFile()) fail("GIT_INSPECTION_REPOSITORY_UNAVAILABLE");
      const gitLocation = info.isDirectory() ? marker : path.resolve(root, await readPointer(marker, /^gitdir: (.+)$/u));
      await checkWorkspace("read", { path: gitLocation });
      const gitDir = await realpath(gitLocation);
      const commonPointer = path.join(gitDir, "commondir");
      const commonDir = path.resolve(gitDir, await readPointer(commonPointer, /^(.+)$/u).catch(error => {
        if (error.code === "ENOENT") return ".";
        throw error;
      }));
      await checkWorkspace("read", { path: commonDir });
      const objects = path.join(commonDir, "objects");
      await checkWorkspace("read", { path: objects });
      // Alternate object stores are separate repositories and carry no workspace grant.
      for (const name of ["alternates", "http-alternates"]) {
        const alternate = await lstat(path.join(objects, "info", name)).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (alternate !== undefined) fail("GIT_INSPECTION_ALTERNATE_OBJECT_STORE");
      }
      const git = (args, options = {}) => runGit(root, args, { signal, env, hostCwd, gitDir, ...options });
      const resolveCommit = async (value = "HEAD") => {
        const { stdout } = await git(["rev-parse", "--verify", "--end-of-options", revisionName(value) + "^{commit}"],
          { failure: "GIT_INSPECTION_REVISION_UNAVAILABLE" });
        const commit = stdout.trim();
        if (!SHA.test(commit)) fail("GIT_INSPECTION_REVISION_UNAVAILABLE");
        return commit;
      };
      switch (input.operation) {
        case "resolve": return { commit: await resolveCommit(input.revision) };
        case "status": return { status: await inspectStatus(git, gitDir, commonDir, await resolveCommit()) };
        case "blob": {
          const file = literalPath(input.path);
          const commit = await resolveCommit(input.revision);
          const { stdout } = await git(["ls-tree", "-z", "--full-tree", commit, "--", file]);
          const match = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t[^\0]+\0$/u.exec(stdout);
          if (match === null) fail("GIT_INSPECTION_BLOB_UNAVAILABLE");
          return { commit, blob: match[1] };
        }
        case "changes":
        case "diff": {
          if (input.base === undefined) fail("GIT_INSPECTION_INVALID_REVISION");
          const [base, commit] = await Promise.all([resolveCommit(input.base), resolveCommit(input.revision)]);
          const flags = input.operation === "changes" ? ["--name-status", "-z"] : ["--patch", "--no-color"];
          const file = input.path === undefined ? [] : [literalPath(input.path)];
          const { stdout } = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames",
            "--ignore-submodules=all", ...flags, base, commit, "--", ...file]);
          if (input.operation === "diff") return { base, commit, diff: stdout };
          const parts = stdout.split("\0");
          const changes = [];
          for (let i = 0; i + 1 < parts.length - 1; i += 2) changes.push({ status: parts[i], path: parts[i + 1] });
          return { base, commit, changes };
        }
        default: fail("GIT_INSPECTION_INVALID_OPERATION");
      }
    } catch (error) {
      const code = error?.code;
      if (typeof code === "string" && code.startsWith("GIT_INSPECTION_")) throw error;
      if (code === "ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE") fail("GIT_INSPECTION_OUTSIDE_WORKSPACE");
      if (["EACCES", "EPERM"].includes(code)) fail("GIT_INSPECTION_FILESYSTEM_DENIED");
      fail("GIT_INSPECTION_REPOSITORY_UNAVAILABLE");
    }
  };
}

async function readPointer(file, pattern) {
  const body = await boundedFile(file, 8 * 1024);
  const target = pattern.exec(body.toString("utf8").replace(/\r?\n$/u, ""))?.[1];
  if (!target || /[\r\n\0]/u.test(target) || /^[\\/]{2}/u.test(target)) fail("GIT_INSPECTION_REPOSITORY_UNAVAILABLE");
  return target;
}

async function boundedFile(file, limit) {
  const metadata = await lstat(file);
  if (!metadata.isFile()) fail("GIT_INSPECTION_REPOSITORY_UNAVAILABLE");
  if (metadata.size > limit) fail("GIT_INSPECTION_LIMIT");
  const bytes = await readFile(file);
  if (bytes.length > limit) fail("GIT_INSPECTION_LIMIT");
  return bytes;
}

/** Status can run clean filters. Give it a temporary index and only inert Git settings. */
async function inspectStatus(git, gitDir, commonDir, head) {
  const { stdout } = await git(["config", "--null", "--list"]);
  const settings = new Map();
  for (const entry of stdout.split("\0")) {
    const line = entry.indexOf("\n");
    const key = (line < 0 ? entry : entry.slice(0, line)).toLowerCase();
    const value = (line < 0 ? "true" : entry.slice(line + 1)).trim().toLowerCase();
    if (/^core\.(?:autocrlf|eol|filemode|ignorecase|symlinks|checkstat|trustctime|precomposeunicode)$/u.test(key) &&
        /^(?:true|false|yes|no|on|off|0|1|input|native|lf|crlf|minimal|default)$/u.test(value)) {
      settings.set(key.slice(5), value);
    }
  }
  const index = await boundedFile(path.join(gitDir, "index"), MAX_INDEX).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const view = await mkdtemp(path.join(tmpdir(), "orchestra-git-inspect-"));
  try {
    await Promise.all([mkdir(path.join(view, "objects")), mkdir(path.join(view, "refs")), mkdir(path.join(view, "info"))]);
    const config = "[core]\nrepositoryformatversion = " + (head.length === 64 ? "1" : "0") + "\nbare = false\n" +
      [...settings].map(([key, value]) => key + " = " + value + "\n").join("") +
      (head.length === 64 ? "[extensions]\nobjectformat = sha256\n" : "");
    await Promise.all([
      writeFile(path.join(view, "HEAD"), head + "\n"),
      writeFile(path.join(view, "config"), config),
      index === undefined ? undefined : writeFile(path.join(view, "index"), index),
      boundedFile(path.join(commonDir, "info", "exclude"), MAX_OUTPUT).then(ignore => writeFile(path.join(view, "info", "exclude"), ignore),
        error => { if (error.code !== "ENOENT") throw error; }),
    ]);
    const { stdout } = await git(["status", "--porcelain=v1", "--ignore-submodules=all", "--no-renames", "--untracked-files=normal"],
      { gitDir: view, objectDirectory: path.join(commonDir, "objects") });
    return stdout.trimEnd();
  } finally {
    await rm(view, { recursive: true, force: true });
  }
}

function runGit(root, args, { signal, env, hostCwd, gitDir, objectDirectory, failure = "GIT_INSPECTION_FAILED" }) {
  return new Promise((resolve, reject) => {
    const flags = ["--no-pager", "--literal-pathspecs", "--no-replace-objects",
      "-c", "safe.directory=" + root.split(path.sep).join("/"),
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.attributesFile=",
      "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "protocol.allow=never",
      "-C", root, "--git-dir=" + path.relative(root, gitDir), "--work-tree=."];
    const child = execFile("git", [...flags, ...args], {
      cwd: hostCwd, env: objectDirectory === undefined ? env : { ...env, GIT_OBJECT_DIRECTORY: objectDirectory },
      signal, shell: false, windowsHide: true, timeout: 15_000, maxBuffer: MAX_OUTPUT,
    }, (error, stdout) => {
      if (!error) resolve({ stdout });
      else if (error.code === "ABORT_ERR") reject(gitError("GIT_INSPECTION_CANCELLED"));
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(gitError("GIT_INSPECTION_LIMIT"));
      else if (error.killed) reject(gitError("GIT_INSPECTION_TIMEOUT"));
      else if (error.code === "ENOENT") reject(gitError("GIT_INSPECTION_GIT_UNAVAILABLE"));
      else if (["EACCES", "EPERM"].includes(error.code) || /permission denied|access is denied/iu.test(error.stderr ?? "")) {
        reject(gitError("GIT_INSPECTION_FILESYSTEM_DENIED"));
      }
      else reject(gitError(failure));
    });
    child.stdin?.end();
  });
}

function gitError(code) { return Object.assign(new Error(code), { code }); }
function fail(code) { throw gitError(code); }
