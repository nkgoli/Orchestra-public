/** FR-RUNTIME-003/008, NFR-SEC-001: preserve the host's exact, separately typed
 * read/write directory grants through pinned ACPX session creation and recovery.
 * This overlay changes neither permissions nor cwd; it patches staged bytes only. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const CLIENT_FILE = "live-checkpoint-BSIrfgVo.js";
// Exact ACPX 0.13.1 after the native-steering and provider-connection overlays.
const RUNTIME_HASH = "6ce3d3433b906ebc06dba85abde97ee7e349282e17f6a00e14aef939291a9bd8";
const CLIENT_HASH = "d1de21651c994852ed01cab6e29a14e2710affc134a7d25cc2565cd2f4132c5f";
const runtimeChanges = [[
  "\tcreateClient(options) {\n\t\treturn this.deps.clientFactory?.(options) ?? new AcpClient(options);\n\t}",
  `\tcreateClient(options) {
\t\tconst grant = this.options.orchestraWorkspaceDirectories;
\t\t// ACP roots have no access tag. Never make a readable-only root writable.
\t\tconst directories = grant?.workspaceAccess === "readWrite" ? grant.writable
\t\t\t: grant?.workspaceAccess === "readOnly" ? grant.readable : [];
\t\tif (grant !== undefined && (!Array.isArray(directories) || directories.some((directory) => typeof directory !== "string"))) throw new Error("ACPX_WORKSPACE_GRANT_INVALID");
\t\tconst scoped = grant === undefined ? options : { ...options, additionalDirectories: [...directories] };
\t\treturn this.deps.clientFactory?.(scoped) ?? new AcpClient(scoped);
\t}`,
]];
const clientChanges = [
  ["\t\t\t\tcwd: sessionCwd,\n\t\t\t\tmcpServers: this.options.mcpServers ?? [],",
    "\t\t\t\tcwd: sessionCwd,\n\t\t\t\t...(this.options.additionalDirectories === undefined ? {} : { additionalDirectories: [...this.options.additionalDirectories] }),\n\t\t\t\tmcpServers: this.options.mcpServers ?? [],"],
  ["\t\t\t\tcwd: sessionCwd,\n\t\t\t\tmcpServers: this.options.mcpServers ?? []\n\t\t\t}));",
    "\t\t\t\tcwd: sessionCwd,\n\t\t\t\t...(this.options.additionalDirectories === undefined ? {} : { additionalDirectories: [...this.options.additionalDirectories] }),\n\t\t\t\tmcpServers: this.options.mcpServers ?? []\n\t\t\t}));"],
  ["\t\t\tcwd: sessionCwd,\n\t\t\tmcpServers: this.options.mcpServers ?? []\n\t\t}));",
    "\t\t\tcwd: sessionCwd,\n\t\t\t...(this.options.additionalDirectories === undefined ? {} : { additionalDirectories: [...this.options.additionalDirectories] }),\n\t\t\tmcpServers: this.options.mcpServers ?? []\n\t\t}));"],
];

/** Reverse only a complete previous overlay, then verify every input byte.
 * A partial patch, extra anchor or any dependency drift fails closed. */
function patch(source, expectedHash, changes) {
  let original = source;
  let patched = 0;
  for (const [before, after] of changes) {
    if (original.includes(after)) {
      if (original.split(after).length !== 2) throw new Error("ACPX_WORKSPACE_PATCH_SOURCE_MISMATCH");
      original = original.replace(after, before);
      patched++;
    }
  }
  if (patched !== 0 && patched !== changes.length || createHash("sha256").update(original).digest("hex") !== expectedHash) {
    throw new Error("ACPX_WORKSPACE_PATCH_SOURCE_MISMATCH");
  }
  for (const [before, after] of changes) {
    if (original.split(before).length !== 2) throw new Error("ACPX_WORKSPACE_PATCH_SOURCE_MISMATCH");
    original = original.replace(before, after);
  }
  return original;
}

/** Run after the existing native-steering and provider-connection overlays. */
export function patchAcpxWorkspaceDirectories({ runtimeSource, clientSource }, version) {
  if (version !== "0.13.1") throw new Error("ACPX_WORKSPACE_PATCH_VERSION_UNSUPPORTED");
  if (runtimeSource.includes("const grant = this.options.orchestraWorkspaceDirectories;") !==
      clientSource.includes("additionalDirectories: [...this.options.additionalDirectories]")) {
    throw new Error("ACPX_WORKSPACE_PATCH_SOURCE_MISMATCH");
  }
  return {
    runtimeSource: patch(runtimeSource, RUNTIME_HASH, runtimeChanges),
    clientSource: patch(clientSource, CLIENT_HASH, clientChanges),
  };
}

/** Preparation covers the resulting files with its managed runtime manifest. */
export async function stageAcpxWorkspaceDirectoriesPatch(runtimeRoot) {
  const packageRoot = join(runtimeRoot, "node_modules", "acpx");
  const { version } = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  const runtimePath = join(packageRoot, "dist", "runtime.js");
  const clientPath = join(packageRoot, "dist", CLIENT_FILE);
  const patched = patchAcpxWorkspaceDirectories({
    runtimeSource: await readFile(runtimePath, "utf8"),
    clientSource: await readFile(clientPath, "utf8"),
  }, version);
  await writeFile(runtimePath, patched.runtimeSource, "utf8");
  await writeFile(clientPath, patched.clientSource, "utf8");
}
