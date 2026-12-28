/** Offline installer coverage. Only generated archives and temporary private roots are used. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { engineEnvironment, ensureEngine } from "../../integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs";
import lock from "../../integrations/acp/browser-runtime/launchers/three-d/dependencies.lock.json" with { type: "json" };

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const hash = data => createHash("sha256").update(data).digest("hex");

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "orchestra-3d-deps-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, cache: path.join(root, "cache"), scratch: path.join(root, "scratch") };
}

test("3D tools use fixed HTTPS archives and pin both archive and installed bytes", () => {
  const origins = { blender: "download.blender.org", godot: "github.com", three: "registry.npmjs.org",
    onnx: "files.pythonhosted.org", tripoEncoder: "huggingface.co", tripoDecoder: "huggingface.co" };
  assert.deepEqual(Object.keys(lock).sort(), Object.keys(origins).sort());
  for (const [name, asset] of Object.entries(lock)) {
    assert.equal(new URL(asset.url).origin, "https://" + origins[name]);
    assert.ok(asset.url.includes(asset.version));
    assert.ok(asset.license);
    for (const size of [asset.bytes, asset.installedBytes, asset.entries]) {
      assert.ok(Number.isSafeInteger(size) && size > 0);
    }
    for (const digest of [asset.sha256, asset.installedSha256]) assert.match(digest, /^[a-f0-9]{64}$/u);
  }
});

test("invalid names and pre-cancelled installs never touch the network or disk", async t => {
  const { root, ...options } = await fixture(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected download"));
  for (const name of ["../three", "__proto__", "constructor", "python", ["blender"]]) {
    await assert.rejects(ensureEngine(name, options), { message: "THREE_D_ENGINE_INVALID" });
  }
  const signal = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(ensureEngine("blender", { ...options, signal }), { message: "cancelled" });
  await assert.rejects(ensureEngine("three", { cache: "relative", scratch: root }), {
    message: windows.skip ? "THREE_D_WINDOWS_X64_REQUIRED" : "THREE_D_RUNTIME_PATH_INVALID",
  });
  assert.deepEqual(await readdir(root), []);
});

test("renderer child environments exclude credentials, project paths and Python cache writes", windows, async t => {
  const { scratch } = await fixture(t);
  const env = engineEnvironment(scratch);
  assert.equal(env.PATH, path.join(process.env.SystemRoot, "System32"));
  for (const key of ["HOME", "TMP", "APPDATA", "LOCALAPPDATA", "USERPROFILE"]) assert.equal(env[key], scratch);
  for (const key of ["PYTHONSAFEPATH", "PYTHONDONTWRITEBYTECODE", "PYTHONNOUSERSITE"]) assert.equal(env[key], "1");
  for (const key of ["PYTHONPATH", "FAL_KEY", "NODE_OPTIONS"]) assert.equal(env[key], undefined);
});

test("short, corrupt and oversized downloads are discarded before extraction", windows, async t => {
  const options = await fixture(t);
  const lengths = [1, lock.three.bytes, lock.three.bytes + 1];
  const progress = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, lock.three.url);
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    return new Response(Buffer.alloc(lengths.shift()));
  });
  for (const message of ["THREE_D_DOWNLOAD_DIGEST", "THREE_D_DOWNLOAD_DIGEST", "THREE_D_DOWNLOAD_SIZE"]) {
    await assert.rejects(ensureEngine("three", { ...options, progress: step => progress.push(step) }), { message });
    assert.deepEqual(await readdir(options.cache), []);
  }
  assert.deepEqual(progress, ["install_three", "install_three", "install_three"]);
});

test("redirects cannot change download hosts, and Godot may follow only one signed release URL", windows, async t => {
  const options = await fixture(t);
  const urls = [];
  const release = "https://release-assets.githubusercontent.com/release";
  const responses = ["https://example.org/", release, release, "https://example.org/"];
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(String(url));
    return Response.redirect(responses.shift());
  });
  await assert.rejects(ensureEngine("godot", options), { message: "THREE_D_DOWNLOAD_ORIGIN" });
  await assert.rejects(ensureEngine("blender", options), { message: "THREE_D_DOWNLOAD_FAILED" });
  await assert.rejects(ensureEngine("godot", options), { message: "THREE_D_DOWNLOAD_FAILED" });
  assert.deepEqual(urls, [lock.godot.url, lock.blender.url, lock.godot.url, release]);
  assert.deepEqual(await readdir(options.cache), []);
});

test("TripoSR rejects other hosts, multiple redirects and mismatched model weights", windows, async t => {
  const options = await fixture(t);
  const target = "https://us.aws.cdn.hf.co/object";
  const responses = ["https://example.org/", target, target, target];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "manual");
    return responses.length ? Response.redirect(responses.shift()) : new Response("incorrect");
  });
  for (const reason of ["ORIGIN", "FAILED", "DIGEST"]) {
    await assert.rejects(ensureEngine("tripoDecoder", options), { message: "THREE_D_DOWNLOAD_" + reason });
    assert.deepEqual(await readdir(options.cache), []);
  }
});

test("FFmpeg uses the existing video lock alone and cancellation removes a private stage", windows, async t => {
  const options = await fixture(t);
  const controller = new AbortController();
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(new URL(url).pathname);
    if (url === lock.blender.url) controller.abort(new Error("cancelled"));
    return new Response("incomplete");
  });
  await assert.rejects(ensureEngine("ffmpeg", options), { message: "THREE_D_DOWNLOAD_DIGEST" });
  await assert.rejects(ensureEngine("blender", { ...options, signal: controller.signal }), { message: "cancelled" });
  assert.equal(requests.length, 2);
  assert.match(requests[0], /\/imageio_ffmpeg-[^/]+\.whl$/u);
  assert.deepEqual(await readdir(options.cache), []);
});

test("a cache junction cannot redirect verification or installation into another folder", windows, async t => {
  const options = await fixture(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected download"));
  await mkdir(options.scratch);
  await symlink(options.scratch, options.cache, "junction");
  await assert.rejects(ensureEngine("godot", options), { message: "THREE_D_RUNTIME_PATH_INVALID" });
  assert.deepEqual(await readdir(options.scratch), []);
});

// Mirror the runtime pack with tiny inert stand-ins. No fixture edits the real dependency lock.
async function stagedLauncher(root) {
  const repo = path.resolve(import.meta.dirname, "../..");
  const launchers = "browser-runtime/launchers";
  for (const name of ["three-d/dependencies.mjs", "video/python.mjs", "video/python.lock.json"]) {
    const dest = path.join(root, launchers, name);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(repo, "integrations/acp", launchers, name), dest);
  }
  await mkdir(path.join(root, "managed-mcp"));
  await copyFile(path.join(repo, "app/src-tauri/mcp/three-d-windows.mjs"), path.join(root, "managed-mcp/three-d-windows.mjs"));
  const members = ["LICENSE", "build/three.module.js", "build/three.core.js", "examples/jsm/loaders/GLTFLoader.js",
    "examples/jsm/utils/BufferGeometryUtils.js", "examples/jsm/utils/SkeletonUtils.js"];
  for (const member of [...members, "install.js"]) {
    const dest = path.join(root, "package", member);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, path.basename(member));
  }
  const archive = execFileSync(path.join(process.env.SystemRoot, "System32", "tar.exe"), ["-czf", "-", "package"],
    { cwd: root, windowsHide: true });
  const files = members.map(file => path.basename(file)).sort();
  const three = { ...lock.three, bytes: archive.length, sha256: hash(archive), entries: files.length,
    installedBytes: files.join("").length, installedSha256: hash(JSON.stringify([files, files.map(hash)])) };
  const directory = path.join(root, launchers, "three-d");
  await writeFile(path.join(directory, "dependencies.lock.json"), JSON.stringify({ three }));
  return { archive, files, url: pathToFileURL(path.join(directory, "dependencies.mjs")) };
}

test("two staged launches publish one tree, reuse it offline and reject hard links and same-size edits", windows, async t => {
  const options = await fixture(t);
  const { archive, files, url } = await stagedLauncher(options.root);
  const requests = [];
  const ready = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async address => {
    requests.push(address);
    if (requests.length === 2) ready.resolve();
    await ready.promise;
    return new Response(archive);
  });
  const { ensureEngine: ensure } = await import(url);
  assert.deepEqual(requests, []);
  const directory = "three-" + lock.three.version;
  const expected = path.join(options.cache, directory);
  assert.deepEqual(await Promise.all([ensure("three", options), ensure("three", options)]), [expected, expected]);
  assert.deepEqual(await readdir(options.cache), [directory]);
  assert.deepEqual((await readdir(expected)).sort(), files);
  assert.equal(await ensure("three", options), expected);
  const alias = path.join(options.root, "external.js");
  await link(path.join(expected, "three.core.js"), alias);
  await assert.rejects(ensure("three", options), { message: "THREE_D_CACHE_INVALID" });
  await rm(alias);
  await writeFile(path.join(expected, "three.core.js"), "three.c0re.js");
  await assert.rejects(ensure("three", options), { message: "THREE_D_CACHE_INVALID" });
  assert.deepEqual(requests, [lock.three.url, lock.three.url]);
});
