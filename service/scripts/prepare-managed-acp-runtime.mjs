/** Prepare pinned ACP dependencies and bundled MCP payloads, then stage and hash their installable runtime packs. */

import { createHash } from "node:crypto";
import { unchangedRuntimeManifest, runtimePreparationMatches, runtimePreparationReceipt } from "./runtime-preparation-cache.mjs";
import { execFileSync } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { managedRuntimeEntryPaths, stageManagedRuntimeEntries, verifyStagedManagerCatalog } from "./managed-runtime-entries.mjs";
import { stageAcpxProviderConnectionPatch } from "./patch-acpx-provider-connection.mjs";
import { stageAcpxNativeSteeringPatch } from "./patch-acpx-native-steering.mjs";
import { stageAcpxWorkspaceDirectoriesPatch } from "./patch-acpx-workspace-directories.mjs";
import { stageClaudePermissionWording } from "./patch-claude-permission-wording.mjs";
import { nativeRuntimeHookSources, stageNativeRuntimeHooks } from "./stage-native-runtime-hooks.mjs";

import {
  RUNTIME_PACK_SCHEMA_VERSION,
  buildRuntimePacks,
  excludedRuntimeDependency,
  runtimePackId,
  sha256File,
  validateRuntimePackManifest,
} from "./runtime-pack-format.mjs";

const serviceRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(serviceRoot, "..");
const runtimeSource = join(
  repositoryRoot,
  "integrations",
  "acp",
  "managed-runtime",
);
const runtimeHostSource = join(
  repositoryRoot,
  "integrations",
  "acp",
  "runtime-host",
);
const runtimeStage = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "resources",
  "agent-runtime",
);

const runtimePackageRoot = join(
  repositoryRoot,
  "app",
  "src-tauri",
  "resources",
  "agent-runtime-packs",
);
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  throw new Error("Managed ACP runtime preparation requires npm_execpath");
}

const dependencyStamp = join(
  runtimeSource,
  "node_modules",
  ".orchestra-managed-runtime-lock",
);
const lockDigest = createHash("sha256")
  .update(await readFile(join(runtimeSource, "package-lock.json")))
  .digest("hex");
const prepared =
  process.env.ORCHESTRA_STRICT_PACKAGE_BUILD !== "1" &&
  (await readable(join(runtimeSource, "node_modules", "acpx", "package.json"))) &&
  (await readFile(dependencyStamp, "utf8").catch(() => "")) === lockDigest;
if (!prepared) {
  execFileSync(
    process.execPath,
    [npmCli, "ci", "--omit=dev", "--ignore-scripts", "--prefer-offline"],
    { cwd: runtimeSource, stdio: "inherit" },
  );
  await writeFile(dependencyStamp, lockDigest, "utf8");
}

const bundledRoots = ["runtime-tools", "browser-runtime", "desktop-runtime"];
for (const [index, name] of bundledRoots.entries()) {
  const script = ["prepare-runtime-tools.mjs", "prepare-browser-runtime.mjs", "prepare-desktop-runtime.mjs"][index];
  execFileSync(process.execPath, [join(repositoryRoot, "app", "src-tauri", "scripts", script)], { cwd: repositoryRoot, stdio: "inherit" });
}
const sourceDigest = await managedRuntimeSourceDigest([
  join(runtimeSource, "package-lock.json"),
  ...managedRuntimeEntryPaths(runtimeSource),
  join(import.meta.dirname, "managed-runtime-entries.mjs"),
  join(import.meta.dirname, "patch-acpx-provider-connection.mjs"),
  join(import.meta.dirname, "patch-acpx-native-steering.mjs"),
  join(import.meta.dirname, "patch-acpx-workspace-directories.mjs"),
  join(import.meta.dirname, "patch-claude-permission-wording.mjs"),
  join(import.meta.dirname, "stage-native-runtime-hooks.mjs"),
  ...nativeRuntimeHookSources(repositoryRoot),
  runtimeHostSource,
  join(repositoryRoot, "app", "src-tauri", "mcp"),
  ...bundledRoots.map(name => join(repositoryRoot, "integrations", "acp", name, ".prepared")),
  join(import.meta.dirname, "runtime-pack-format.mjs"),
  join(import.meta.dirname, "runtime-preparation-cache.mjs"),
  join(import.meta.dirname, "prepare-managed-acp-runtime.mjs"),
]);
if (
  process.env.ORCHESTRA_STRICT_PACKAGE_BUILD !== "1" &&
  (await stagedRuntimeMatches(sourceDigest))
) {
  process.stdout.write(`${runtimeStage}\nmanaged ACP runtime unchanged\n`);
  process.exit(0);
}

const previousManifest = process.env.ORCHESTRA_STRICT_PACKAGE_BUILD === "1" ? undefined
  : await readFile(join(runtimeStage, "runtime-manifest.json"), "utf8").catch(() => undefined);
await rm(runtimeStage, { recursive: true, force: true });
await rm(runtimePackageRoot, { recursive: true, force: true });
await mkdir(runtimeStage, { recursive: true });
await cp(join(runtimeSource, "node_modules"), join(runtimeStage, "node_modules"), {
  recursive: true,
  verbatimSymlinks: false,
  // ADR-416: the installed Codex and Claude Code run; their bundled copies stay out of the pack.
  filter: (source) => source !== dependencyStamp &&
    !excludedRuntimeDependency(relative(runtimeSource, source)),
});
await cp(runtimeHostSource, join(runtimeStage, "orchestra-runtime-host"), {
  recursive: true,
  filter: sourceFilter,
});
await stageAcpxNativeSteeringPatch(runtimeStage);
await stageAcpxProviderConnectionPatch(runtimeStage);
await stageAcpxWorkspaceDirectoriesPatch(runtimeStage);
await stageClaudePermissionWording(runtimeStage);
await stageNativeRuntimeHooks(repositoryRoot, runtimeStage);
await stageManagedRuntimeEntries(runtimeSource, runtimeStage);
for (const name of bundledRoots) await cp(join(repositoryRoot, "integrations", "acp", name, ".prepared"), join(runtimeStage, name), { recursive: true });
await cp(join(repositoryRoot, "app", "src-tauri", "mcp"), join(runtimeStage, "managed-mcp"), { recursive: true });

// Verify executable imports and required controls before hashing and publishing a pack.
verifyStagedManagerCatalog(runtimeStage);
const files = await runtimeFiles(runtimeStage);
const packs = await buildRuntimePacks(runtimeStage, runtimePackageRoot, files);
const manifest = {
  schemaVersion: RUNTIME_PACK_SCHEMA_VERSION,
  sourceDigest,
  packages: {
    acpx: "0.13.1",
    codexAcp: "1.13.1",
    claudeAgentAcp: "0.81.2",
    openCode: "2.0.30",
  },
  packs,
  files,
};
const manifestBytes = unchangedRuntimeManifest(previousManifest, manifest);
await writeFile(join(runtimeStage, "runtime-manifest.json"), manifestBytes, "utf8");
await writeFile(
  join(runtimePackageRoot, "runtime-preparation.json"),
  `${JSON.stringify(runtimePreparationReceipt(sourceDigest, manifestBytes))}\n`,
  "utf8",
);
process.stdout.write(
  `${runtimeStage}\n${files.length} release-owned ACP runtime files\n`,
);

/** Exclude node_modules segments while copying maintained runtime-host source into the staged payload. */
function sourceFilter(source) {
  return !source.split(sep).includes("node_modules");
}

/** Check path accessibility for preparation-cache decisions, treating filesystem errors as a cache miss. */
async function readable(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Reuse staged output only when the source digest, compressed pack sizes/hashes and host entry check match. */
async function stagedRuntimeMatches(digest) {
  try {
    const manifestBytes = await readFile(join(runtimeStage, "runtime-manifest.json"), "utf8");
    const manifest = JSON.parse(manifestBytes);
    const receipt = await readFile(join(runtimePackageRoot, "runtime-preparation.json"), "utf8")
      .then(JSON.parse).catch(() => undefined);
    validateRuntimePackManifest(manifest, false);
    return (
      runtimePreparationMatches(digest, manifestBytes, receipt) &&
      (await Promise.all(manifest.packs.map(async (pack) => {
        const candidate = join(runtimePackageRoot, pack.fileName);
        const metadata = await stat(candidate);
        return metadata.isFile() && metadata.size === pack.sizeBytes &&
          (await sha256File(candidate)) === pack.sha256;
      }))).every(Boolean) &&
      (await readable(
        join(runtimeStage, "orchestra-runtime-host", "index.js"),
      ))
    );
  } catch {
    return false;
  }
}

/** Hash sorted repository-relative source names and full bytes with NUL separators for the preparation cache. */
async function managedRuntimeSourceDigest(sources) {
  const paths = [];
  for (const source of sources) {
    const metadata = await stat(source);
    if (metadata.isDirectory()) await visit(source, paths);
    else paths.push(source);
  }
  paths.sort((left, right) => left.localeCompare(right));
  const digest = createHash("sha256");
  for (const path of paths) {
    digest.update(relative(repositoryRoot, path).split(sep).join("/"), "utf8");
    digest.update("\0", "utf8");
    digest.update(await readFile(path));
    digest.update("\0", "utf8");
  }
  return digest.digest("hex");
}

/** Build the sorted per-file pack assignment, byte length and SHA-256 inventory from staged content. */
async function runtimeFiles(root) {
  const paths = [];
  await visit(root, paths);
  paths.sort((left, right) => left.localeCompare(right));
  const result = [];
  for (const path of paths) {
    const bytes = await readFile(path);
    const runtimePath = relative(root, path).split(sep).join("/");
    result.push({
      path: runtimePath,
      pack: runtimePackId(runtimePath),
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return result;
}

/** Collect files recursively in name order, following directory/file symlink targets used by dependency staging. */
async function visit(directory, paths) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const resolved = await stat(path);
      if (resolved.isDirectory()) await visit(path, paths);
      else if (resolved.isFile()) paths.push(path);
      continue;
    }
    if (entry.isDirectory()) await visit(path, paths);
    else if (entry.isFile()) paths.push(path);
  }
}
