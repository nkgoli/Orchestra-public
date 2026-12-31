/**
 * Prepare the pinned Playwright/Chromium payload at build time.
 * The browser-runtime lock and installed manifest define the bytes shipped to users.
 */

import { build } from "esbuild";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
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
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { developmentDependencyCache } from "../../../scripts/development-dependency-cache.mjs";

const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
const sourceRoot = path.join(repositoryRoot, "integrations", "acp", "browser-runtime");
const appRoot = path.join(repositoryRoot, "app");
const designRenderOutput = path.join(appRoot, "dist-design-render");
const managedRuntimeRoot = path.join(repositoryRoot, "integrations", "acp", "managed-runtime");
const preparedRoot = path.join(sourceRoot, ".prepared");
const lockPath = path.join(sourceRoot, "browser-runtime.lock.json");
const archiveRoot = developmentDependencyCache(
  "browser-archives",
  path.join(repositoryRoot, "target", "p10-playwright-browser-archives"),
);
const lock = parseLock(await readFile(lockPath, "utf8"));
// ADR-366: the design render page ships beside the launchers. It is built from the app's current
// sources first, so its bytes bind the prepared output like the launchers do.
buildDesignRenderPage();
const sourceDigest = await digestSources([
  lockPath,
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(sourceRoot, "launchers", "playwright.mjs"),
  path.join(sourceRoot, "launchers", "http-auth.mjs"),
  path.join(sourceRoot, "launchers", "creation-server.mjs"),
  path.join(sourceRoot, "launchers", "creation-session.mjs"),
  ...await allFiles(path.join(sourceRoot, "launchers", "art")),
  ...await allFiles(path.join(sourceRoot, "launchers", "audio")),
  ...await allFiles(path.join(sourceRoot, "launchers", "studio")),
  path.join(repositoryRoot, "package-lock.json"),
  path.join(sourceRoot, "launchers", "design-render.mjs"),
  path.join(sourceRoot, "launchers", "playtest.mjs"),
  path.join(sourceRoot, "launchers", "playtest-flows.mjs"),
  path.join(sourceRoot, "launchers", "playtest-scenes.mjs"),
  // ADR-475: the Chrome DevTools audit server's launcher.
  path.join(sourceRoot, "launchers", "chrome-devtools.mjs"),
  ...await allFiles(path.join(sourceRoot, "launchers", "video")),
  ...await allFiles(path.join(sourceRoot, "launchers", "three-d")),
  ...await allFiles(designRenderOutput),
  path.join(managedRuntimeRoot, "package-lock.json"),
  new URL(import.meta.url),
]);

// A fresh worktree has no managed-runtime node_modules yet. Browser integrity binds
// the exact Playwright packages, so prepare those lockfile-owned dependencies before
// reading their files instead of depending on an earlier build's ignored state.
await ensureManagedRuntimeDependencies();

// Reuse verified build output; strict package builds must never repair or download it.
if (await preparedBrowserMatches(sourceDigest)) {
  process.stdout.write(`${preparedRoot}\nagent browser unchanged\n`);
  process.exit(0);
}
if (process.env.ORCHESTRA_STRICT_PACKAGE_BUILD === "1") {
  throw new Error("BROWSER_RUNTIME_PREPARED_BUNDLE_REQUIRED");
}

await rm(preparedRoot, { recursive: true, force: true });
await mkdir(path.join(preparedRoot, "browsers"), { recursive: true });
for (const artifact of lock.artifacts) {
  const archive = await cachedDownload(artifact);
  const destination = path.join(
    preparedRoot,
    "browsers",
    artifact.installDirectory,
  );
  await mkdir(destination, { recursive: true });
  extractArchive(archive, destination);
  await writeFile(path.join(destination, "INSTALLATION_COMPLETE"), "", "utf8");
}
await access(path.join(preparedRoot, lock.browser.executable));
await access(path.join(preparedRoot, "browsers", "ffmpeg-1013", "ffmpeg-win64.exe"));
await access(path.join(preparedRoot, "browsers", "winldd-1007", "PrintDeps.exe"));

await cp(
  path.join(sourceRoot, "launchers"),
  path.join(preparedRoot, "launchers"),
  { recursive: true },
);
// Only a scene with a reviewed 3D model loads this local WebGL renderer. No CDN or agent script.
await build({
  stdin: { contents: "import * as THREE from 'three'; export { THREE }; export { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';",
    resolveDir: appRoot, sourcefile: "video-three" },
  format: "iife", globalName: "OrchestraVideo", platform: "browser", bundle: true, minify: true,
  outfile: path.join(preparedRoot, "launchers", "video-three.js"),
});
await cp(path.join(repositoryRoot, "node_modules", "three", "LICENSE"), path.join(preparedRoot, "launchers", "video-three.LICENSE"));
await cp(designRenderOutput, path.join(preparedRoot, "design-render"), { recursive: true });
await access(path.join(preparedRoot, "design-render", "design-render.html"));
await cp(
  path.join(sourceRoot, "THIRD_PARTY_NOTICES.md"),
  path.join(preparedRoot, "THIRD_PARTY_NOTICES.md"),
);
await cp(lockPath, path.join(preparedRoot, "browser-runtime.lock.json"));
await writeFile(
  path.join(preparedRoot, "prepared-browser-runtime.json"),
  `${JSON.stringify({
    schemaVersion: "orchestra.prepared-browser-runtime.v1",
    sourceDigest,
    target: lock.target,
    playwrightMcpVersion: lock.playwrightMcp.version,
    playwrightVersion: lock.playwright.version,
    browserRevision: lock.browser.revision,
    browserVersion: lock.browser.version,
  })}\n`,
  "utf8",
);

// Bind the prepared payload to relative paths and hashes for the native installer.
const installedManifestPath = path.join(
  preparedRoot,
  "installed-browser-runtime.json",
);
const files = await installedFiles(installedManifestPath);
await writeFile(
  installedManifestPath,
  `${JSON.stringify({
    schemaVersion: "orchestra.installed-browser-runtime.v1",
    target: lock.target,
    server: {
      name: "playwright",
      version: lock.playwrightMcp.version,
      playwrightVersion: lock.playwright.version,
      command: "browser-runtime/launchers/playwright.mjs",
    },
    browser: {
      family: lock.browser.family,
      revision: lock.browser.revision,
      version: lock.browser.version,
      executable: `browser-runtime/${lock.browser.executable}`,
    },
    files,
  })}\n`,
  "utf8",
);
if (!(await preparedBrowserMatches(sourceDigest))) {
  throw new Error("BROWSER_RUNTIME_PREPARED_BUNDLE_INVALID");
}
process.stdout.write(
  `${preparedRoot}\n${files.length} release-owned agent-browser files\n`,
);

/** ADR-366: build the design render page with its own Vite configuration; Vite empties its output folder first. */
function buildDesignRenderPage() {
  execFileSync(
    process.execPath,
    [path.join(repositoryRoot, "node_modules", "vite", "bin", "vite.js"), "build", "--config", "vite.design-render.config.ts", "--logLevel", "warn"],
    { cwd: appRoot, stdio: "inherit" },
  );
}

/** Install lockfile-owned Playwright packages before validating a fresh worktree bundle. */
async function ensureManagedRuntimeDependencies() {
  const dependencyStamp = path.join(
    managedRuntimeRoot,
    "node_modules",
    ".orchestra-managed-runtime-lock",
  );
  const lockDigest = createHash("sha256")
    .update(await readFile(path.join(managedRuntimeRoot, "package-lock.json")))
    .digest("hex");
  if (
    await access(path.join(managedRuntimeRoot, "node_modules", "@playwright", "mcp", "LICENSE"))
      .then(() => true)
      .catch(() => false) &&
    await readFile(dependencyStamp, "utf8").catch(() => "") === lockDigest
  ) return;
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error("BROWSER_RUNTIME_NPM_UNAVAILABLE");
  execFileSync(
    process.execPath,
    [npmCli, "ci", "--omit=dev", "--ignore-scripts", "--prefer-offline"],
    { cwd: managedRuntimeRoot, stdio: "inherit" },
  );
  await writeFile(dependencyStamp, lockDigest, "utf8");
}

/** Reject unqualified versions and incomplete artifact identities before preparing the bundle. */
function parseLock(serialized) {
  const value = JSON.parse(serialized);
  if (
    value?.schemaVersion !== "orchestra.browser-runtime-lock.v1" ||
    value?.target !== "win32-x64" ||
    value?.playwrightMcp?.version !== "0.0.86" ||
    value?.playwright?.version !== "1.66.0-alpha-2026-11-18" ||
    value?.playwrightCore?.version !== "1.66.0-alpha-2026-11-18" ||
    value?.browser?.family !== "chromium" ||
    value?.browser?.revision !== "1255" ||
    value?.browser?.version !== "159.0.8154.6" ||
    value?.browser?.executable !==
      "browsers/chromium-1255/chrome-win64/chrome.exe" ||
    !Array.isArray(value.artifacts) ||
    value.artifacts.length !== 3
  ) throw new Error("BROWSER_RUNTIME_LOCK_INVALID");
  for (const packageLock of [
    value.playwrightMcp,
    value.playwright,
    value.playwrightCore,
  ]) {
    if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(packageLock.npmIntegrity)) {
      throw new Error("BROWSER_RUNTIME_LOCK_INVALID");
    }
  }
  const names = new Set();
  for (const artifact of value.artifacts) {
    if (
      !["chromium", "ffmpeg", "winldd"].includes(artifact?.name) ||
      names.has(artifact.name) ||
      !/^[A-Za-z0-9_.+-]+\.zip$/u.test(artifact.filename) ||
      !/^[A-Za-z0-9_.+-]+$/u.test(artifact.installDirectory) ||
      !/^https:\/\//u.test(artifact.url) ||
      !Number.isSafeInteger(artifact.sizeBytes) ||
      artifact.sizeBytes <= 0 ||
      !/^[0-9a-f]{64}$/u.test(artifact.sha256)
    ) throw new Error("BROWSER_RUNTIME_LOCK_INVALID");
    names.add(artifact.name);
  }
  return value;
}

/** Reuse verified bytes, or verify a partial download before promoting it into the cache. */
async function cachedDownload(artifact) {
  const cachePath = path.join(archiveRoot, artifact.filename);
  if (await artifactMatches(cachePath, artifact)) return cachePath;
  await mkdir(archiveRoot, { recursive: true });
  const temporaryPath = `${cachePath}.partial`;
  await rm(temporaryPath, { force: true });
  const response = await fetch(artifact.url, {
    headers: { "user-agent": "Orchestra-agent-browser-build/1" },
    redirect: "follow",
  });
  if (!response.ok || response.body === null) {
    throw new Error(`BROWSER_RUNTIME_DOWNLOAD_FAILED:${response.status}`);
  }
  await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(temporaryPath, { flags: "wx" }),
  );
  if (!(await artifactMatches(temporaryPath, artifact))) {
    await rm(temporaryPath, { force: true });
    throw new Error("BROWSER_RUNTIME_ARCHIVE_INTEGRITY_FAILED");
  }
  await rename(temporaryPath, cachePath);
  return cachePath;
}

/** Extract a verified archive with the Windows system tool, independent of user PATH. */
function extractArchive(archive, destination) {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("BROWSER_RUNTIME_WINDOWS_ROOT_MISSING");
  execFileSync(path.join(systemRoot, "System32", "tar.exe"), [
    "-xf",
    archive,
    "-C",
    destination,
  ], { stdio: "inherit" });
}

/** Bind the browser payload and its controlling Playwright package identities in one manifest. */
async function installedFiles(excluded) {
  const packageFiles = [
    "node_modules/@playwright/mcp/LICENSE",
    "node_modules/@playwright/mcp/cli.js",
    "node_modules/@playwright/mcp/package.json",
    "node_modules/playwright/LICENSE",
    "node_modules/playwright/package.json",
    "node_modules/playwright-core/LICENSE",
    "node_modules/playwright-core/browsers.json",
    "node_modules/playwright-core/package.json",
  ].map((relativePath) => path.join(managedRuntimeRoot, ...relativePath.split("/")));
  const preparedFiles = (await allFiles(preparedRoot))
    .filter((candidate) => candidate !== excluded);
  const candidates = [...packageFiles, ...preparedFiles].sort((left, right) =>
    runtimePath(left).localeCompare(runtimePath(right))
  );
  return Promise.all(candidates.map(async (candidate) => {
    const metadata = await stat(candidate);
    return {
      path: runtimePath(candidate),
      sizeBytes: metadata.size,
      sha256: await hashFile(candidate),
    };
  }));
}

/** Express files from the npm tree or browser payload relative to the installed runtime root. */
function runtimePath(candidate) {
  const managedBoundary = path.relative(managedRuntimeRoot, candidate);
  if (!managedBoundary.startsWith("..") && !path.isAbsolute(managedBoundary)) {
    return managedBoundary.split(path.sep).join("/");
  }
  return `browser-runtime/${path.relative(preparedRoot, candidate).split(path.sep).join("/")}`;
}

/** Verify the source digest and every recorded browser/package file before reusing prepared output. */
async function preparedBrowserMatches(expectedDigest) {
  try {
    const stamp = JSON.parse(await readFile(
      path.join(preparedRoot, "prepared-browser-runtime.json"),
      "utf8",
    ));
    if (
      stamp?.schemaVersion !== "orchestra.prepared-browser-runtime.v1" ||
      stamp?.sourceDigest !== expectedDigest
    ) return false;
    const manifest = JSON.parse(await readFile(
      path.join(preparedRoot, "installed-browser-runtime.json"),
      "utf8",
    ));
    if (
      manifest?.schemaVersion !== "orchestra.installed-browser-runtime.v1" ||
      !Array.isArray(manifest.files) ||
      manifest.files.length === 0
    ) return false;
    for (const entry of manifest.files) {
      const candidate = entry.path.startsWith("browser-runtime/")
        ? path.join(preparedRoot, ...entry.path.split("/").slice(1))
        : path.join(managedRuntimeRoot, ...entry.path.split("/"));
      if (!(await artifactMatches(candidate, entry))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Check size and SHA-256; missing or unreadable cache entries require preparation again. */
async function artifactMatches(filePath, expected) {
  try {
    const metadata = await stat(filePath);
    return metadata.isFile() &&
      metadata.size === expected.sizeBytes &&
      (await hashFile(filePath)) === expected.sha256;
  } catch {
    return false;
  }
}

/** Stream large browser binaries through SHA-256 without buffering the full archive in memory. */
function hashFile(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const digest = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", rejectHash);
    stream.on("data", (chunk) => digest.update(chunk));
    stream.on("end", () => resolveHash(digest.digest("hex")));
  });
}

/** Collect regular files for the installed manifest without following directory links. */
async function allFiles(root) {
  const files = [];
  await visit(root, files);
  return files;
}

/** Walk regular files in stable name order without following directory links. */
async function visit(directory, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const candidate = path.join(directory, entry.name);
    if (entry.isDirectory()) await visit(candidate, files);
    else if (entry.isFile()) files.push(candidate);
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
