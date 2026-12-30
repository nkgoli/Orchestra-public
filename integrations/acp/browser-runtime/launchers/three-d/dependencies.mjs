/**
 * Resolve one portable 3D dependency on demand. The launcher supplies the private cache and
 * scratch roots. No project files, shell scripts or package installers participate in setup.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import lock from "./dependencies.lock.json" with { type: "json" };
import { preparePython } from "../video/python.mjs";

// The managed pack places native bindings next to browser-runtime. Source tests import
// the same shell module directly and never resolve it relative to the working directory.
const native = import.meta.url.endsWith("/integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs")
  ? await import("../../../../../app/src-tauri/mcp/three-d-windows.mjs")
  : await import("../../../managed-mcp/three-d-windows.mjs");

/** Build a private child environment for the renderer's scratch directory. */
export const engineEnvironment = native.engineEnvironment;
export const blenderPython = native.blenderPython;

const sha256 = () => createHash("sha256");
const fail = code => { throw new Error("THREE_D_" + code); };

async function privateRoot(directory) {
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory() || path.relative(directory, await realpath(directory))) {
    fail("RUNTIME_PATH_INVALID");
  }
}

/** Read-only discovery. Presence is a hint, never permission to execute or a substitute for tree verification. */
export async function blenderCacheStatus({ cache, scratch }) {
  const { version, executable } = lock.blender;
  try {
    native.checkEnginePlatform(cache, scratch);
    const directory = path.join(cache, "blender-" + version);
    for (const folder of [cache, directory]) {
      if (!(await lstat(folder)).isDirectory() || path.relative(folder, await realpath(folder))) fail("CACHE_INVALID");
    }
    const file = await lstat(path.join(directory, executable));
    if (!file.isFile() || file.nlink !== 1 || !file.size) fail("CACHE_INVALID");
    return { version, status: "cached", detail: "Orchestra has a private Blender copy. scene_preview and scene_export verify it before use. No system install or PATH entry is needed." };
  } catch (error) {
    if (error.code === "ENOENT") return { version, status: "notCached", detail: "First use needs a managed download. Respect setup restrictions." };
    return { version, status: "unavailable", detail: "Orchestra could not confirm a usable Blender cache on this host." };
  }
}

/** Permit one redirect only to the expected release or model CDN. No credentials accompany either request. */
async function download(asset, file, signal) {
  const options = { signal, redirect: "manual", credentials: "omit" };
  let response = await fetch(asset.url, options);
  const origins = asset === lock.godot ? ["https://release-assets.githubusercontent.com"]
    : asset.weights ? ["https://us.aws.cdn.hf.co", "https://cas-bridge.xethub.hf.co"] : [];
  if (origins.length && response.status === 302) {
    await response.body?.cancel();
    const target = new URL(response.headers.get("location"));
    if (!origins.includes(target.origin) || target.username || target.password) {
      fail("DOWNLOAD_ORIGIN");
    }
    response = await fetch(target, options);
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    fail("DOWNLOAD_FAILED");
  }
  const digest = sha256();
  let bytes = 0;
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > asset.bytes) fail("DOWNLOAD_SIZE");
      digest.update(chunk);
      yield chunk;
    }
  }, createWriteStream(file, { flags: "wx" }), { signal });
  if (bytes !== asset.bytes || digest.digest("hex") !== asset.sha256) fail("DOWNLOAD_DIGEST");
}

/**
 * Some independent Blender launches leave CPython bytecode beside the bundled sources.
 * Managed interpreters read bytecode only from their fresh per-render prefix. Admit these
 * inert leftovers only on reuse, never for a new install or a missing source module.
 */
async function checkBytecode(folder, sources, signal) {
  const cached = await readdir(folder, { withFileTypes: true });
  // CPython can write one cache file per optimization level for each source.
  if (!sources.size || cached.length > 3 * sources.size) fail("CACHE_INVALID");
  for (const item of cached) {
    signal.throwIfAborted();
    const module = /^([A-Za-z0-9_-]+)\.cpython-311(?:\.opt-[12])?\.pyc$/u.exec(item.name);
    if (!module || !sources.has(module[1] + ".py") || !item.isFile()) fail("CACHE_INVALID");
    const info = await lstat(path.join(folder, item.name));
    if (!info.isFile() || info.nlink !== 1) fail("CACHE_INVALID");
  }
}

/**
 * Match the complete install on each use, including Blender's Python and native libraries.
 * The digest covers the sorted slash-separated file names and their corresponding SHA-256
 * values. Count directories too and refuse links or excess data before loading any code.
 */
async function verified(directory, asset, signal, reuse = false) {
  const info = await lstat(directory).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return false;
  if (!info.isDirectory()) fail("CACHE_INVALID");
  const files = [];
  let entries = 0;
  async function visit(folder) {
    signal.throwIfAborted();
    const children = await readdir(folder, { withFileTypes: true });
    for (const entry of children) {
      const file = path.join(folder, entry.name);
      if (reuse && asset === lock.blender && entry.name === "__pycache__" && entry.isDirectory()) {
        const parent = path.relative(directory, folder).split(path.sep).join("/");
        if (!/^4\.5\/(?:python\/lib|scripts)(?:\/|$)/u.test(parent)) fail("CACHE_INVALID");
        const sources = new Set(children.filter(child => child.isFile() && child.name.endsWith(".py")).map(child => child.name));
        await checkBytecode(file, sources, signal);
        continue;
      }
      if (++entries > asset.entries) fail("CACHE_INVALID");
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) files.push(path.relative(directory, file).replaceAll(path.sep, "/"));
      else fail("CACHE_INVALID");
    }
  }
  await visit(directory);
  if (entries !== asset.entries) fail("CACHE_INVALID");
  files.sort();
  const hashes = [];
  let next = 0, bytes = 0;
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  async function worker() {
    try {
      while (next < files.length) {
        active.throwIfAborted();
        const index = next++;
        const file = path.join(directory, files[index]);
        const info = await lstat(file);
        if (!info.isFile() || info.nlink !== 1) fail("CACHE_INVALID");
        const digest = sha256();
        for await (const chunk of createReadStream(file, { signal: active })) {
          bytes += chunk.length;
          if (bytes > asset.installedBytes) fail("CACHE_INVALID");
          digest.update(chunk);
        }
        hashes[index] = digest.digest("hex");
      }
    } catch (error) {
      stop.abort(error);
    }
  }
  // Bound concurrent reads, and drain them before cleanup or publication.
  await Promise.all(Array.from({ length: 4 }, worker));
  active.throwIfAborted();
  if (bytes !== asset.installedBytes ||
      sha256().update(JSON.stringify([files, hashes])).digest("hex") !== asset.installedSha256) fail("CACHE_INVALID");
  return true;
}

async function install(name, cache, signal, progress) {
  const asset = lock[name];
  const directory = path.join(cache, name + "-" + asset.version);
  const file = asset.executable ?? asset.weights;
  const result = file ? path.join(directory, file) : directory;
  if (await verified(directory, asset, signal, true)) return result;
  progress("install_" + name);
  signal.throwIfAborted();
  const stage = await mkdtemp(path.join(cache, ".install-"));
  try {
    const archive = path.join(stage, "archive");
    const tree = path.join(stage, "tree");
    try {
      await download(asset, archive, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.message?.startsWith("THREE_D_DOWNLOAD_")) throw error;
      fail("DOWNLOAD_FAILED");
    }
    await mkdir(tree);
    if (asset.weights) await rename(archive, path.join(tree, asset.weights));
    else await native.extractEngine(name, archive, tree, signal);
    if (!(await verified(tree, asset, signal))) fail("CACHE_INVALID");
    signal.throwIfAborted();
    try {
      await rename(tree, directory);
    } catch (error) {
      // A concurrent launch can win the atomic publish. Verify its tree before reusing it.
      if (!(await verified(directory, asset, signal, true))) throw error;
    }
    return result;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Return an absolute path to the verified executable, model weights or module directory.
 * Godot runs directly so cancellation ends the engine itself. Only a missing install downloads.
 * Reject changed caches, unsupported platforms and failed integrity checks. Cancellation preserves
 * the caller's reason and stops any active download, verification or extraction.
 */
export async function ensureEngine(name, { cache, scratch, signal, progress = () => {} }) {
  signal?.throwIfAborted();
  if (typeof name !== "string" || (name !== "ffmpeg" && !Object.hasOwn(lock, name))) fail("ENGINE_INVALID");
  native.checkEnginePlatform(cache, scratch);
  const deadline = AbortSignal.timeout(600_000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    await privateRoot(cache);
    await privateRoot(scratch);
    active.throwIfAborted();
    // The video installer already pins and verifies the encoder alone when neither optional
    // Python feature is requested. Keep a single source of truth for that build and its license.
    if (name === "ffmpeg") {
      return (await preparePython({ cache, scratch, signal: active, progress })).ffmpeg;
    }
    return await install(name, cache, active, progress);
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) fail("INSTALL_TIMEOUT");
    if (/^THREE_D_[A-Z_]+$/u.test(error?.message)) throw error;
    if (/^VIDEO_[A-Z_]+$/u.test(error?.message)) fail(error.message.slice(6));
    fail("INSTALL_FAILED");
  }
}
