/** Cache explicit development build preparation by input content and output metadata; installed startup and release builds do not use this cache. */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const STATE_SCHEMA = "orchestra.development-refresh.v1";
const DEVELOPMENT_NPM_CLI_ENVIRONMENT_VARIABLE =
  "ORCHESTRA_DEVELOPMENT_NPM_CLI";
const IGNORED_SOURCE_DIRECTORIES = new Set([
  ".git",
  ".prepared",
  ".sidecar-build",
  "dist",
  "node_modules",
  "__pycache__",
  "target",
]);
const PACK_NAMES = [
  "agent-core.pack.gz",
  "managed-mcp.pack.gz",
];
const SIDECAR_NAMES = [
  "orchestra-sidecar-x86_64-pc-windows-msvc.exe",
  "orchestra-preview-node-x86_64-pc-windows-msvc.exe",
  "orchestra-runner-x86_64-pc-windows-msvc.exe",
  "orchestra-agent-node-x86_64-pc-windows-msvc.exe",
];

/** Refresh runtime packs before native binaries, using separate development-only cache receipts and injected build commands. */
export async function refreshDevelopmentArtifacts({
  repositoryRoot = path.resolve(import.meta.dirname, ".."),
  force = false,
  runRuntimePreparation = defaultRuntimePreparation,
  runSidecarBuild = defaultSidecarBuild,
  rustToolchainIdentity = defaultRustToolchainIdentity,
  logger = (message) => process.stdout.write(`${message}\n`),
} = {}) {
  const stateRoot = path.join(repositoryRoot, "target", "development-refresh");
  const runtime = await refreshCachedStage({
    name: "runtime",
    repositoryRoot,
    statePath: path.join(stateRoot, "runtime.json"),
    inputPaths: runtimeInputPaths(repositoryRoot),
    captureOutputs: () => captureRuntimeOutputs(repositoryRoot),
    run: () => runRuntimePreparation(repositoryRoot),
    force,
  });
  logger(`Development runtime: ${runtime.refreshed ? "refreshed" : "unchanged"}.`);

  const sidecar = await refreshCachedStage({
    name: "sidecar",
    repositoryRoot,
    statePath: path.join(stateRoot, "sidecar.json"),
    inputPaths: sidecarInputPaths(repositoryRoot),
    digestValues: [process.version, process.execPath, rustToolchainIdentity()],
    captureOutputs: () => captureSidecarOutputs(repositoryRoot),
    run: () => runSidecarBuild(repositoryRoot),
    force,
  });
  logger(`Development native binaries: ${sidecar.refreshed ? "refreshed" : "unchanged"}.`);
  return { runtime, sidecar };
}

/**
 * A bounded inner-loop cache. The first/changed run delegates to the exact existing
 * preparation command; only an unchanged source tree with the same output metadata
 * may skip it. Package and release entry points do not consume this state.
 */
export async function refreshCachedStage({
  name,
  repositoryRoot,
  statePath,
  inputPaths,
  digestValues = [],
  captureOutputs,
  run,
  force = false,
}) {
  const inputDigest = await digestInputs(repositoryRoot, inputPaths, digestValues);
  const previous = await readState(statePath);
  const outputs = await captureOutputs();
  if (
    !force &&
    outputs !== null &&
    previous?.schemaVersion === STATE_SCHEMA &&
    previous?.stage === name &&
    previous?.inputDigest === inputDigest &&
    JSON.stringify(previous.outputs) === JSON.stringify(outputs)
  ) {
    return { refreshed: false, inputDigest };
  }

  await run();
  const completedDigest = await digestInputs(
    repositoryRoot,
    inputPaths,
    digestValues,
  );
  if (completedDigest !== inputDigest) {
    throw new Error(`DEVELOPMENT_REFRESH_INPUT_CHANGED:${name}`);
  }
  const completedOutputs = await captureOutputs();
  if (completedOutputs === null) {
    throw new Error(`DEVELOPMENT_REFRESH_OUTPUT_MISSING:${name}`);
  }
  await writeState(statePath, {
    schemaVersion: STATE_SCHEMA,
    stage: name,
    inputDigest,
    outputs: completedOutputs,
  });
  return { refreshed: true, inputDigest };
}

/** Hash sorted repository-relative input names and bytes plus toolchain values; reject lexical paths outside the repository. */
export async function digestInputs(repositoryRoot, inputPaths, values = []) {
  const files = [];
  for (const candidate of inputPaths) await collectFiles(candidate, files);
  files.sort((left, right) => left.localeCompare(right));
  const digest = createHash("sha256");
  for (const file of files) {
    const relative = path.relative(repositoryRoot, file).split(path.sep).join("/");
    if (relative.startsWith("../") || path.isAbsolute(relative)) {
      throw new Error("DEVELOPMENT_REFRESH_INPUT_OUTSIDE_REPOSITORY");
    }
    digest.update(relative, "utf8");
    digest.update("\0", "utf8");
    digest.update(await readFile(file));
    digest.update("\0", "utf8");
  }
  for (const value of values) {
    digest.update(String(value), "utf8");
    digest.update("\0", "utf8");
  }
  return digest.digest("hex");
}

/** Resolve an absolute npm-cli.js entry for direct Node execution without Windows command-shell quoting. */
export function developmentNpmInvocation(
  environment = process.env,
  nodeExecutable = process.execPath,
) {
  const npmCli = environment[DEVELOPMENT_NPM_CLI_ENVIRONMENT_VARIABLE]?.trim()
    || environment.npm_execpath?.trim();
  if (
    !npmCli ||
    !path.isAbsolute(npmCli) ||
    path.basename(npmCli).toLowerCase() !== "npm-cli.js"
  ) {
    throw new Error("DEVELOPMENT_REFRESH_NPM_CLI_UNAVAILABLE");
  }
  return {
    executable: nodeExecutable,
    arguments: [npmCli],
  };
}

/** Collect selected build inputs recursively, skipping dependency and build-output directories by name. */
async function collectFiles(candidate, files) {
  const metadata = await stat(candidate);
  if (metadata.isFile()) {
    // Local Python probes create bytecode beside maintained launchers; those are never build inputs.
    if (/\.py[co]$/iu.test(candidate)) return;
    files.push(path.resolve(candidate));
    return;
  }
  if (!metadata.isDirectory()) return;
  const entries = await readdir(candidate, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (entry.isDirectory() && IGNORED_SOURCE_DIRECTORIES.has(entry.name)) continue;
    await collectFiles(path.join(candidate, entry.name), files);
  }
}

/** List runtime sources and preparation scripts whose content invalidates the development runtime cache. */
export function runtimeInputPaths(repositoryRoot) {
  return [
    path.join(repositoryRoot, "integrations", "acp", "managed-runtime"),
    path.join(repositoryRoot, "integrations", "acp", "runtime-host"),
    ...["runtime-tools", "browser-runtime", "desktop-runtime"].map(name => path.join(repositoryRoot, "integrations", "acp", name)),
    path.join(repositoryRoot, "app", "src-tauri", "mcp"),
    // ADR-366: the design render page the browser runtime carries, and the Design mode sources it draws with.
    ...["design-render.html", "vite.design-render.config.ts", "src/design-render", "src/ui/DesignCanvas.tsx", "src/ui/design-catalog.tsx",
      "src/ui/design-canvas.css", "src/ui/design-dnd.css", "src/core/project-designs.ts"].map(name => path.join(repositoryRoot, "app", ...name.split("/"))),
    path.join(repositoryRoot, "app", "src-tauri", "scripts", "managed-command-process.mjs"),
    path.join(repositoryRoot, "app", "src-tauri", "scripts", "managed-command-entry.mjs"),
    ...["prepare-runtime-tools.mjs", "prepare-browser-runtime.mjs", "prepare-desktop-runtime.mjs", "create-python-console-launcher.py"].map(name => path.join(repositoryRoot, "app", "src-tauri", "scripts", name)),
    path.join(repositoryRoot, "scripts", "development-dependency-cache.mjs"),
    path.join(repositoryRoot, "service", "scripts", "prepare-managed-acp-runtime.mjs"),
    path.join(repositoryRoot, "service", "scripts", "managed-runtime-entries.mjs"),
    path.join(repositoryRoot, "service", "scripts", "patch-acpx-provider-connection.mjs"),
    path.join(repositoryRoot, "service", "scripts", "stage-native-runtime-hooks.mjs"),
    path.join(repositoryRoot, "service", "scripts", "runtime-preparation-cache.mjs"),
    path.join(repositoryRoot, "service", "scripts", "runtime-pack-format.mjs"),
  ];
}

/** List lockfiles, runner, schemas and service inputs that invalidate native sidecar build reuse. */
export function sidecarInputPaths(repositoryRoot) {
  return [
    path.join(repositoryRoot, "Cargo.lock"),
    path.join(repositoryRoot, "Cargo.toml"),
    path.join(repositoryRoot, "package-lock.json"),
    path.join(repositoryRoot, "runner", "Cargo.toml"),
    path.join(repositoryRoot, "runner", "src"),
    path.join(repositoryRoot, "schemas", "package.json"),
    path.join(repositoryRoot, "schemas", "wire"),
    path.join(repositoryRoot, "service", "package.json"),
    path.join(repositoryRoot, "service", "tsconfig.json"),
    path.join(repositoryRoot, "service", "scripts", "build-sidecar-sea.mjs"),
    path.join(repositoryRoot, "app", "src-tauri", "scripts", "sidecar-packaging.mjs"),
    path.join(repositoryRoot, "app", "src-tauri", "scripts", "prepare-sidecar-node.ps1"),
    path.join(repositoryRoot, "service", "src"),
  ];
}

/** Require the expected runtime manifest and pack names, then capture output metadata and check declared pack sizes. */
async function captureRuntimeOutputs(repositoryRoot) {
  try {
    const runtimeStage = path.join(
      repositoryRoot,
      "app",
      "src-tauri",
      "resources",
      "agent-runtime",
    );
    const manifestPath = path.join(runtimeStage, "runtime-manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (
      manifest?.schemaVersion !== "orchestra.acp-runtime.v4" ||
      !Array.isArray(manifest.packs) ||
      manifest.packs.length !== PACK_NAMES.length
    ) return null;
    const manifestPacks = [...manifest.packs]
      .sort((left, right) => left.fileName.localeCompare(right.fileName));
    if (JSON.stringify(manifestPacks.map(({ fileName }) => fileName)) !== JSON.stringify(PACK_NAMES)) {
      return null;
    }
    const paths = [
      path.join(
        repositoryRoot,
        "integrations",
        "acp",
        "managed-runtime",
        "node_modules",
        ".orchestra-managed-runtime-lock",
      ),
      path.join(
        repositoryRoot,
        "integrations",
        "acp",
        "managed-runtime",
        "node_modules",
        "acpx",
        "package.json",
      ),
      path.join(
        repositoryRoot,
        "integrations",
        "acp",
        "managed-runtime",
        "node_modules",
        "@modelcontextprotocol",
        "sdk",
        "dist",
        "esm",
        "client",
        "index.js",
      ),
      manifestPath,
      path.join(runtimeStage, "orchestra-runtime-host", "index.js"),
      ...manifestPacks.map(({ fileName }) => path.join(
        repositoryRoot,
        "app",
        "src-tauri",
        "resources",
        "agent-runtime-packs",
        fileName,
      )),
    ];
    const outputs = await outputMetadata(repositoryRoot, paths);
    for (const pack of manifestPacks) {
      const relative = path.relative(
        repositoryRoot,
        path.join(
          repositoryRoot,
          "app",
          "src-tauri",
          "resources",
          "agent-runtime-packs",
          pack.fileName,
        ),
      ).split(path.sep).join("/");
      if (outputs.find(({ path: outputPath }) => outputPath === relative)?.size !== pack.sizeBytes) {
        return null;
      }
    }
    return outputs;
  } catch {
    return null;
  }
}

/** Capture required native binaries and development trust placeholders; missing outputs invalidate reuse. */
async function captureSidecarOutputs(repositoryRoot) {
  try {
    const binaries = await outputMetadata(
      repositoryRoot,
      SIDECAR_NAMES.map((name) => path.join(
        repositoryRoot,
        "app",
        "src-tauri",
        "binaries",
        name,
      )),
    );
    const releaseTrustRoot = path.join(
      repositoryRoot,
      "app",
      "src-tauri",
      "resources",
      "release-trust",
    );
    const trustResources = await outputMetadata(
      repositoryRoot,
      [
        "installed-payload-manifest.json",
        "installed-payload-manifest.json.p7",
        "trusted-time-recovery.json",
        "trusted-time-recovery.json.p7",
      ].map((name) => path.join(releaseTrustRoot, name)),
      true,
    );
    return [...binaries, ...trustResources]
      .sort((left, right) => left.path.localeCompare(right.path));
  } catch {
    return null;
  }
}

/** Describe output files by relative path, size and millisecond mtime; this cache check does not hash their contents. */
async function outputMetadata(repositoryRoot, paths, allowEmpty = false) {
  const outputs = [];
  for (const candidate of paths) {
    const metadata = await stat(candidate);
    if (!metadata.isFile() || (!allowEmpty && metadata.size <= 0)) {
      throw new Error("DEVELOPMENT_REFRESH_OUTPUT_INVALID");
    }
    outputs.push({
      path: path.relative(repositoryRoot, candidate).split(path.sep).join("/"),
      size: metadata.size,
      modifiedMilliseconds: Math.trunc(metadata.mtimeMs),
    });
  }
  return outputs.sort((left, right) => left.path.localeCompare(right.path));
}

/** Treat missing or unreadable cache receipts as a cache miss. */
async function readState(statePath) {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch {
    return null;
  }
}

/** Write a temporary receipt, remove the prior destination and rename into place; an interruption may leave a cache miss. */
async function writeState(statePath, state) {
  await mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rm(statePath, { force: true });
  await rename(temporary, statePath);
}

/** Invoke the service’s existing runtime preparation command through the resolved npm JavaScript CLI. */
function defaultRuntimePreparation(repositoryRoot) {
  const npm = developmentNpmInvocation();
  execFileSync(
    npm.executable,
    [
      ...npm.arguments,
      "run",
      "prepare:acp-runtime",
      "--workspace",
      "@orchestra/service",
    ],
    { cwd: repositoryRoot, env: process.env, stdio: "inherit" },
  );
}

/** Run the existing SEA/native sidecar build with the current Node executable. */
function defaultSidecarBuild(repositoryRoot) {
  execFileSync(
    process.execPath,
    [path.join(repositoryRoot, "service", "scripts", "build-sidecar-sea.mjs")],
    { cwd: repositoryRoot, env: process.env, stdio: "inherit" },
  );
}

/** Include the active Windows Rust toolchain version and host details in the sidecar cache key. */
function defaultRustToolchainIdentity() {
  return execFileSync("rustc.exe", ["--version", "--verbose"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

/** Accept only the optional force flag and refresh development artifacts without launching the app. */
async function main() {
  const options = new Set(process.argv.slice(2));
  for (const option of options) {
    if (option !== "--force") throw new Error(`Unknown option: ${option}`);
  }
  await refreshDevelopmentArtifacts({ force: options.has("--force") });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
