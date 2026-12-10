/** Capture bounded committed and residual Git evidence for the exact issued Task workspace. Observation preserves the checkout and rejects changed bindings, unsafe metadata or inconsistent snapshots. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  AgentTaskEvidenceInvariantError,
  isLocalGitBranchName,
  type AgentTaskManifest,
  type AgentTaskResultEvidence,
} from "../../domain/index.js";
import { hardenedGitArguments, hardenedGitEnvironment } from "./hardened-git.js";
import { boundGitWorktree } from "./bound-git-worktree.js";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_PATHS = 10_000;
const MAX_UNTRACKED_FILES = 128;
const COMMAND_TIMEOUT_MS = 10_000;

/**
 * FR-GIT-002 / FR-RUNTIME-004: observe a real Git Task without accepting or sealing it.
 * The committed diff is read against exact SHAs, but is never mislabeled as a residual
 * patch or a stored artifact. Canonical submission custody remains a separate boundary.
 */
export async function captureTaskGitEvidence(
  manifest: AgentTaskManifest,
): Promise<AgentTaskResultEvidence> {
  let passiveDirectory: string | undefined;
  try {
    const workspace = manifest.workspace;
    const gitScope = manifest.expectedEvidence?.gitScope;
    if (gitScope !== undefined &&
        (gitScope !== "committedHead" || manifest.expectedEvidence.workspaceChange !== false)) invalid();
    if (!SHA.test(workspace.baseSha) || !SHA.test(workspace.initialHead) ||
      workspace.baseSha.length !== workspace.initialHead.length ||
      !Number.isSafeInteger(workspace.fence) || workspace.fence < 1 ||
      !isAbsolute(workspace.executionRoot) || !isAbsolute(workspace.worktreePath)) invalid();
    const expectedRef = workspace.branch.startsWith("refs/heads/")
      ? workspace.branch : `refs/heads/${workspace.branch}`;
    if (workspace.branchSelection !== undefined && workspace.branchSelection !== "agent") invalid();
    if (workspace.historyPolicy !== undefined &&
        (!["preserve", "rewrite"].includes(workspace.historyPolicy) || workspace.branchSelection !== "agent" ||
          !Array.isArray(workspace.writePaths) || !workspace.writePaths.includes(workspace.worktreePath))) invalid();
    if (workspace.branchSelection === "agent"
      ? !isLocalGitBranchName(expectedRef.slice("refs/heads/".length))
      : !safeBranchRef(expectedRef)) invalid();
    const root = await canonicalDirectory(workspace.executionRoot);
    const worktree = await canonicalDirectory(workspace.worktreePath);
    if (!within(root, worktree)) invalid();
    await assertPath(root, worktree);
    const linked = workspace.gitDirectory !== undefined || workspace.gitCommonDirectory !== undefined;
    if (linked && (typeof workspace.gitDirectory !== "string" || typeof workspace.gitCommonDirectory !== "string")) invalid();
    const coordinates = linked ? await boundGitWorktree(worktree, workspace.gitCommonDirectory!, workspace.gitDirectory) : undefined;
    const gitDirectory = coordinates?.gitDirectory ?? join(worktree, ".git");
    const commonDirectory = coordinates?.gitCommonDirectory ?? gitDirectory;
    await canonicalDirectory(gitDirectory);
    for (const entry of [...(linked ? [] : ["commondir", "config.worktree"]), "objects/info/alternates",
      "objects/info/http-alternates", "info/grafts", "shallow"]) {
      if (await exists(join(commonDirectory, ...entry.split("/")))) invalid();
    }
    // Standalone execution has product-generated configuration. Full linked-worktree
    // captures use a passive view so source filters, hooks and helpers cannot run.
    const configuration = linked ? undefined : await boundedFile(join(gitDirectory, "config"), MAX_METADATA_BYTES);
    if (configuration !== undefined) assertPassiveConfiguration(configuration);
    for (const entry of gitScope === "committedHead"
      ? ["HEAD", "packed-refs"] : ["HEAD", "index", "packed-refs"]) {
      if (await exists(join(gitDirectory, entry))) await assertPath(gitDirectory, join(gitDirectory, entry));
    }
    await assertPath(commonDirectory, join(commonDirectory, "objects"));
    let passive: { gitDirectory: string; objects: string } | undefined;
    let initialIndex: Buffer | undefined;
    /** Read the live worktree branch rather than the temporary passive metadata copy. */
    const observeRef = () => command(worktree, ["symbolic-ref", "--quiet", "HEAD"], false, { gitDirectory });
    /** Read the live committed head for the final capture-consistency check. */
    const observeHead = () => command(worktree, ["rev-parse", "--verify", "HEAD^{commit}"], false, { gitDirectory });
    if (gitScope === "committedHead") {
      // ADR-422: a conversational turn is not a source submission. Observe the
      // admitted Git identity without reading the shared index, status or files.
      const actualRef = text(await observeRef()).trim();
      if (workspace.branchSelection === "agent"
        ? !actualRef.startsWith("refs/heads/") || !isLocalGitBranchName(actualRef.slice(11))
        : actualRef !== expectedRef) invalid();
      const head = text(await observeHead()).trim();
      if (!SHA.test(head) || head.length !== workspace.baseSha.length) invalid();
      for (const sha of [workspace.baseSha, workspace.initialHead]) {
        if (text(await command(worktree, ["cat-file", "-t", sha], false, { gitDirectory })).trim() !== "commit") invalid();
        if (workspace.historyPolicy !== "rewrite") {
          await command(worktree, ["merge-base", "--is-ancestor", sha, head], false, { gitDirectory });
        }
      }
      if (actualRef !== text(await observeRef()).trim() || head !== text(await observeHead()).trim() ||
          configuration !== undefined && !configuration.equals(await boundedFile(join(gitDirectory, "config"), MAX_METADATA_BYTES))) {
        invalid("TASK_GIT_EVIDENCE_CHANGED_DURING_CAPTURE");
      }
      if (coordinates !== undefined) await boundGitWorktree(worktree, coordinates.gitCommonDirectory, coordinates.gitDirectory);
      return {
        manifestId: manifest.manifestId, manifestDigest: manifest.manifestDigest,
        workspace: { worktreePath: workspace.worktreePath,
          branch: workspace.branch.startsWith("refs/heads/") ? actualRef : actualRef.slice(11),
          baseSha: workspace.baseSha, initialHead: workspace.initialHead, headSha: head,
          observation: "committedHead", statusPorcelainV2Digest: "not-observed" },
        commitSha: head, patch: null, checks: [], artifacts: [],
      };
    }
    if (linked) {
      const ref = text(await observeRef()).trim();
      const head = text(await observeHead()).trim();
      if (!ref.startsWith("refs/heads/") || !isLocalGitBranchName(ref.slice(11)) || !SHA.test(head)) invalid();
      initialIndex = await boundedFile(join(gitDirectory, "index"), MAX_CAPTURE_BYTES);
      passiveDirectory = await mkdtemp(join(tmpdir(), "orchestra-git-evidence-"));
      await mkdir(join(passiveDirectory, "objects"));
      await mkdir(dirname(join(passiveDirectory, ...ref.split("/"))), { recursive: true });
      await mkdir(join(passiveDirectory, "info"));
      await writeFile(join(passiveDirectory, "HEAD"), `ref: ${ref}\n`);
      await writeFile(join(passiveDirectory, ...ref.split("/")), `${head}\n`);
      await writeFile(join(passiveDirectory, "index"), initialIndex);
      await writeFile(join(passiveDirectory, "config"), await passiveWorktreeConfiguration(worktree, gitDirectory, head));
      if (await exists(join(commonDirectory, "info", "exclude"))) {
        await writeFile(join(passiveDirectory, "info", "exclude"), await boundedFile(join(commonDirectory, "info", "exclude"), MAX_METADATA_BYTES));
      }
      passive = { gitDirectory: passiveDirectory, objects: join(commonDirectory, "objects") };
    }
    let capturedBytes = 0;

    /** Account for aggregate Git output across all reads in this bounded capture. */
    const git = async (args: readonly string[], difference = false): Promise<Buffer> => {
      const result = await command(worktree, args, difference, passive);
      capturedBytes += result.byteLength;
      if (capturedBytes > MAX_CAPTURE_BYTES) invalid("TASK_GIT_EVIDENCE_BOUND_EXCEEDED");
      return result;
    };
    const actualRef = text(await git(["symbolic-ref", "--quiet", "HEAD"])).trim();
    if (workspace.branchSelection === "agent"
      ? !actualRef.startsWith("refs/heads/") || !isLocalGitBranchName(actualRef.slice("refs/heads/".length))
      : actualRef !== expectedRef) invalid();
    const head = text(await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim();
    if (!SHA.test(head) || head.length !== workspace.baseSha.length) invalid();
    for (const sha of [workspace.baseSha, workspace.initialHead]) {
      if (text(await git(["cat-file", "-t", sha])).trim() !== "commit") invalid();
      if (workspace.historyPolicy !== "rewrite") await git(["merge-base", "--is-ancestor", sha, head]);
    }
    // Read only object data for the exact committed change. This is not the residual.
    await git(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames",
      "--ignore-submodules=all", workspace.baseSha, head, "--"]);
    const tracked = text(await git(["ls-files", "--stage", "-z"])).split("\0").filter(Boolean);
    if (tracked.length > MAX_PATHS) invalid("TASK_GIT_EVIDENCE_BOUND_EXCEEDED");
    for (const record of tracked) {
      const entry = /^(100644|100755) [a-f0-9]+ 0\t(.+)$/su.exec(record);
      if (entry === null) invalid(); // unmerged, symlink and submodule index entries
      await assertWorktreePath(worktree, entry[2]!, true);
    }
    const statusArgs = ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=all"];
    const status = await git(statusArgs);
    const untracked = untrackedPaths(status);
    const residual: Buffer[] = [
      await git(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--ignore-submodules=all", head, "--"]),
      await git(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--ignore-submodules=all", "--"]),
    ];
    for (const path of untracked) {
      await assertWorktreePath(worktree, path, false);
      residual.push(await git(["diff", "--no-index", "--binary", "--no-ext-diff", "--no-textconv",
        "--", "/dev/null", path], true));
    }
    // A changing HEAD/ref/index/worktree view is not a coherent observation. No retry
    // or repair is selected here, and Git optional locks/index refresh remain disabled.
    if (configuration !== undefined && !configuration.equals(await boundedFile(join(gitDirectory, "config"), MAX_METADATA_BYTES)) ||
      initialIndex !== undefined && !initialIndex.equals(await boundedFile(join(gitDirectory, "index"), MAX_CAPTURE_BYTES)) ||
      actualRef !== text(await observeRef()).trim() ||
      head !== text(await observeHead()).trim() ||
      !status.equals(await git(statusArgs))) invalid("TASK_GIT_EVIDENCE_CHANGED_DURING_CAPTURE");
    if (coordinates !== undefined) await boundGitWorktree(worktree, coordinates.gitCommonDirectory, coordinates.gitDirectory);
    const patch = Buffer.concat(residual);
    return {
      manifestId: manifest.manifestId,
      manifestDigest: manifest.manifestDigest,
      workspace: {
        worktreePath: workspace.worktreePath,
        branch: workspace.branch.startsWith("refs/heads/") ? actualRef : actualRef.slice("refs/heads/".length),
        baseSha: workspace.baseSha,
        initialHead: workspace.initialHead,
        headSha: head,
        statusPorcelainV2Digest: digest(status),
      },
      // Verification, push and already-applied work still have an observed
      // committed result. A new commit is not a completion prerequisite.
      commitSha: head,
      patch: patch.length === 0 ? null : { digest: digest(patch), sizeBytes: patch.length },
      checks: [],
      artifacts: [],
    };
  } catch (error) {
    if (error instanceof AgentTaskEvidenceInvariantError) throw error;
    // Never propagate Git output, native paths, config values or file bodies.
    return invalid("TASK_GIT_EVIDENCE_CAPTURE_FAILED");
  } finally {
    if (passiveDirectory !== undefined) await rm(passiveDirectory, { recursive: true, force: true });
  }
}

/** Copy only closed scalar settings; Git's config builtin does not execute them. */
async function passiveWorktreeConfiguration(worktree: string, gitDirectory: string, head: string): Promise<string> {
  const settings: Record<string, string> = { autocrlf: "false", eol: "native", filemode: "true", ignorecase: "false" };
  const values = text(await command(worktree, ["config", "--includes", "--null", "--get-regexp",
    "^core\\.(autocrlf|eol|filemode|ignorecase)$"], true, { gitDirectory }));
  for (const entry of values.split("\0").filter(Boolean)) {
    const separator = entry.indexOf("\n");
    const key = (separator < 0 ? entry : entry.slice(0, separator)).toLowerCase().slice(5);
    let value = separator < 0 ? "true" : entry.slice(separator + 1).trim().toLowerCase();
    if (key === "eol") {
      if (!["lf", "crlf", "native"].includes(value)) invalid();
    } else if (key in settings) {
      if (["true", "yes", "on", "1"].includes(value)) value = "true";
      else if (["false", "no", "off", "0", ""].includes(value)) value = "false";
      else if (key !== "autocrlf" || value !== "input") invalid();
    } else invalid();
    settings[key] = value;
  }
  return `[core]\nrepositoryformatversion = ${head.length === 64 ? 1 : 0}\nbare = false\n` +
    Object.entries(settings).map(([key, value]) => `${key} = ${value}\n`).join("") +
    (head.length === 64 ? "[extensions]\nobjectformat = sha256\n" : "");
}

/** Run bounded read commands with hardened Git settings, accepting exit one only when the caller expects a difference or absent match. */
function command(worktree: string, args: readonly string[], difference: boolean,
  view?: { gitDirectory: string; objects?: string }): Promise<Buffer> {
  return new Promise((resolveCommand, reject) => {
    execFile("git", [...hardenedGitArguments([
      "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false",
      "-c", "core.untrackedCache=false", "-c", "core.attributesFile=",
      // Resolve metadata relative to the already validated -C directory. Git for
      // Windows rejects a long absolute GIT_DIR even with core.longpaths enabled.
      "-C", worktree, `--git-dir=${view === undefined ? ".git" : relative(worktree, view.gitDirectory)}`, "--work-tree=.", ...args,
    ])], {
      // Resolve the executable from the trusted host directory, never an agent cwd.
      cwd: dirname(process.execPath), encoding: "buffer", windowsHide: true, shell: false,
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_CAPTURE_BYTES,
      env: { ...hardenedGitEnvironment(process.env), GIT_OPTIONAL_LOCKS: "0",
        ...(view?.objects === undefined ? {} : { GIT_OBJECT_DIRECTORY: view.objects }),
        GIT_NO_REPLACE_OBJECTS: "1", GIT_ATTR_NOSYSTEM: "1" },
    }, (error, stdout) => {
      if (error !== null && !(difference && error.code === 1)) {
        reject(new AgentTaskEvidenceInvariantError("TASK_GIT_EVIDENCE_CAPTURE_FAILED"));
      } else resolveCommand(stdout);
    });
  });
}

/** Admit only the closed scalar configuration used by standalone Task repositories; refuse active or unknown settings. */
function assertPassiveConfiguration(bytes: Buffer): void {
  const allowed: Readonly<Record<string, readonly string[]>> = {
    core: ["repositoryformatversion", "filemode", "bare", "logallrefupdates", "symlinks", "ignorecase", "autocrlf", "longpaths"],
    user: ["name", "email"], commit: ["gpgsign"], extensions: ["objectformat"],
  };
  let section = "";
  for (const raw of text(bytes).split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[([a-zA-Z]+)\]$/u.exec(line);
    if (header !== null) {
      section = header[1]!.toLowerCase();
      if (allowed[section] === undefined) invalid("TASK_GIT_EVIDENCE_UNSAFE_CONFIG");
      continue;
    }
    const setting = /^([a-zA-Z][a-zA-Z0-9]*)\s*=\s*(.*)$/u.exec(line);
    if (setting === null || !allowed[section]?.includes(setting[1]!.toLowerCase()) || line.endsWith("\\")) {
      invalid("TASK_GIT_EVIDENCE_UNSAFE_CONFIG");
    }
    if (section === "extensions" && setting[2] !== "sha256") invalid("TASK_GIT_EVIDENCE_UNSAFE_CONFIG");
  }
}

/** Extract untracked porcelain-v2 paths, skip rename companion records and reject unresolved index conflicts or excessive entries. */
function untrackedPaths(status: Buffer): readonly string[] {
  const records = text(status).split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.startsWith("u ")) invalid();
    if (record.startsWith("? ")) paths.push(record.slice(2));
    if (record.startsWith("2 ")) index += 1; // porcelain -z rename's original path
  }
  if (paths.length > MAX_UNTRACKED_FILES) invalid("TASK_GIT_EVIDENCE_BOUND_EXCEEDED");
  return paths.sort();
}

/** Require a slash-separated relative path and a regular worktree file, allowing tracked deletions when requested. */
async function assertWorktreePath(root: string, path: string, missingAllowed: boolean): Promise<void> {
  if (!path || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")) invalid();
  const candidate = resolve(root, ...path.split("/"));
  await assertPath(root, candidate, missingAllowed);
  const metadata = await lstat(candidate).catch((error: unknown) => {
    if (missingAllowed && missing(error)) return undefined;
    throw error;
  });
  if (metadata !== undefined && !metadata.isFile()) invalid();
}

/** Keep a candidate within its root and reject symlink components, optionally allowing an absent suffix. */
async function assertPath(root: string, candidate: string, missingAllowed = false): Promise<void> {
  if (!within(root, candidate)) invalid();
  let current = resolve(root);
  for (const part of relative(root, candidate).split(sep).filter(Boolean)) {
    current = join(current, part);
    const metadata = await lstat(current).catch((error: unknown) => {
      if (missingAllowed && missing(error)) return undefined;
      throw error;
    });
    if (metadata === undefined) return;
    if (metadata.isSymbolicLink()) invalid();
  }
}

/** Reject symlink ancestors before resolving a directory used for evidence capture. */
async function canonicalDirectory(path: string): Promise<string> {
  // Resolve native aliases only after rejecting links throughout the input path.
  for (let current = resolve(path); current !== dirname(current); current = dirname(current)) {
    const metadata = await lstat(current);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) invalid();
  }
  return realpath(path);
}

/** Enforce regular-file and byte bounds both before and after reading Git metadata. */
async function boundedFile(path: string, limit: number): Promise<Buffer> {
  const metadata = await lstat(path);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > limit) invalid();
  const bytes = await readFile(path);
  if (bytes.length > limit) invalid();
  return bytes;
}

/** Distinguish missing metadata from filesystem failures that must abort capture. */
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
}

/** Recognize only ENOENT as an absent path. */
function missing(error: unknown): boolean { return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"; }

/** Restrict fixed Task branch references to the supported local-ref spelling. */
function safeBranchRef(value: string): boolean {
  return /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,244}$/u.test(value) && !value.includes("..") &&
    value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

/** Check resolved lexical containment before inspecting filesystem components. */
function within(root: string, candidate: string): boolean {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Reject malformed UTF-8 in textual Git evidence rather than replacing bytes. */
function text(bytes: Buffer): string { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }

/** Bind observed status or residual patch bytes to a SHA-256 evidence reference. */
function digest(bytes: Buffer): string { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }

/** Return a stable evidence invariant failure without exposing Git output or workspace contents. */
function invalid(code = "TASK_GIT_EVIDENCE_WORKSPACE_MISMATCH"): never { throw new AgentTaskEvidenceInvariantError(code); }
