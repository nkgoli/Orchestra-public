/** Offline integrity, input and seek checks for the local HyperFrames renderer. */
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { createVideoTools } from "../../integrations/acp/browser-runtime/launchers/video/tools.mjs";
import { illustration, prepareMotion } from "../../integrations/acp/browser-runtime/launchers/video/visuals.mjs";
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

test("video recipes declare only built-in illustrations and reject ignored motion and unsupported scene combinations", async () => {
  const call = createVideoTools({});
  const title = { kind: "title", title: "Follow the motion" };
  const process = { ...title, kind: "explain", visual: "process", lines: ["Start", "End"] };
  const { videoId, revision } = await call("video_create", {
    title: title.title,
    scenes: [title, { ...title, visual: "particles" }, { ...title, visual: "snow-globe", motion: "stir" }, process],
  });
  const { scenes } = await call("video_storyboard", { videoId });
  assert.deepEqual(scenes.map(s => [s.visual, s.motion]), [
    [undefined, undefined], ["particles", "cycle"], ["snow-globe", "stir"], ["process", undefined],
  ]);
  const edit = scene => call("video_edit_scene", { videoId, revision, number: 2, scene });
  for (const invalid of [
    { ...title, motion: "rest" }, { ...title, visual: "https://invalid.example" },
    { ...title, visual: "particles", motion: "<script>throw 0</script>" },
    { ...process, motion: "cycle" }, { ...process, kind: "math" }, { ...process, svg: "<svg/>" },
  ]) assert.equal((await edit(invalid)).code, "VIDEO_INPUT_INVALID");
  assert.equal((await edit({ ...process, lines: ["One"] })).code, "VIDEO_PROCESS_NEEDS_STEPS");
  for (const motion of ["rest", "stir", "settle", "cycle"]) {
    const result = await call("video_create", { title: title.title, scenes: [{ ...title, visual: "particles", motion }] });
    assert.equal(result.sceneCount, 1);
  }
  assert.deepEqual((await call("video_storyboard", { videoId })).scenes, scenes);
});

function draw(t, visual, motion) {
  const dom = new JSDOM(visual === "process" ? "<ol><li>Start</li><li>Middle</li><li>End</li></ol>" : illustration(visual));
  const { window } = dom;
  t.after(() => window.close());
  runInNewContext("(" + prepareMotion.toString() + ")(options)", {
    window, document: window.document, options: { visual, motion },
  });
  return time => {
    window.__drawIllustration(time);
    return window.document;
  };
}

test("the process marker follows the requested frame, including seeks back from the final step", t => {
  const diagram = draw(t, "process");
  assert.equal(diagram(1).querySelector("li.current").textContent, "End");
  assert.equal(diagram(.5).querySelector("li.current").textContent, "Middle");
  assert.equal(diagram(.5).querySelectorAll("li.visited").length, 1);
  assert.equal(diagram(0).querySelectorAll("li.visited").length, 0);
  assert.equal(diagram(0).querySelector("li.current").textContent, "Start");
});

for (const visual of ["particles", "snow-globe"]) {
  test(visual + " animation disperses and settles with continuous poses at scene boundaries and reproducible seeks", t => {
    const scene = motion => {
      const at = draw(t, visual, motion);
      return time => Array.from(at(time).querySelectorAll("#specks circle"), node =>
        ["cx", "cy"].map(axis => Math.round(Number(node.getAttribute(axis)) * 100) / 100));
    };
    const rest = scene("rest"), stir = scene("stir"), settle = scene("settle"), cycle = scene("cycle");
    const bottom = rest(0), suspended = stir(1);
    assert.ok(bottom.length > 0 && bottom.every(([, y]) => y > 360));
    assert.ok(suspended.some(([, y]) => y < 220));
    assert.deepEqual(stir(0), bottom);
    assert.deepEqual(settle(0), suspended);
    assert.deepEqual(settle(1), bottom);
    assert.deepEqual(cycle(1), bottom);
    assert.deepEqual(cycle(.42), suspended);
    assert.deepEqual(cycle(0), bottom);
    const midway = settle(.5);
    assert.ok(midway.every(([, y], i) => y >= suspended[i][1] && y <= bottom[i][1]));
    assert.deepEqual(settle(1), bottom);
    assert.deepEqual(settle(.5), midway);
  });
}
