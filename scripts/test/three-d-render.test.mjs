/** Offline coverage for Blender jobs, the publication boundary and the self-contained Three.js viewer. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { renderScene, saveFiles, writeViewer } from "../../integrations/acp/browser-runtime/launchers/three-d/render.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-render-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "output"), scratch = join(root, "scratch"), other = join(root, "other");
  for (const path of [output, scratch, other]) await mkdir(path);
  return { root, output, scratch, other, signal: new AbortController().signal };
}

// Intercept only this fresh module's engine boundary. The real scratch, cancellation,
// receipt and publication paths run without a network request or a local Blender install.
async function renderer(t) {
  const paths = await fixture(t);
  const url = new URL("../../integrations/acp/browser-runtime/launchers/three-d/render.mjs", import.meta.url);
  url.searchParams.set("fixture", paths.root);
  const stub = pathToFileURL(join(paths.root, "engine.mjs"));
  await writeFile(stub, `
    export const engine = {};
    export const ensureEngine = name => {
      if (name !== "blender") throw new Error("unexpected engine");
      return process.execPath;
    };
    export const engineEnvironment = () => ({});
    export const spawn = (...args) => engine.start(...args);
  `);
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === url.href && ["./dependencies.mjs", "node:child_process"].includes(name))
        return { url: stub.href, shortCircuit: true };
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { renderScene: render } = await import(url);
  const { engine } = await import(stub);
  const requests = [], stages = [], outputs = { "review.png": "sheet", "render.png": "still" };
  engine.start = (executable, args, options) => {
    assert.equal(executable, process.execPath);
    assert.ok(args.includes("--disable-autoexec"));
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    requests.push(JSON.parse(readFileSync(join(options.cwd, "recipe.json"), "utf8")));
    for (const [name, bytes] of Object.entries(outputs)) writeFileSync(join(options.cwd, name), bytes);
    child.kill = () => child.emit("close", null);
    queueMicrotask(() => engine.onRender ? engine.onRender() : child.emit("close", 0));
    return child;
  };
  const run = (context = {}, scene = {}, sceneInputs = []) => render({ outputRoot: paths.output, scratch: paths.scratch, sceneInputs }, scene, {
    signal: paths.signal, progress: stage => stages.push(stage), mode: "preview", review: true, ...context,
  });
  return { ...paths, engine, run, requests, stages, outputs };
}

const metrics = { triangles: 96, dimensions: [3, 1.5, 2], belowGround: false, clipped: true };
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);

test("a review uses one Blender request, publishes only the sheet and returns bounded review data", async t => {
  const { run, requests, stages, outputs, root, scratch } = await renderer(t);
  outputs["review.json"] = JSON.stringify({ ...metrics, private: "discard" });
  outputs["review.jpg"] = jpeg;
  const result = await run({ formats: ["godot", "mp4"] });
  assert.deepEqual(requests, [{ recipe: {}, formats: ["png"], preview: true, review: true }]);
  assert.deepEqual(stages, ["rendering_blender", "saving"]);
  assert.deepEqual(result.reviewMetrics, metrics);
  assert.equal(result.previewJpeg, jpeg.toString("base64"));
  assert.equal(result.files.length, 1);
  const path = join(root, result.files[0].path);
  assert.deepEqual(await readdir(dirname(path)), ["review.png"]);
  assert.equal(await readFile(path, "utf8"), "sheet");
  assert.deepEqual(await readdir(scratch), []);
});

test("review advice uses only valid measured scores and ignores unsolicited reference data", async t => {
  const { run, outputs } = await renderer(t);
  const quality = { score: 49, composition: 0, lighting: 40, materials: 60, proportions: 96 };
  outputs["review.json"] = JSON.stringify({ ...metrics, quality: { ...quality, advice: ["private"], extra: "private" },
    referenceMatch: { score: 99, silhouette: 100, color: 97, proportions: 100 } });
  const report = (await run()).reviewMetrics;
  assert.equal(report.referenceMatch, undefined);
  assert.equal(report.quality.proportionBasis, "orthographic");
  assert.equal(report.quality.composition, 0);
  assert.match(report.quality.advice[0], /framing/u);
  assert.match(report.quality.advice[1], /intensity/u);
  assert.doesNotMatch(JSON.stringify(report), /private/u);
  for (const value of [101, -1, 1.5, "private", null]) {
    outputs["review.json"] = JSON.stringify({ ...metrics, quality: { ...quality, materials: value } });
    assert.deepEqual((await run()).reviewMetrics, metrics);
  }
  outputs["review.json"] = JSON.stringify({ ...metrics, quality: { unavailable: "camera", text: "private" } });
  const offscreen = (await run()).reviewMetrics.quality;
  assert.equal(offscreen.unavailable, "camera");
  assert.equal(offscreen.score, undefined);
  assert.match(offscreen.advice[0], /Frame/u);
  assert.doesNotMatch(JSON.stringify(offscreen), /private/u);
});

test("a direct review with an assigned image selects nine views and only forwards known scores", async t => {
  const { run, requests, outputs, root } = await renderer(t);
  const reference = { assetId: "assigned", revision: 2 };
  const path = join(root, "source.png");
  const bytes = await readFile(new URL("../../app/src-tauri/icons/128x128.png", import.meta.url));
  await writeFile(path, bytes);
  const grant = { ...reference, path, format: "png", sha256: createHash("sha256").update(bytes).digest("hex") };
  const quality = { score: 92, composition: 100, lighting: 91, materials: 97, proportions: 80 };
  const referenceMatch = { score: 60, silhouette: 40, color: 80, proportions: 80, advice: ["secret"] };
  outputs["review.json"] = JSON.stringify({ ...metrics, quality, referenceMatch, clipped: false });
  const result = await run({}, { reference }, [grant]);
  assert.equal(requests[0].inspection, true);
  assert.equal(result.reviewMetrics.quality.proportionBasis, "reference");
  assert.equal(result.reviewMetrics.referenceMatch.score, 60);
  assert.match(result.reviewMetrics.referenceMatch.advice[0], /outline/u);
  assert.doesNotMatch(JSON.stringify(result), /secret|source\.png/u);
  outputs["review.json"] = JSON.stringify({ ...metrics, quality, referenceMatch: { unavailable: "reference" } });
  const unavailable = await run({}, { reference }, [grant]);
  assert.match(unavailable.reviewMetrics.referenceMatch.advice[0], /margin/u);
  assert.equal(unavailable.reviewMetrics.quality.proportionBasis, "orthographic");
});

test("placement checks pass only bounded, ordered gap coordinates", async t => {
  const { run, outputs } = await renderer(t);
  outputs["review.json"] = JSON.stringify({ ...metrics, groundGap: 0.64,
    partGaps: { x: [5, 2], y: [0, "private"], z: [2.26, 2.95], other: [2, 3] } });
  assert.deepEqual((await run()).reviewMetrics, { ...metrics, groundGap: 0.64, partGaps: { z: [2.26, 2.95] } });
});

test("a refinement renders once more, publishes only verified corrections and discards failed trials", async t => {
  const { run, requests, stages, outputs, root, engine, scratch } = await renderer(t);
  const stage = join(root, "output");
  outputs["review.json"] = JSON.stringify(metrics);
  const unchanged = await run({ propose: () => ({ scene: {}, checkCurrent: () => assert.fail("still clipped") }) });
  assert.equal(requests.length, 2);
  assert.equal(unchanged.refinedFrom, undefined);
  assert.equal(unchanged.reviewMetrics.clipped, true);
  const retry = engine.start;
  engine.start = (...args) => {
    if (requests.length === 3) {
      outputs["review.json"] = JSON.stringify({ ...metrics, clipped: false });
      outputs["review.png"] = "corrected";
    }
    return retry(...args);
  };
  const result = await run({ propose: () => ({ scene: { camera: { distance: 5 } }, checkCurrent() {} }) });
  assert.equal(requests.length, 4);
  assert.equal(requests[3].recipe.camera.distance, 5);
  assert.equal(result.refinedFrom.clipped, true);
  assert.equal(result.reviewMetrics.clipped, false);
  assert.equal(await readFile(join(root, result.files[0].path), "utf8"), "corrected");
  assert.equal(await readFile(join(root, unchanged.files[0].path), "utf8"), "sheet");
  assert.equal((await readdir(join(stage, "three-d"))).length, 2);
  assert.deepEqual(await readdir(scratch), []);
  assert.equal(stages.filter(s => s === "saving").length, 2);
});

test("normal preview and PNG export keep their camera-only files and omit review data", async t => {
  const { run, requests } = await renderer(t);
  const preview = await run({ review: undefined });
  const still = await run({ mode: "export", formats: ["png"] });
  for (const [result, name] of [[preview, "preview.png"], [still, "render.png"]]) {
    assert.deepEqual(Object.keys(result), ["files"]);
    assert.equal(result.files.length, 1);
    assert.ok(result.files[0].path.endsWith("/" + name));
  }
  assert.deepEqual(requests.map(request => request.review), [false, false]);
});

test("a missing, truncated, mislabeled or oversized inline JPEG leaves the review PNG available", async t => {
  const { run, outputs } = await renderer(t);
  outputs["review.json"] = JSON.stringify(metrics);
  for (const bytes of [null, jpeg.subarray(0, -1), "not JPEG", Buffer.concat([jpeg, Buffer.alloc(384 * 1024), jpeg])]) {
    if (bytes) outputs["review.jpg"] = bytes;
    const result = await run();
    assert.equal(result.previewJpeg, undefined);
    assert.deepEqual(result.reviewMetrics, metrics);
    assert.ok(result.files[0].path.endsWith("/review.png"));
  }
});

test("invalid measurements or cancelled rendering leave neither published files nor scratch data", async t => {
  const { run, outputs, scratch, output, engine } = await renderer(t);
  for (const value of ["{", " ".repeat(1025), JSON.stringify({ ...metrics, dimensions: [0, 0, -1] }),
    JSON.stringify({ ...metrics, triangles: 1.5 }), JSON.stringify({ ...metrics, clipped: "no" })]) {
    outputs["review.json"] = value;
    await assert.rejects(run(), /THREE_D_OUTPUT_INVALID/u);
  }
  const controller = new AbortController(), reason = new Error("cancelled");
  engine.onRender = () => controller.abort(reason);
  await assert.rejects(run({ signal: controller.signal }), error => error === reason);
  assert.deepEqual(await readdir(output), []);
  assert.deepEqual(await readdir(scratch), []);
});

test("publication copies only named files into a fresh folder with exact byte counts and digests", async t => {
  const { root, output, scratch, signal } = await fixture(t);
  await mkdir(join(scratch, "godot"));
  await writeFile(join(scratch, "preview.png"), "first");
  await writeFile(join(scratch, "godot/model.glb"), "mesh");
  await writeFile(join(scratch, "godot/verify.gd"), "private");
  await writeFile(join(scratch, "scene.blend"), "editable");
  const names = ["preview.png", "godot/model.glb", "scene.blend"];
  const files = await saveFiles(output, scratch, names, signal);
  const folder = files[0].path.slice(0, -names[0].length);
  assert.match(folder, /^output\/three-d\/[a-f0-9-]{36}\/$/u);
  assert.deepEqual(files, ["first", "mesh", "editable"].map((data, index) => ({
    path: folder + names[index], bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"),
  })));
  assert.deepEqual(await readdir(join(root, folder, "godot")), ["model.glb"]);
  await writeFile(join(scratch, "preview.png"), "second");
  const [latest] = await saveFiles(output, scratch, ["preview.png"], signal);
  assert.notEqual(latest.path, files[0].path);
  assert.equal(await readFile(join(root, files[0].path), "utf8"), "first");
  assert.equal(await readFile(join(root, latest.path), "utf8"), "second");
});

test("a missing, empty, duplicate or non-deliverable file leaves no partial result or private staging folder", async t => {
  const { output, scratch, signal } = await fixture(t);
  await writeFile(join(scratch, "render.png"), "image");
  await writeFile(join(scratch, "model.glb"), "");
  for (const name of ["../asset.glb", "render.png", "godot/verify.gd", "model.glb", "scene.blend"]) {
    await assert.rejects(saveFiles(output, scratch, ["render.png", name], signal), /THREE_D_OUTPUT_|ENOENT/u);
  }
  assert.deepEqual(await readdir(join(output, "three-d")), []);
  assert.deepEqual((await readdir(scratch)).sort(), ["model.glb", "render.png"]);
});

test("an output junction is refused before any engine setup or asset publication", async t => {
  const { output, scratch, other, signal } = await fixture(t);
  await symlink(other, join(output, "three-d"), "junction");
  await writeFile(join(scratch, "asset.glb"), "fixture");
  await assert.rejects(renderScene({ outputRoot: output, scratch }, {}, { signal }), /THREE_D_OUTPUT_UNSAFE/u);
  await assert.rejects(saveFiles(output, scratch, ["asset.glb"], signal), /THREE_D_OUTPUT_UNSAFE/u);
  assert.deepEqual(await readdir(other), []);
});

test("linked input trees and hardlinked engine files are never copied to Task Output", async t => {
  const { output, scratch, other, signal } = await fixture(t);
  await writeFile(join(other, "model.glb"), "private");
  await link(join(other, "model.glb"), join(scratch, "model.glb"));
  await symlink(other, join(scratch, "godot"), "junction");
  for (const name of ["model.glb", "godot/model.glb"]) {
    await assert.rejects(saveFiles(output, scratch, [name], signal), /THREE_D_OUTPUT_UNSAFE/u);
  }
  assert.deepEqual(await readdir(join(output, "three-d")), []);
});

test("cancellation preserves the original error and installs or publishes nothing", async t => {
  const { output, scratch } = await fixture(t);
  const error = new Error("THREE_D_CANCELLED"), signal = AbortSignal.abort(error);
  await assert.rejects(renderScene({ outputRoot: output, scratch }, {}, { signal }), reason => reason === error);
  await assert.rejects(saveFiles(output, scratch, ["preview.png"], signal), reason => reason === error);
  assert.deepEqual(await readdir(output), []);
});

test("the offline viewer embeds local modules, model and license, keeping user text out of markup", async t => {
  const { scratch, other, signal } = await fixture(t);
  const title = "</script><img src='https://invalid.example/'>", view = JSON.stringify({ title });
  for (const [file, body] of [
    ["three.module.js", "export * from './three.core.js';"], ["three.core.js", "console.log('fixture module </script>'); export const x = 1;"],
    ["BufferGeometryUtils.js", "import 'three';"], ["SkeletonUtils.js", "import 'three';"],
    ["GLTFLoader.js", "import '../utils/BufferGeometryUtils.js'; import '../utils/SkeletonUtils.js'; export class GLTFLoader {}"],
    ["LICENSE", "fixture license"],
  ]) await writeFile(join(other, file), body);
  const mesh = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0xff]);
  await writeFile(join(scratch, "model.glb"), mesh);
  await writeViewer(other, scratch, view, signal);
  const page = await readFile(join(scratch, "index.html"), "utf8");
  assert.ok(!page.includes(title) && !page.includes("invalid.example"));
  assert.ok(page.includes(Buffer.from(view).toString("base64")) && page.includes(mesh.toString("base64")));
  assert.ok(page.includes("fixture license") && page.includes("default-src 'none'"));
  assert.match(page, /script-src 'unsafe-inline';/u);
  assert.doesNotMatch(page, /type="importmap"|data:text\/javascript|<script[^>]*\bsrc=/iu);
  assert.equal(page.match(/<script\b/giu).length, 1);
  assert.equal(page.match(/<\/script>/giu).length, 1);
  assert.match(page, /fixture module/u);
  assert.doesNotMatch(page, /VIEWER_SCRIPT|MODEL_DATA|VIEW_DATA|import ['"]three/u);
});

test("viewer rejects imports outside the pinned engine files without writing a partial page", async t => {
  const { scratch, other, signal } = await fixture(t);
  await writeFile(join(other, "three.module.js"), "import './unlisted.js';");
  await writeFile(join(other, "unlisted.js"), "export const x = 1;");
  await writeFile(join(other, "GLTFLoader.js"), "export class GLTFLoader {}");
  await writeFile(join(other, "LICENSE"), "fixture license");
  await writeFile(join(scratch, "model.glb"), "glTF");
  await assert.rejects(writeViewer(other, scratch, "{}", signal), /THREE_D_VIEWER_BUNDLE_FAILED/u);
  assert.deepEqual(await readdir(scratch), ["model.glb"]);
});
