/**
 * Private Windows x64 video dependencies. Only preparePython may download.
 * No package resolver, post-install scripts, project imports or system Python.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import lock from "./python.lock.json" with { type: "json" };

const sha256 = () => createHash("sha256");
const deadline = (signal, ms) => AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);

/** Children have no access to the parent's credentials or any project PATH entries. */
async function run(executable, args, cwd, signal, { input, ffmpeg, error }) {
  signal.throwIfAborted();
  const root = process.env.SystemRoot;
  const system = path.join(root, "System32");
  const env = {
    SystemRoot: root, WINDIR: root, PATH: ffmpeg ? path.dirname(ffmpeg) + ";" + system : system,
    TEMP: cwd, TMP: cwd, USERPROFILE: cwd, HOME: cwd, APPDATA: cwd, LOCALAPPDATA: cwd,
    OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1",
  };
  const ok = await new Promise((resolve) => {
    // Wait for close even after cancellation before removing the private working directory.
    const child = spawn(executable, args, {
      cwd, env, signal, windowsHide: true, stdio: [input ? "pipe" : "ignore", "ignore", "ignore"],
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.on("close", (code) => resolve(!failed && code === 0));
    child.stdin?.on("error", () => { failed = true; });
    child.stdin?.end(JSON.stringify(input), "utf8");
  });
  signal.throwIfAborted();
  if (!ok) throw new Error(error);
}

/** Verify every byte before extraction. Only the fixed GitHub releases redirect. */
async function download(asset, file, signal) {
  const options = { signal, redirect: "manual" };
  let response = await fetch(asset.url, options);
  if (response.status === 302 && new URL(asset.url).origin === "https://github.com") {
    const target = new URL(response.headers.get("location"));
    await response.body?.cancel();
    if (target.origin !== "https://release-assets.githubusercontent.com") throw new Error("VIDEO_DOWNLOAD_ORIGIN");
    response = await fetch(target, options);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("VIDEO_DOWNLOAD_FAILED");
  }
  const digest = sha256();
  let bytes = 0;
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      bytes += chunk.length;
      if (bytes > asset.bytes) throw new Error("VIDEO_DOWNLOAD_SIZE");
      digest.update(chunk);
      yield chunk;
    }
  }, createWriteStream(file, { flags: "wx" }), { signal });
  if (bytes !== asset.bytes || digest.digest("hex") !== asset.sha256) throw new Error("VIDEO_DOWNLOAD_DIGEST");
}

async function unpack(asset, cwd, signal) {
  const name = path.basename(new URL(asset.url).pathname);
  // SciPy ships a file named like its own wheel. Keep archives separate.
  const isModel = name.endsWith(".onnx") || name.endsWith(".bin");
  const archive = isModel ? name : ".download-" + name;
  const file = path.join(cwd, archive);
  try {
    await download(asset, file, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error.message?.startsWith("VIDEO_DOWNLOAD_")) throw error;
    throw new Error("VIDEO_DOWNLOAD_FAILED");
  }
  if (isModel) return;

  // The pinned wheels are flat site-packages trees. srt ships only a source archive,
  // so take its one module and licence; never invoke a setup.py or build backend.
  const args = ["-xf", archive];
  if (name === "srt-3.5.3.tar.gz") args.push("--strip-components", "1", "srt-3.5.3/srt.py", "srt-3.5.3/LICENSE");
  await run(path.join(process.env.SystemRoot, "System32", "tar.exe"), args, cwd, signal,
    { error: "VIDEO_EXTRACTION_FAILED" });
  await unlink(file);
  if (asset.executable) {
    const executable = path.join(cwd, asset.executable);
    const hash = sha256();
    for await (const chunk of createReadStream(executable, { signal })) hash.update(chunk);
    if (hash.digest("hex") !== asset.executableSha256) throw new Error("VIDEO_FFMPEG_DIGEST");
    await rename(executable, path.join(cwd, "ffmpeg.exe"));
  }
}

/** Verify the extracted paths and bytes too, before loading native libraries or Python modules.
 * Hash the sorted relative names and their corresponding SHA-256 values. Never follow links. */
async function verifyTree(directory, name, signal) {
  const files = [];
  async function visit(folder) {
    signal.throwIfAborted();
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) files.push(path.relative(directory, file));
      else throw new Error("VIDEO_CACHE_INVALID");
    }
  }
  await visit(directory);
  files.sort();
  const hashes = [];
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const index = next++;
      const digest = sha256();
      for await (const chunk of createReadStream(path.join(directory, files[index]), { signal })) digest.update(chunk);
      hashes[index] = digest.digest("hex");
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  const actual = sha256().update(JSON.stringify([files, hashes])).digest("hex");
  if (actual !== lock.installedSha256[name]) throw new Error("VIDEO_CACHE_INVALID");
}

async function installed(directory, name, signal) {
  const info = await lstat(directory).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && !info.isDirectory()) throw new Error("VIDEO_CACHE_INVALID");
  if (!info) return false;
  await verifyTree(directory, name, signal);
  return true;
}

async function install(cache, name, signal, progress) {
  signal.throwIfAborted();
  const assets = lock[name];
  const version = sha256().update(JSON.stringify(assets)).digest("hex").slice(0, 16);
  const destination = path.join(cache, name + "-" + version);
  if (await installed(destination, name, signal)) return destination;
  progress("install_" + name);
  const stage = await mkdtemp(path.join(cache, ".install-"));
  try {
    // Keep a small fixed number of downloads in flight, and drain before cleanup.
    const queue = [...assets];
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    async function worker() {
      try {
        while (queue.length) await unpack(queue.shift(), stage, active);
      } catch (error) {
        stop.abort(error);
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
    active.throwIfAborted();
    await verifyTree(stage, name, signal);
    signal.throwIfAborted();
    try {
      await rename(stage, destination);
    } catch (error) {
      // Another launch may have published the same complete version first.
      if (!(await installed(destination, name, signal))) throw error;
    }
    return destination;
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function preparePython({ cache, scratch, math, narration, signal, progress = () => {} }) {
  signal?.throwIfAborted();
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("VIDEO_WINDOWS_X64_REQUIRED");
  if (![cache, scratch, process.env.SystemRoot].every((dir) => dir && path.isAbsolute(dir))) {
    throw new Error("VIDEO_RUNTIME_PATH_INVALID");
  }
  const timer = deadline(signal, 600_000);
  timer.throwIfAborted();
  await mkdir(cache, { recursive: true });
  await mkdir(scratch, { recursive: true });
  const get = (name) => install(cache, name, timer, progress);
  const runtime = { scratch, ffmpeg: path.join(await get("ffmpeg"), "ffmpeg.exe") };
  if (math || narration) {
    runtime.python = path.join(await get("python"), "python.exe");
    runtime.common = await get("common");
    if (math) runtime.math = await get("math");
    if (narration) runtime.narration = await get("narration");
  }
  return runtime;
}

async function render(runtime, kind, data, output, signal) {
  signal?.throwIfAborted();
  if (!runtime[kind] || !path.isAbsolute(output)) throw new Error("VIDEO_RENDER_ARGUMENT_INVALID");
  const timer = deadline(signal, 180_000);
  timer.throwIfAborted();
  const directory = await mkdtemp(path.join(runtime.scratch, "worker-"));
  try {
    const args = ["-I", "-B", "-X", "utf8", path.join(import.meta.dirname, "render.py")];
    await run(runtime.python, args, directory, timer, {
      input: { kind, common: runtime.common, packages: runtime[kind], data },
      ffmpeg: runtime.ffmpeg,
      error: kind === "math" ? "VIDEO_MATH_FAILED" : "VIDEO_NARRATION_FAILED",
    });
    timer.throwIfAborted();
    await rename(path.join(directory, kind === "math" ? "scene.mp4" : "speech.wav"), output);
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function renderMath(runtime, { scene, output, signal }) {
  const { title, lines, duration } = scene;
  return render(runtime, "math", { title, lines, duration }, output, signal);
}

export function narrate(runtime, { text, output, signal }) {
  return render(runtime, "narration", { text }, output, signal);
}
