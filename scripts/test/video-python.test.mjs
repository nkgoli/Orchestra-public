import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { narrate, preparePython, renderMath } from "../../integrations/acp/browser-runtime/launchers/video/python.mjs";
import lock from "../../integrations/acp/browser-runtime/launchers/video/python.lock.json" with { type: "json" };

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };

async function fixture(t) {
  const cache = await mkdtemp(path.join(tmpdir(), "orchestra-video-deps-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  return { cache, scratch: cache, math: true, narration: true };
}

test("only fixed HTTPS sources, byte counts and digests are admitted to the Windows video pack", () => {
  const hosts = new Set(["www.python.org", "files.pythonhosted.org", "github.com"]);
  for (const name of ["python", "ffmpeg", "common", "math", "narration"]) {
    assert.match(lock.installedSha256[name], /^[a-f0-9]{64}$/u);
    assert.ok(lock[name].length > 0);
    for (const asset of lock[name]) {
      const url = new URL(asset.url);
      assert.ok(url.protocol === "https:" && hosts.has(url.hostname));
      assert.ok(Number.isSafeInteger(asset.bytes) && asset.bytes > 0);
      assert.match(asset.sha256, /^[a-f0-9]{64}$/u);
      assert.ok(asset.license);
    }
  }
});

test("cancellation before setup or rendering does not start a download or a worker", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(preparePython({ signal }), { name: "AbortError" });
  await assert.rejects(renderMath({}, { signal, scene: {} }), { name: "AbortError" });
  await assert.rejects(narrate({}, { signal }), { name: "AbortError" });
});

test("a short, corrupt or redirected download never becomes an installed engine", windows, async t => {
  const options = await fixture(t);
  const progress = [];
  const responses = [
    () => new Response("truncated"),
    () => new Response(Buffer.alloc(lock.ffmpeg[0].bytes)),
    () => Response.redirect("https://invalid.example"),
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, lock.ffmpeg[0].url);
    assert.equal(init.redirect, "manual");
    return responses.shift()();
  });
  for (const message of ["VIDEO_DOWNLOAD_DIGEST", "VIDEO_DOWNLOAD_DIGEST", "VIDEO_DOWNLOAD_FAILED"]) {
    await assert.rejects(preparePython({ ...options, progress: step => progress.push(step) }), { message });
    assert.deepEqual(await readdir(options.cache), []);
  }
  assert.deepEqual(progress, ["install_ffmpeg", "install_ffmpeg", "install_ffmpeg"]);
});

test("a changed executable in a versioned cache fails closed before any worker starts", windows, async t => {
  const options = await fixture(t);
  const version = createHash("sha256").update(JSON.stringify(lock.ffmpeg)).digest("hex").slice(0, 16);
  const directory = path.join(options.cache, "ffmpeg-" + version);
  await mkdir(directory);
  await writeFile(path.join(directory, "ffmpeg.exe"), "wrong content");
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected download"));
  await assert.rejects(preparePython(options), { message: "VIDEO_CACHE_INVALID" });
  assert.deepEqual(await readdir(directory), ["ffmpeg.exe"]);
});

test("cancelling an in-flight download discards its unpublished installation", windows, async t => {
  const options = await fixture(t);
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    controller.abort(new Error("VIDEO_CANCELLED"));
    signal.throwIfAborted();
  });
  await assert.rejects(preparePython({ ...options, signal: controller.signal }), { message: "VIDEO_CANCELLED" });
  assert.deepEqual(await readdir(options.cache), []);
});
