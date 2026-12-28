/** FR-TOOL-001/004. Offline checks for local GLB packing, integrity and scratch-file safety. */
import assert from "node:assert/strict";
import { link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { optimizeModel } from "../../integrations/acp/browser-runtime/launchers/three-d/optimize.mjs";

const signal = new AbortController().signal;
const align = size => Math.ceil(size / 4) * 4;
function encode(model, data) {
  const text = Buffer.from(JSON.stringify(model)), end = 20 + align(text.length);
  const bytes = Buffer.alloc(end + 8 + data.length);
  bytes.write("glTF");
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(end - 20, 12);
  bytes.write("JSON", 16);
  text.copy(bytes, 20);
  bytes.fill(0x20, 20 + text.length, end);
  bytes.writeUInt32LE(data.length, end);
  bytes.write("BIN", end + 4);
  data.copy(bytes, end + 8);
  return bytes;
}

function sample(change = () => {}) {
  const chunks = [], bufferViews = [];
  let length = 0;
  function view(bytes) {
    const result = bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length }) - 1;
    length += align(bytes.length);
    chunks.push(bytes, Buffer.alloc(align(bytes.length) - bytes.length));
    return result;
  }
  function floats(items) {
    const bytes = Buffer.alloc(4 * items.length);
    items.forEach((n, i) => bytes.writeFloatLE(n, 4 * i));
    return view(bytes);
  }
  const position = () => ({ type: "VEC3", count: 3, componentType: 5126, bufferView: floats([0, 0, 0, 1, 0, 0, 0, 1, 0]) });
  const indices = () => ({ type: "SCALAR", count: 3, componentType: 5121, bufferView: view(Buffer.from([0, 1, 2])) });
  const accessors = [position(), indices(), position(), indices(),
    { type: "VEC3", count: 3, componentType: 5126, sparse: { count: 1,
      indices: { componentType: 5121, bufferView: view(Buffer.from([2])) },
      values: { bufferView: floats([0, 0, 0.5]) } } },
    { type: "SCALAR", count: 2, componentType: 5126, bufferView: floats([0, 1]) },
    { type: "SCALAR", count: 2, componentType: 5126, bufferView: floats([0.5, 1]) },
    { type: "MAT4", count: 1, componentType: 5126, bufferView: floats([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
  ];
  const images = [{ mimeType: "image/png", bufferView: view(Buffer.from([0x89, 0x50, 0x4e, 0x47])) }];
  const model = {
    asset: { version: "2.0" }, accessors, bufferViews, buffers: [{ byteLength: length }], images, textures: [{ source: 0 }],
    materials: [0, 1].map(i => ({ name: "Finish_" + i, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } })),
    meshes: [0, 1].map(i => ({ name: "Geometry_" + i, extras: { targetNames: ["Fold"] },
      primitives: [{ attributes: { POSITION: 2 * i }, indices: 2 * i + 1, material: i, targets: [{ POSITION: 4 }] }] })),
    nodes: [{ mesh: 0, extras: { orchestraId: "privateA" } }, { mesh: 1, translation: [1, 0, 0], extras: { orchestraId: "privateB" } },
      { name: "Bone" }], skins: [{ joints: [2], inverseBindMatrices: 7 }],
    animations: [{ name: "privateClip", samplers: [{ input: 5, output: 6 }],
      channels: [{ sampler: 0, target: { node: 1, path: "weights" } }] }],
    scenes: [{ nodes: [0, 1, 2] }], scene: 0,
  };
  const data = Buffer.concat(chunks);
  change(model, data);
  return encode(model, data);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "orchestra-pack-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "model.glb");
  const run = async (bytes, quality = "auto") => {
    await writeFile(file, bytes);
    return optimizeModel(file, quality, signal);
  };
  return { root, file, run };
}

test("auto and mobile share bytes, geometry and materials while preserving node identities and animation references", async t => {
  const { file, root, run } = await fixture(t);
  for (const quality of ["auto", "mobile"]) {
    const original = sample(), result = await run(original, quality);
    const bytes = await readFile(file);
    assert.deepEqual(result, { beforeBytes: original.length, afterBytes: bytes.length, triangles: 2, meshes: 1, materials: 1, clips: 1 });
    assert.ok(bytes.length < original.length);
    const end = 20 + bytes.readUInt32LE(12);
    const packed = JSON.parse(bytes.subarray(20, end).toString());
    const offset = view => end + 8 + packed.bufferViews[view].byteOffset;
    assert.deepEqual(packed.nodes.map(node => node.extras?.orchestraId), ["privateA", "privateB", undefined]);
    assert.deepEqual(packed.nodes[1].translation, [1, 0, 0]);
    assert.equal(packed.nodes[1].mesh, 0);
    const morph = packed.accessors[packed.meshes[0].primitives[0].targets[0].POSITION];
    assert.equal(bytes[offset(morph.sparse.indices.bufferView)], 2);
    assert.equal(bytes.readFloatLE(offset(morph.sparse.values.bufferView) + 8), 0.5);
    assert.equal(bytes[offset(packed.images[0].bufferView)], 0x89);
    const clip = packed.animations[0], sampler = clip.samplers[0];
    assert.equal(clip.channels[0].target.node, 1);
    assert.equal(bytes.readFloatLE(offset(packed.accessors[sampler.input].bufferView)), 0);
    assert.equal(bytes.readFloatLE(offset(packed.accessors[sampler.output].bufferView)), 0.5);
    assert.equal(packed.accessors[packed.skins[0].inverseBindMatrices].type, "MAT4");
    assert.equal((await optimizeModel(file, quality, signal)).afterBytes, bytes.length);
    assert.deepEqual(await readFile(file), bytes);
  }
  assert.deepEqual(await readdir(root), ["model.glb"]);
});

test("full mode and unsupported extension indices retain every original byte", async t => {
  const { file, run } = await fixture(t);
  for (const [mode, source] of [["full", sample()], ["auto", sample(model => { model.extensionsUsed = ["KHR_materials_variants"]; })]]) {
    assert.deepEqual(await run(source, mode), { beforeBytes: source.length, afterBytes: source.length,
      triangles: 2, meshes: 2, materials: 2, clips: 1 });
    assert.deepEqual(await readFile(file), source);
  }
});

test("lookalikes with different bytes, material properties or morph metadata stay separate", async t => {
  const { run } = await fixture(t);
  assert.equal((await run(sample((m, data) => data.writeFloatLE(0.5, m.bufferViews[2].byteOffset)))).meshes, 2);
  assert.equal((await run(sample(m => { m.meshes[1].extras.targetNames = ["Smile"]; }))).meshes, 2);
  const different = await run(sample(m => { m.materials[1].alphaMode = "BLEND"; }));
  assert.equal(different.materials, 2);
  assert.equal(different.meshes, 2);
});

test("malformed GLB storage, indices, animation references and external resources fail without replacing the source", async t => {
  const { run, file } = await fixture(t);
  for (const change of [
    m => { m.buffers[0].uri = "private"; }, m => { m.buffers[0].byteLength += 4; },
    m => { m.bufferViews[0].byteOffset = 1; }, m => { m.bufferViews[0].byteStride = 16; },
    m => { m.accessors[0].count = 1000; }, m => { m.accessors[0].componentType = 9999; },
    m => { m.accessors[4].sparse.values.bufferView = 30; }, (m, b) => { b[m.bufferViews[4].byteOffset] = 3; },
    m => { m.images[0].bufferView = 99; }, m => { m.meshes[0].primitives[0].material = 7; },
    m => { m.nodes[0].mesh = -1; }, m => { m.skins[0].joints = [5]; },
    m => { m.animations[0].channels[0].target.node = 8; }, m => { m.animations[0].samplers[0].input = 0; },
    (m, b) => { b[m.bufferViews[1].byteOffset] = 4; },
  ]) {
    const bad = sample(change);
    await assert.rejects(run(bad), { message: "THREE_D_OUTPUT_INVALID" });
    assert.deepEqual(await readFile(file), bad);
  }
  const corrupt = sample();
  corrupt[20] = 0;
  for (const bad of [Buffer.alloc(0), corrupt, sample().subarray(0, -4)])
    await assert.rejects(run(bad), { message: "THREE_D_OUTPUT_INVALID" });
});

test("cancellation, hardlinks and existing staging files cannot overwrite unrelated work", async t => {
  const { root, file } = await fixture(t);
  const bytes = sample(), reason = new Error("cancelled");
  await writeFile(file, bytes);
  await assert.rejects(optimizeModel(file, "auto", AbortSignal.abort(reason)), error => error === reason);
  await writeFile(file + ".packed", "other");
  await assert.rejects(optimizeModel(file, "auto", signal), { code: "EEXIST" });
  assert.equal(await readFile(file + ".packed", "utf8"), "other");
  await link(file, join(root, "linked"));
  await assert.rejects(optimizeModel(file, "mobile", signal), { message: "THREE_D_OUTPUT_INVALID" });
  assert.deepEqual(await readFile(file), bytes);
});
