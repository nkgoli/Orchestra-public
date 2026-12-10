/**
 * Prepare pinned Serena, its TypeScript LSP, and Semgrep in private Python package trees.
 * runtime-tools.lock.json owns dependencies; no dependency installation occurs at app startup.
 */

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  access,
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
const sourceRoot = path.join(repositoryRoot, "integrations", "acp", "runtime-tools");
const preparedRoot = path.join(sourceRoot, ".prepared");
const lockPath = path.join(sourceRoot, "runtime-tools.lock.json");
const cacheRoot = developmentDependencyCache(
  "runtime-tools",
  path.join(repositoryRoot, "target", "p10-runtime-tools"),
);
const workRoot = path.join(cacheRoot, "work");
const authenticationSource = path.join(repositoryRoot, "integrations", "acp", "mcp-security", "orchestra_mcp_auth.py");
const lock = parseLock(await readFile(lockPath, "utf8"));
const sourceDigest = await digestSources([
  authenticationSource,
  lockPath,
  path.join(sourceRoot, "launchers", "serena.py"),
  path.join(sourceRoot, "launchers", "semgrep.py"),
  path.join(sourceRoot, "launchers", "semgrep_child.py"),
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(import.meta.dirname, "create-python-console-launcher.py"),
  new URL(import.meta.url),
]);

// Reuse verified build output; strict package builds must never repair or download it.
if (await preparedRuntimeMatches(sourceDigest)) {
  process.stdout.write(`${preparedRoot}\nruntime tools unchanged\n`);
  process.exit(0);
}
if (process.env.ORCHESTRA_STRICT_PACKAGE_BUILD === "1") {
  throw new Error("RUNTIME_TOOLS_PREPARED_BUNDLE_REQUIRED");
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

for (const [name, tool] of Object.entries(lock.tools)) {
  const artifactRoot = path.join(cacheRoot, "artifacts", name);
  if (!(await artifactsMatch(artifactRoot, tool.artifacts))) {
    await rm(artifactRoot, { recursive: true, force: true });
    await mkdir(artifactRoot, { recursive: true });
    const sourceRequirements = new Set(tool.sourceRequirements);
    const binaryRequirements = tool.requirements.filter(
      (requirement) => !sourceRequirements.has(requirement),
    );
    if (binaryRequirements.length > 0) {
      runPython(pythonExecutable, [
        "-m",
        "pip",
        "download",
        "--disable-pip-version-check",
        "--no-deps",
        "--only-binary=:all:",
        "--dest",
        artifactRoot,
        ...binaryRequirements,
      ]);
    }
    if (tool.sourceRequirements.length > 0) {
      for (const artifact of tool.artifacts.filter(({ filename }) =>
        filename.endsWith(".tar.gz")
      )) {
        if (typeof artifact.url !== "string") {
          throw new Error("RUNTIME_TOOLS_SOURCE_ARTIFACT_URL_MISSING");
        }
        const downloaded = await cachedDownload(artifact);
        await cp(downloaded, path.join(artifactRoot, artifact.filename));
      }
    }
    if (!(await artifactsMatch(artifactRoot, tool.artifacts))) {
      throw new Error(`RUNTIME_TOOLS_ARTIFACT_LOCK_MISMATCH:${name}`);
    }
  }

  const siteRoot = path.join(preparedRoot, `${name}-site`);
  await mkdir(siteRoot, { recursive: true });
  const wheels = tool.artifacts
    .filter(({ filename }) => filename.endsWith(".whl"))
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
    siteRoot,
    ...wheels,
  ]);
  for (const artifact of tool.artifacts.filter(
    ({ filename }) => filename.endsWith(".tar.gz"),
  )) {
    await installPurePythonSourceArchive(
      path.join(artifactRoot, artifact.filename),
      siteRoot,
    );
  }
  await removeGeneratedInstallArtifacts(siteRoot);
}

const typescriptLanguageServerRoot = path.join(
  preparedRoot,
  "serena-language-servers",
  "TypeScriptLanguageServer",
  "ts-lsp",
  "node_modules",
);
for (const dependency of lock.tools.serena.runtimeDependencies) {
  await installNpmPackageArtifact(
    await cachedDownload(dependency.artifact),
    path.join(typescriptLanguageServerRoot, dependency.package),
    dependency,
  );
}

await cp(
  path.join(sourceRoot, "launchers", "semgrep_child.py"),
  path.join(pythonSite, "orchestra_semgrep_entry.py"),
);
runPython(pythonExecutable, [
  path.join(import.meta.dirname, "create-python-console-launcher.py"),
  pythonRoot,
]);
await removeBootstrapInstaller(pythonSite);
await cp(path.join(sourceRoot, "launchers"), path.join(preparedRoot, "launchers"), {
  recursive: true,
  // Incidental bytecode from local probes is not a maintained launcher or a runtime dependency.
  filter: source => path.basename(source) !== "__pycache__" && !/\.py[co]$/iu.test(source),
});
await cp(
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(preparedRoot, "THIRD_PARTY_NOTICES.md"),
);
await cp(lockPath, path.join(preparedRoot, "runtime-tools.lock.json"));
await writeFile(
  path.join(preparedRoot, "prepared-runtime-tools.json"),
  `${JSON.stringify({
    schemaVersion: "orchestra.prepared-runtime-tools.v1",
    sourceDigest,
    target: lock.target,
    tools: Object.fromEntries(
      Object.entries(lock.tools).map(([name, tool]) => [name, tool.version]),
    ),
  })}\n`,
  "utf8",
);

await cp(authenticationSource, path.join(preparedRoot, "launchers", "orchestra_mcp_auth.py"));

// Bind the prepared payload to relative paths and hashes for the native installer.
const installedManifestPath = path.join(
  preparedRoot,
  "installed-runtime-tools.json",
);
const files = await manifestFiles(preparedRoot, installedManifestPath);
await writeFile(
  installedManifestPath,
  `${JSON.stringify({
    schemaVersion: "orchestra.installed-runtime-tools.v1",
    tools: {
      serena: {
        version: lock.tools.serena.version,
        command: "runtime-tools/python/python.exe",
        arguments: ["${RUNTIME_ROOT}/runtime-tools/launchers/serena.py"],
        environment: {
          ...pythonEnvironment(),
          SERENA_TYPESCRIPT_LANGUAGE_SERVER:
            "${RUNTIME_ROOT}/runtime-tools/serena-language-servers/TypeScriptLanguageServer/ts-lsp/node_modules/typescript-language-server/lib/cli.mjs",
        },
      },
      semgrep: {
        version: lock.tools.semgrep.version,
        command: "runtime-tools/python/python.exe",
        arguments: ["${RUNTIME_ROOT}/runtime-tools/launchers/semgrep.py"],
        environment: pythonEnvironment(),
      },
    },
    files,
  })}\n`,
  "utf8",
);
if (!(await preparedRuntimeMatches(sourceDigest))) {
  throw new Error("RUNTIME_TOOLS_PREPARED_BUNDLE_INVALID");
}
process.stdout.write(
  `${preparedRoot}\n${files.length} release-owned runtime-tool files\n`,
);

/** Reject unqualified versions and incomplete artifact identities before preparing the bundle. */
function parseLock(serialized) {
  const value = JSON.parse(serialized);
  if (
    value?.schemaVersion !== "orchestra.runtime-tools-lock.v1" ||
    value?.target !== "win32-x64-cp313" ||
    value?.bootstrap?.python?.version !== "3.13.17" ||
    value?.bootstrap?.pip?.version !== "26.2.2" ||
    value?.tools?.serena?.version !== "1.7.0" ||
    value?.tools?.semgrep?.version !== "1.188.0"
  ) {
    throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
  }
  for (const bootstrap of Object.values(value.bootstrap)) validateArtifact(bootstrap);
  const runtimeDependencies = value.tools.serena.runtimeDependencies;
  if (
    !Array.isArray(runtimeDependencies) ||
    runtimeDependencies.length !== 2 ||
    JSON.stringify(runtimeDependencies.map(({ package: packageName, version }) => [packageName, version])) !==
      JSON.stringify([
        ["typescript", "5.9.3"],
        ["typescript-language-server", "5.1.3"],
      ])
  ) throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
  for (const dependency of runtimeDependencies) {
    if (!/^[a-z0-9-]+$/u.test(dependency.package)) {
      throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
    }
    validateArtifact(dependency.artifact);
  }
  for (const tool of Object.values(value.tools)) {
    if (
      !Array.isArray(tool.requirements) ||
      tool.requirements.length === 0 ||
      !tool.requirements.every((item) => /^[A-Za-z0-9_.-]+==[^\s=]+$/u.test(item)) ||
      !Array.isArray(tool.sourceRequirements) ||
      !tool.sourceRequirements.every((item) => tool.requirements.includes(item)) ||
      !Array.isArray(tool.artifacts) ||
      tool.artifacts.length !== tool.requirements.length
    ) throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
    for (const artifact of tool.artifacts) validateArtifact(artifact);
  }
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
  ) throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
  if (value.url !== undefined && !/^https:\/\//u.test(value.url)) {
    throw new Error("RUNTIME_TOOLS_LOCK_INVALID");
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
    headers: { "user-agent": "Orchestra-runtime-tools-build/1" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`RUNTIME_TOOLS_DOWNLOAD_FAILED:${response.status}`);
  }
  await writeFile(temporaryPath, Buffer.from(await response.arrayBuffer()));
  if (!(await artifactMatches(temporaryPath, artifact))) {
    await rm(temporaryPath, { force: true });
    throw new Error("RUNTIME_TOOLS_BOOTSTRAP_INTEGRITY_FAILED");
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
  if (!systemRoot) throw new Error("RUNTIME_TOOLS_WINDOWS_ROOT_MISSING");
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
  if (!pthName) throw new Error("RUNTIME_TOOLS_PYTHON_PTH_MISSING");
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
      TMP: process.env.TMP,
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

/** Unpack a pinned language-server dependency and verify its package name and version. */
async function installNpmPackageArtifact(archive, destination, expected) {
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("RUNTIME_TOOLS_WINDOWS_ROOT_MISSING");
  execFileSync(path.join(systemRoot, "System32", "tar.exe"), [
    "-xf",
    archive,
    "-C",
    destination,
    "--strip-components=1",
  ], { stdio: "inherit" });
  const packageJson = JSON.parse(await readFile(
    path.join(destination, "package.json"),
    "utf8",
  ));
  if (
    packageJson?.name !== expected.package ||
    packageJson?.version !== expected.version
  ) throw new Error("RUNTIME_TOOLS_NPM_PACKAGE_IDENTITY_MISMATCH");
}

/** Copy the locked proxy_tools source package without executing its build hooks. */
async function installPurePythonSourceArchive(archive, siteRoot) {
  const extractionRoot = path.join(workRoot, path.basename(archive, ".tar.gz"));
  await rm(extractionRoot, { recursive: true, force: true });
  await mkdir(extractionRoot, { recursive: true });
  extractArchive(archive, extractionRoot);
  const roots = await readdir(extractionRoot, { withFileTypes: true });
  const packageRoot = roots.find((entry) => entry.isDirectory());
  if (!packageRoot) throw new Error("RUNTIME_TOOLS_SOURCE_ARCHIVE_INVALID");
  const sourceRoot = path.join(extractionRoot, packageRoot.name);
  for (const name of await readdir(sourceRoot)) {
    if (name === "proxy_tools" || name === "proxy_tools.egg-info") {
      await cp(path.join(sourceRoot, name), path.join(siteRoot, name), {
        recursive: true,
      });
    }
  }
  await access(path.join(siteRoot, "proxy_tools", "__init__.py"));
  await access(path.join(siteRoot, "proxy_tools.egg-info", "PKG-INFO"));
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

/** Remove build-only pip after generating the relocatable Semgrep console launcher. */
async function removeBootstrapInstaller(pythonSite) {
  for (const name of await readdir(pythonSite)) {
    if (name === "pip" || /^pip-.*\.dist-info$/u.test(name)) {
      await rm(path.join(pythonSite, name), { recursive: true, force: true });
    }
  }
}

/** Describe the isolated Python settings embedded in the installed tool manifest. */
function pythonEnvironment() {
  return {
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
  };
}

/** Reuse a prepared bundle only when its source digest, complete file list and hashes match. */
async function preparedRuntimeMatches(expectedDigest) {
  try {
    const stamp = JSON.parse(await readFile(
      path.join(preparedRoot, "prepared-runtime-tools.json"),
      "utf8",
    ));
    if (
      stamp?.schemaVersion !== "orchestra.prepared-runtime-tools.v1" ||
      stamp?.sourceDigest !== expectedDigest
    ) return false;
    const manifestPath = path.join(preparedRoot, "installed-runtime-tools.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (
      manifest?.schemaVersion !== "orchestra.installed-runtime-tools.v1" ||
      !Array.isArray(manifest.files) ||
      manifest.files.length === 0
    ) return false;
    const expectedPaths = manifest.files.map(({ path: relativePath }) => relativePath).sort();
    const actual = await allFiles(preparedRoot);
    const actualPaths = actual
      .filter((candidate) => candidate !== manifestPath)
      .map((candidate) => `runtime-tools/${path.relative(preparedRoot, candidate).split(path.sep).join("/")}`)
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
      path: `runtime-tools/${path.relative(root, candidate).split(path.sep).join("/")}`,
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
