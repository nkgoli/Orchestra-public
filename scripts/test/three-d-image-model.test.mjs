/** FR-TOOL-001/004. Image reconstruction is opt-in, local, and fenced by the Task image grant. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { normalizeScene } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { resolveImages } from "../../integrations/acp/browser-runtime/launchers/three-d/images.mjs";

const input = { assetId: "source", revision: 2 };
const part = { id: "urn", shape: "imageModel", position: [0, 0, 0.9], size: [2, 1.9, 1.8], imageModel: input };
const recipe = { title: "Sea glass", objects: [part], camera: { distance: 4.8, azimuth: 20, elevation: 16 } };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

test("only one assigned subject can opt into reconstruction and the recipe contains no executable settings", async t => {
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected download"));
  const call = createSceneTools({});
  for (const change of [{ shape: "box" }, { bevel: 0.1 }, { finish: { coat: 1 } }, { color: "#555555" },
    { imageModel: { ...input, path: "other" } }, { imageModel: { ...input, runtime: "other" } }, { imageModel: null },
    { array: { count: 3, step: [1, 0, 0] } }]) {
    assert.equal((await call("scene_create", { ...recipe, objects: [{ ...part, ...change }] })).code, "THREE_D_INPUT_INVALID");
  }
  assert.equal((await call("scene_create", { ...recipe, objects: [part, { ...part, id: "other" }] })).code,
    "THREE_D_INPUT_INVALID");
  const { sceneId, revision } = await call("scene_create", recipe);
  assert.ok(sceneId);
  assert.equal(normalizeScene(recipe).objects[0].preserveAspect, undefined);
  const { size, ...auto } = part;
  assert.equal(normalizeScene({ ...recipe, objects: [auto] }).objects[0].preserveAspect, true);
  assert.deepEqual((await call("scene_get", { sceneId })).scene, recipe);
  assert.equal((await call("scene_preview", { sceneId, revision })).code, "THREE_D_TASK_OUTPUT_REQUIRED");
});

test("exports verify reconstruction inputs even when review is off and before installing any engine", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "reconstruction-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const path = join(dir, "subject.png"), bytes = pot();
  await writeFile(path, bytes);
  const grant = { ...input, format: "png", path, sha256: digest(bytes) };
  const signal = new AbortController().signal;
  const data = await resolveImages(recipe, [grant], false, signal);
  assert.equal(data.scene.objects[0].imageModel, "input-0.png");
  assert.deepEqual(recipe.objects[0].imageModel, input);
  for (const grants of [[], [{ ...grant, revision: 3 }], [{ ...grant, purpose: "reference" }]]) {
    await assert.rejects(resolveImages(recipe, grants, false, signal), /THREE_D_IMAGE_UNAVAILABLE/u);
  }
  await writeFile(path, "changed");
  const call = createSceneTools({ sceneInputs: [grant], outputRoot: dir, scratch: dir, cache: dir });
  const { sceneId, revision } = await call("scene_create", recipe);
  const { jobId } = await call("scene_export", { sceneId, revision, formats: ["glb"] });
  const result = await call("scene_status", { jobId, waitSeconds: 3 });
  assert.equal(result.code, "THREE_D_IMAGE_UNAVAILABLE");
  assert.deepEqual(await readdir(dir), ["subject.png"]);
});

// Deterministic synthetic PNG with alpha, lighting and a colored lid. No project data.
function pot() {
  const size = 256, stride = size * 4 + 1, bytes = Buffer.alloc(stride * size);
  function oval(cx, cy, w, h, color) {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const a = (x - cx) / w, b = (y - cy) / h;
      if (a*a + b*b > 1) continue;
      const light = Math.max(0, 0.76 * Math.sqrt(1 - a*a - b*b) - 0.3*a - 0.48*b);
      const offset = y * stride + 1 + x*4;
      color.forEach((v, i) => { bytes[offset+i] = Math.min(255, v * (0.46 + 0.66*light) + 80*light**24); });
      bytes[offset+3] = 255;
    }
  }
  oval(128, 144, 99, 87, [33, 167, 162]);
  oval(128, 77, 83, 36, [242, 136, 35]);
  oval(128, 40, 19, 18, [26, 106, 113]);
  function chunk(type, data) {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length);
    out.write(type, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(bytes)), chunk("IEND", Buffer.alloc(0))]);
}

// Explicit opt-in only. The real check can fetch the pinned engines and preserves the result for visual review.
test("local TripoSR reconstructs a colored 3D surface with usable extent on every axis", {
  skip: !process.env.ORCHESTRA_TEST_TRIPOSR_CACHE, timeout: 900_000,
}, async () => {
  const cache = resolve(process.env.ORCHESTRA_TEST_TRIPOSR_CACHE);
  const run = await mkdtemp(join(cache, "..", "reconstruction-"));
  const outputRoot = join(run, "output"), scratch = join(run, "scratch");
  await mkdir(outputRoot);
  await mkdir(scratch);
  const path = join(run, "subject.png"), bytes = pot();
  await writeFile(path, bytes);
  const call = createSceneTools({ outputRoot, scratch, cache,
    sceneInputs: [{ ...input, format: "png", path, sha256: digest(bytes) }] });
  const { sceneId, revision } = await call("scene_create", recipe);
  const { jobId } = await call("scene_export", { sceneId, revision, formats: ["glb", "png", "blend", "web"] });
  let result;
  do {
    result = await call("scene_status", { jobId, waitSeconds: 5 });
  } while (result.state === "running");
  assert.equal(result.state, "completed", result.code);
  assert.ok(result.performanceReport.triangles > 500);
  const file = result.files.find(item => item.path.endsWith("/model.glb"));
  const glb = await readFile(join(run, file.path));
  assert.equal(digest(glb), file.sha256);
  const json = JSON.parse(glb.toString("utf8", 20, 20 + glb.readUInt32LE(12)));
  const { POSITION, COLOR_0 } = json.meshes[0].primitives[0].attributes;
  const { min, max, count } = json.accessors[POSITION];
  assert.equal(json.accessors[COLOR_0].count, count);
  [2, 1.8, 1.9].forEach((v, i) => assert.ok(Math.abs(max[i] - min[i] - v) < 0.001));
  assert.deepEqual(await readdir(scratch), []);
  assert.deepEqual(JSON.parse(await readFile(join(run, file.path, "..", "scene.json"), "utf8")), recipe);
});
