import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { prepareHyperframes, renderHyperframe } from "../../integrations/acp/browser-runtime/launchers/video/hyperframes.mjs";

test("HyperFrames never trusts a cache entry or a replacement download by size alone", async t => {
  const cache = await mkdtemp(path.join(tmpdir(), "orchestra-hyperframes-"));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const filename = "hyperframes-0.10.39.js";
  const original = Buffer.alloc(856447);
  await writeFile(path.join(cache, filename), original);
  const progress = [];
  const sizes = [original.length, original.length + 1, original.length - 1];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://cdn.jsdelivr.net/npm/@hyperframes/core@0.10.39/dist/hyperframe.runtime.iife.js");
    assert.equal(options.redirect, "error");
    return new Response(Buffer.alloc(sizes.shift(), 1));
  });
  const options = { cache, scratch: cache, chrome: cache, ffmpeg: cache, playwrightCore: cache,
    progress: step => progress.push(step), signal: new AbortController().signal };
  for (let index = 0; index < 3; index++) {
    await assert.rejects(prepareHyperframes(options), /HYPERFRAMES_INTEGRITY_FAILED/u);
  }
  assert.deepEqual(progress, Array(3).fill("install_hyperframes"));
  assert.deepEqual(await readdir(cache), [filename]);
  assert.deepEqual(await readFile(path.join(cache, filename)), original);
});

test("pre-cancelled jobs cannot install a dependency or start a browser", async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(prepareHyperframes({ signal }), { name: "AbortError" });
  await assert.rejects(renderHyperframe({}, { signal }), { name: "AbortError" });
});

test("scene text stays literal, the composition rounds to the correct frame and a clock mismatch stops encoding", async t => {
  const scene = { kind: "title", title: "<script>throw 0</script>", lines: ["<img src='https://invalid.example'>"],
    narration: "Voice only", duration: 124 / 30 };
  let dom, closed = false, blocked = false;
  const page = {
    setContent(html) {
      assert.ok(!html.includes(scene.title) && !html.includes(scene.narration));
      dom = new JSDOM(html);
      t.after(() => dom.window.close());
    },
    // Use the renderer's fixed callbacks in a DOM. The caller's text travels separately as data.
    evaluate(fn, arg) {
      const { window } = dom;
      return runInNewContext("(" + fn.toString() + ")(arg)", { window, document: window.document, arg });
    },
    addScriptTag({ content }) {
      assert.equal(content, "pinned runtime");
      dom.window.__clipManifest = { durationInFrames: 125 };
    },
    waitForFunction() {},
  };
  const context = {
    newPage: () => page,
    route(pattern, handle) {
      assert.equal(pattern, "**/*");
      handle({ abort: () => { blocked = true; } });
    },
  };
  const browser = { newContext: () => context, close: () => { closed = true; } };
  const runtime = { chromium: { launch: () => browser }, script: "pinned runtime" };
  await assert.rejects(renderHyperframe(runtime, {
    scene, output: path.resolve("unused.mp4"), signal: new AbortController().signal,
  }), /HYPERFRAMES_DURATION_INVALID/u);
  const { document } = dom.window;
  assert.equal(document.querySelector("h1").textContent, scene.title);
  assert.equal(document.querySelector("li span").textContent, scene.lines[0]);
  assert.equal(document.querySelector("script, img"), null);
  const { duration, fps, width, height } = document.querySelector("main").dataset;
  assert.deepEqual([Math.ceil(Number(duration) * Number(fps)), fps, width, height], [124, "30", "1280", "720"]);
  assert.equal(closed && blocked, true);
});
