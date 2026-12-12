/** Offline coverage for the publication boundary and self-contained Three.js viewer. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderScene, saveFiles, writeViewer } from "../../integrations/acp/browser-runtime/launchers/three-d/render.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-render-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "output"), scratch = join(root, "scratch"), other = join(root, "other");
  for (const path of [output, scratch, other]) await mkdir(path);
  return { root, output, scratch, other, signal: new AbortController().signal };
}

test("publication copies only named files into a fresh folder with exact byte counts and digests", async t => {
  const { root, output, scratch, signal } = await fixture(t);
  await mkdir(join(scratch, "godot"));
  await writeFile(join(scratch, "preview.png"), "first");
  await writeFile(join(scratch, "godot/model.glb"), "mesh");
  await writeFile(join(scratch, "godot/verify.gd"), "private");
  const names = ["preview.png", "godot/model.glb"];
  const files = await saveFiles(output, scratch, names, signal);
  const folder = files[0].path.slice(0, -names[0].length);
  assert.match(folder, /^output\/three-d\/[a-f0-9-]{36}\/$/u);
  assert.deepEqual(files, ["first", "mesh"].map((data, index) => ({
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
    ["three.module.js", "export * from './three.core.js';"], ["three.core.js", "export const x = 1;"],
    ["BufferGeometryUtils.js", "import 'three';"], ["SkeletonUtils.js", "import 'three';"],
    ["GLTFLoader.js", "import '../utils/BufferGeometryUtils.js'; import '../utils/SkeletonUtils.js';"],
    ["LICENSE", "fixture license"],
  ]) await writeFile(join(other, file), body);
  const mesh = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0xff]);
  await writeFile(join(scratch, "model.glb"), mesh);
  await writeViewer(other, scratch, view, signal);
  const page = await readFile(join(scratch, "index.html"), "utf8");
  assert.ok(!page.includes(title) && !page.includes("invalid.example"));
  assert.ok(page.includes(Buffer.from(view).toString("base64")) && page.includes(mesh.toString("base64")));
  assert.ok(page.includes("fixture license") && page.includes("default-src 'none'"));
  const { imports } = JSON.parse(page.match(/<script type="importmap">(.+)<\/script>/u)[1]);
  assert.equal(Object.keys(imports).length, 5);
  for (const module of Object.values(imports)) {
    assert.match(module, /^data:text\/javascript;base64,/u);
    assert.doesNotMatch(Buffer.from(module.split(",")[1], "base64").toString(), /\.\//u);
  }
});
