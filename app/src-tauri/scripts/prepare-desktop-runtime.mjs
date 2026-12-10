/**
 * Prepare embedded Python and the hash-pinned Windows-MCP wheels at build time.
 * desktop-runtime.lock.json owns versions; the installed manifest owns packaged integrity.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  cp,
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

import { developmentDependencyCache } from "../../../scripts/development-dependency-cache.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const sourceRoot = path.join(repositoryRoot, "integrations", "acp", "desktop-runtime");
const preparedRoot = path.join(sourceRoot, ".prepared");
const lockPath = path.join(sourceRoot, "desktop-runtime.lock.json");
const cacheRoot = developmentDependencyCache(
  "desktop-runtime",
  path.join(repositoryRoot, "target", "p10-desktop-runtime"),
);
const workRoot = path.join(cacheRoot, "work");
const authenticationSource = path.join(repositoryRoot, "integrations", "acp", "mcp-security", "orchestra_mcp_auth.py");
const lock = parseLock(await readFile(lockPath, "utf8"));
const sourceDigest = await digestSources([
  authenticationSource,
  lockPath,
  path.join(sourceRoot, "launchers", "windows_mcp.py"),
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  new URL(import.meta.url),
]);

// Reuse verified build output; strict package builds must never repair or download it.
if (await preparedRuntimeMatches(sourceDigest)) {
  process.stdout.write(`${preparedRoot}\ndesktop runtime unchanged\n`);
  process.exit(0);
}
if (process.env.ORCHESTRA_STRICT_PACKAGE_BUILD === "1") {
  throw new Error("DESKTOP_RUNTIME_PREPARED_BUNDLE_REQUIRED");
}

await rm(workRoot, { recursive: true, force: true });
await rm(preparedRoot, { recursive: true, force: true });
await mkdir(workRoot, { recursive: true });
await mkdir(preparedRoot, { recursive: true });

// Bootstrap only from pinned archives, then install the exact locked artifacts offline.
const pythonArchive = await cachedDownload(lock.bootstrap.python);
const pipArchive = await cachedDownload(lock.bootstrap.pip);
const pythonRoot = path.join(preparedRoot, "python");
await mkdir(pythonRoot, { recursive: true });
extractArchive(pythonArchive, pythonRoot);
await enableEmbeddedSitePackages(pythonRoot);

const pythonSite = path.join(pythonRoot, "Lib", "site-packages");
await mkdir(pythonSite, { recursive: true });
extractArchive(pipArchive, pythonSite);
const pythonExecutable = path.join(pythonRoot, "python.exe");

const artifactRoot = path.join(cacheRoot, "artifacts", "windows-mcp");
const expectedArtifacts = [...lock.artifacts, lock.windowsMcp.artifact];
if (!(await artifactsMatch(artifactRoot, expectedArtifacts))) {
  await rm(artifactRoot, { recursive: true, force: true });
  await mkdir(artifactRoot, { recursive: true });
  await cp(await cachedDownload(lock.windowsMcp.artifact), path.join(
    artifactRoot,
    lock.windowsMcp.artifact.filename,
  ));
  runPython(pythonExecutable, [
    "-m",
    "pip",
    "download",
    "--disable-pip-version-check",
    "--no-deps",
    "--only-binary=:all:",
    "--dest",
    artifactRoot,
    ...lock.requirements,
  ]);
  if (!(await artifactsMatch(artifactRoot, expectedArtifacts))) {
    throw new Error("DESKTOP_RUNTIME_ARTIFACT_LOCK_MISMATCH");
  }
}

const siteTarget = path.join(preparedRoot, "windows-mcp-site");
await mkdir(siteTarget, { recursive: true });
const wheels = expectedArtifacts
  .map(({ filename }) => path.join(artifactRoot, filename));
runPython(pythonExecutable, [
  "-m",
  "pip",
  "install",
  "--disable-pip-version-check",
  "--no-deps",
  "--no-index",
  "--no-compile",
  "--target",
  siteTarget,
  ...wheels,
]);
await removeGeneratedInstallArtifacts(siteTarget);
const metadata = await readFile(
  path.join(siteTarget, "windows_mcp-0.8.5.dist-info", "METADATA"),
  "utf8",
);
if (!metadata.split(/\r?\n/u).includes("Version: 0.8.5")) {
  throw new Error("DESKTOP_RUNTIME_UPSTREAM_IDENTITY_MISMATCH");
}

await cp(path.join(sourceRoot, "launchers"), path.join(preparedRoot, "launchers"), {
  recursive: true,
  // Incidental bytecode from local probes is not a maintained launcher or a runtime dependency.
  filter: source => path.basename(source) !== "__pycache__" && !/\.py[co]$/iu.test(source),
});
await cp(
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(preparedRoot, "THIRD_PARTY_NOTICES.md"),
);
await cp(lockPath, path.join(preparedRoot, "desktop-runtime.lock.json"));
await writeFile(
  path.join(preparedRoot, "prepared-desktop-runtime.json"),
  `${JSON.stringify({
    schemaVersion: "orchestra.prepared-desktop-runtime.v1",
    sourceDigest,
    target: lock.target,
    windowsMcp: lock.windowsMcp.version,
  })}\n`,
  "utf8",
);

await cp(authenticationSource, path.join(preparedRoot, "launchers", "orchestra_mcp_auth.py"));

// Bind the prepared payload to relative paths and hashes for the native installer.
const installedManifestPath = path.join(
  preparedRoot,
  "installed-desktop-runtime.json",
);
const files = await manifestFiles(preparedRoot, installedManifestPath);
await writeFile(
  installedManifestPath,
  `${JSON.stringify({
    schemaVersion: "orchestra.installed-desktop-runtime.v1",
    target: lock.target,
    server: {
      name: "desktop",
      version: lock.windowsMcp.version,
      commit: lock.windowsMcp.commit,
      transport: "streamable-http",
      pythonCommand: "desktop-runtime/python/python.exe",
      launcher: "desktop-runtime/launchers/windows_mcp.py",

    },
    files,
  })}\n`,
  "utf8",
);
if (!(await preparedRuntimeMatches(sourceDigest))) {
  throw new Error("DESKTOP_RUNTIME_PREPARED_BUNDLE_INVALID");
}
process.stdout.write(
  `${preparedRoot}\n${files.length} release-owned desktop-runtime files\n`,
);

/** Reject unqualified versions and incomplete artifact identities before preparing the bundle. */
function parseLock(serialized) {
  const value = JSON.parse(serialized);
  if (
    value?.schemaVersion !== "orchestra.desktop-runtime-lock.v1" ||
    value?.target !== "win32-x64-cp313" ||
    value?.bootstrap?.python?.version !== "3.13.17" ||
    value?.bootstrap?.pip?.version !== "26.2.2" ||
    value?.windowsMcp?.version !== "0.8.5" ||
    value?.windowsMcp?.tag !== "v0.8.5" ||
    !/^[0-9a-f]{40}$/.test(value?.windowsMcp?.commit ?? "") ||
    value?.windowsMcp?.license !== "MIT"
  ) {
    throw new Error("DESKTOP_RUNTIME_LOCK_INVALID");
  }
  for (const bootstrap of Object.values(value.bootstrap)) validateArtifact(bootstrap);
  validateArtifact(value.windowsMcp.artifact);
  if (
    !Array.isArray(value.requirements) ||
    value.requirements.length === 0 ||
    !value.requirements.every((item) => /^[A-Za-z0-9_.-]+==[^\s=]+$/u.test(item)) ||
    !Array.isArray(value.artifacts) ||
    value.artifacts.length !== value.requirements.length ||
    value.artifacts.some(({ filename }) => filename === value.windowsMcp.artifact.filename)
  ) throw new Error("DESKTOP_RUNTIME_LOCK_INVALID");
  for (const artifact of value.artifacts) validateArtifact(artifact);
  return value;
}

/** Require a safe cache filename and a pinned size/hash; downloads may use HTTPS only. */
function validateArtifact(value) {
  if (
    typeof value?.filename !== "string" ||
    !/^[A-Za-z0-9_.+-]+(?:\.whl|\.tar\.gz|\.tgz|\.zip)$/u.test(value.filename) ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes <= 0 ||
    !/^[0-9a-f]{64}$/u.test(value.sha256)
  ) throw new Error("DESKTOP_RUNTIME_LOCK_INVALID");
  if (value.url !== undefined && !/^https:\/\//u.test(value.url)) {
    throw new Error("DESKTOP_RUNTIME_LOCK_INVALID");
  }
}

/** Reuse verified bytes, or verify a partial download before promoting it into the cache. */
async function cachedDownload(artifact) {
  const cachePath = path.join(cacheRoot, "downloads", artifact.filename);
  if (await artifactMatches(cachePath, artifact)) return cachePath;
  await mkdir(path.dirname(cachePath), { recursive: true });
  const temporaryPath = `${cachePath}.partial`;
  await rm(temporaryPath, { force: true });
  const response = await fetch(artifact.url, {
    headers: { "user-agent": "Orchestra-desktop-runtime-build/1" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`DESKTOP_RUNTIME_DOWNLOAD_FAILED:${response.status}`);
  }
  await writeFile(temporaryPath, Buffer.from(await response.arrayBuffer()));
  if (!(await artifactMatches(temporaryPath, artifact))) {
    await rm(temporaryPath, { force: true });
    throw new Error("DESKTOP_RUNTIME_BOOTSTRAP_INTEGRITY_FAILED");
  }
  await rename(temporaryPath, cachePath);
  return cachePath;
}

/** Check size and SHA-256; missing or unreadable cache entries require preparation again. */
async function artifactMatches(filePath, expected) {
  try {
    const metadata = await stat(filePath);
    if (metadata.size !== expected.sizeBytes) return false;
    const bytes = await readFile(filePath);
    return createHash("sha256").update(bytes).digest("hex") === expected.sha256;
  } catch {
    return false;
  }
}

/** Require exactly the locked filenames and bytes, including rejection of stale extra artifacts. */
async function artifactsMatch(directory, expected) {
  try {
    const names = (await readdir(directory)).sort();
    const expectedNames = expected.map(({ filename }) => filename).sort();
    if (JSON.stringify(names) !== JSON.stringify(expectedNames)) return false;
    for (const artifact of expected) {
      if (!(await artifactMatches(path.join(directory, artifact.filename), artifact))) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Extract a verified archive with the Windows system tool, independent of user PATH. */
function extractArchive(archive, destination) {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("DESKTOP_RUNTIME_WINDOWS_ROOT_MISSING");
  execFileSync(path.join(systemRoot, "System32", "tar.exe"), [
    "-xf",
    archive,
    "-C",
    destination,
  ], { stdio: "inherit" });
}

/** Enable the private site-packages directory in the embedded Python path configuration. */
async function enableEmbeddedSitePackages(pythonRoot) {
  const pthName = (await readdir(pythonRoot)).find((name) => /^python\d+\._pth$/u.test(name));
  if (!pthName) throw new Error("DESKTOP_RUNTIME_PYTHON_PTH_MISSING");
  const pthPath = path.join(pythonRoot, pthName);
  const current = await readFile(pthPath, "utf8");
  const lines = current.split(/\r?\n/u).filter(Boolean);
  const next = lines
    .filter((line) => line !== "#import site" && line !== "import site")
    .concat(["Lib\\site-packages", "import site", ""])
    .join("\r\n");
  await writeFile(pthPath, next, "utf8");
}

/** Run build-time Python with a bounded environment and deterministic installation metadata. */
function runPython(executable, arguments_) {
  execFileSync(executable, arguments_, {
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SystemRoot ?? process.env.WINDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TEMP,
      PIP_CACHE_DIR: path.join(cacheRoot, "pip-cache"),
      PIP_DISABLE_PIP_VERSION_CHECK: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
      PYTHONUTF8: "1",
      SOURCE_DATE_EPOCH: "315532800",
    },
    stdio: "inherit",
  });
}

/** Remove machine-specific install output and canonicalize wheel records for reproducible packs. */
async function removeGeneratedInstallArtifacts(root) {
  const paths = [];
  await visit(root, paths, true);
  for (const candidate of paths.sort((left, right) => right.length - left.length)) {
    const name = path.basename(candidate).toLowerCase();
    if (
      name === "direct_url.json" ||
      name === "__pycache__" ||
      name.endsWith(".pyc")
    ) await rm(candidate, { recursive: true, force: true });
    if (name === "record") {
      const canonical = (await readFile(candidate, "utf8"))
        .split(/\r?\n/u)
        .filter((line) =>
          line.length > 0 &&
          !/^(?:\.\.\/)+/u.test(line) &&
          !/(?:^|\/)direct_url\.json,/u.test(line)
        )
        .sort()
        .join("\n");
      await writeFile(candidate, `${canonical}\n`, "utf8");
    }
  }
  await rm(path.join(root, "Scripts"), { recursive: true, force: true });
  await rm(path.join(root, "bin"), { recursive: true, force: true });
}

/** Reuse a prepared bundle only when its source digest, complete file list and hashes match. */
async function preparedRuntimeMatches(expectedDigest) {
  try {
    const stamp = JSON.parse(await readFile(
      path.join(preparedRoot, "prepared-desktop-runtime.json"),
      "utf8",
    ));
    if (
      stamp?.schemaVersion !== "orchestra.prepared-desktop-runtime.v1" ||
      stamp?.sourceDigest !== expectedDigest
    ) return false;
    const manifestPath = path.join(preparedRoot, "installed-desktop-runtime.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (
      manifest?.schemaVersion !== "orchestra.installed-desktop-runtime.v1" ||
      !Array.isArray(manifest.files) ||
      manifest.files.length === 0
    ) return false;
    const expectedPaths = manifest.files.map(({ path: relativePath }) => relativePath).sort();
    const actual = await allFiles(preparedRoot);
    const actualPaths = actual
      .filter((candidate) => candidate !== manifestPath)
      .map((candidate) => `desktop-runtime/${path.relative(preparedRoot, candidate).split(path.sep).join("/")}`)
      .sort();
    if (JSON.stringify(expectedPaths) !== JSON.stringify(actualPaths)) return false;
    for (const entry of manifest.files) {
      if (!(await artifactMatches(
        path.join(preparedRoot, ...entry.path.split("/").slice(1)),
        { sizeBytes: entry.sizeBytes, sha256: entry.sha256 },
      ))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Record sorted runtime-relative paths and hashes, excluding the manifest being generated. */
async function manifestFiles(root, excluded) {
  const paths = (await allFiles(root))
    .filter((candidate) => candidate !== excluded)
    .sort((left, right) => left.localeCompare(right));
  return Promise.all(paths.map(async (candidate) => {
    const bytes = await readFile(candidate);
    return {
      path: `desktop-runtime/${path.relative(root, candidate).split(path.sep).join("/")}`,
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }));
}

/** Collect regular files for the installed manifest without following directory links. */
async function allFiles(root) {
  const files = [];
  await visit(root, files, false);
  return files;
}

/** Walk regular files and directories; callers may include directories for bottom-up cleanup. */
async function visit(directory, results, includeDirectories) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (includeDirectories) results.push(candidate);
      await visit(candidate, results, includeDirectories);
    } else if (entry.isFile()) {
      results.push(candidate);
    }
  }
}

/** Invalidate prepared output when a lock, launcher, notice or preparation script changes. */
async function digestSources(sources) {
  const digest = createHash("sha256");
  for (const source of sources) {
    const filePath = source instanceof URL ? source : path.resolve(source);
    digest.update(path.basename(filePath.toString()), "utf8");
    digest.update("\0", "utf8");
    digest.update(await readFile(filePath));
    digest.update("\0", "utf8");
  }
  return digest.digest("hex");
}
