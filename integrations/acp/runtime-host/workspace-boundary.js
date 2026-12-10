/** Check structured file-tool paths and recognizable directory overrides against admitted roots. This guard complements the provider or OS sandbox; it cannot constrain arbitrary program behavior. */
import path from "node:path";
import { realpath } from "node:fs/promises";

const FILE_TOOLS = new Set([
  "bash",
  "shell",
  "powershell",
  "read",
  "write",
  "edit",
  "multiedit",
  "glob",
  "grep",
  "list",
  "apply_patch",
]);
const PATH_ARGUMENTS = ["cwd", "workdir", "directory", "path", "filePath"];

/** Directory admission for structured tool arguments; not an OS process sandbox. */
export function createWorkspaceBoundary(
  cwd,
  additionalDirectories = [],
  readableDirectories = [],
  workspaceAccess = "readWrite",
) {
  if (
    !path.isAbsolute(cwd) ||
    !Array.isArray(additionalDirectories) ||
    additionalDirectories.length > 8 ||
    !Array.isArray(readableDirectories) ||
    readableDirectories.length > 8 ||
    [...additionalDirectories, ...readableDirectories].some(
      (value) =>
        typeof value !== "string" ||
        !path.isAbsolute(value) ||
        /[\0*?]/u.test(value),
    )
  ) {
    throw new Error("ACP_RUNTIME_WORKSPACE_ROOT_INVALID");
  }
  const roots = [cwd, ...additionalDirectories].map((value) =>
    path.resolve(value),
  );
  const readRoots = [
    ...roots,
    ...readableDirectories.map((value) => path.resolve(value)),
  ];
  /** Refuse out-of-scope directory use with guidance to retain the assigned checkout. */
  const denied = () => {
    throw workspaceError("ACP_RUNTIME_WORKSPACE_OUTSIDE_SCOPE", "Use the assigned Task workspace or its explicitly admitted project repository.");
  };
  /** Require both lexical containment and canonical containment, including existing parents of newly created files. */
  const check = async (value, allowed) => {
    if (typeof value !== "string" || !value || value.includes("\0")) denied();
    const target = path.resolve(cwd, value);
    // A workspace-relative Output mount may resolve into an admitted read root.
    if (!allowed.some((root) => within(root, target))) denied();
    // Resolve links, including the existing parent of a not-yet-created file.
    const actual = await canonicalLocation(target);
    const actualRoots = await Promise.all(allowed.map(canonicalLocation));
    if (!actualRoots.some((root) => within(root, actual))) denied();
  };
  return async (tool, args = {}) => {
    if (!FILE_TOOLS.has(tool)) return;
    // A native tool can run without an ACP permission request. Enforce the
    // session's access here as well; arbitrary shell commands cannot be proved
    // read-only by inspecting their arguments.
    if (workspaceAccess !== "readWrite" && !["read", "glob", "grep", "list"].includes(tool)) {
      throw workspaceError("ACP_RUNTIME_WORKSPACE_READ_ONLY", "This session may read the workspace but may not edit files or execute commands.");
    }
    const allowed = ["read", "glob", "grep", "list"].includes(tool)
      ? readRoots
      : roots;
    for (const key of PATH_ARGUMENTS)
      if (args[key] !== undefined) await check(args[key], allowed);
    if (Array.isArray(args.edits))
      for (const edit of args.edits) {
        if (edit?.filePath !== undefined) await check(edit.filePath, allowed);
      }
    if (typeof args.patchText === "string")
      for (const match of args.patchText.matchAll(
        /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu,
      ))
        await check(match[1], allowed);
    if (typeof args.command === "string") {
      // Catch explicit directory overrides even when a shell tool keeps cwd inside.
      // General program behavior still requires the provider/OS sandbox.
      const switches =
        /(?:\b(?:Set-Location|Push-Location|cd|chdir)\s+(?:(?:-LiteralPath|-Path)\s+)?|\bgit\s+-C\s+|--(?:git-dir|work-tree)(?:=|\s+))(?<target>"[^"\r\n]*"|'[^'\r\n]*'|[^\s;|&]+)/giu;
      for (const match of args.command.matchAll(switches)) {
        const raw = match.groups.target;
        const target = /^["']/u.test(raw) ? raw.slice(1, -1) : raw;
        // Dynamic directory switches are ambiguous; use a concrete tool cwd instead.
        if (/[$`]/u.test(target)) denied();
        await check(target, allowed);
      }
    }
  };
}

function workspaceError(code, message) {
  return Object.assign(new Error(code + ": " + message), { code });
}

/** Test path containment by relative segments rather than a vulnerable string-prefix comparison. */
function within(root, target) {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** Resolve links in existing ancestors while preserving the suffix of a not-yet-created path. */
async function canonicalLocation(location) {
  try {
    return await realpath(location);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    const parent = path.dirname(location);
    if (parent === location) throw error;
    return path.join(await canonicalLocation(parent), path.basename(location));
  }
}
