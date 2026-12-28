/** FR-TOOL-001/004. Data-only character validation and an optional local Blender round trip. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { normalizeScene, sceneTools, validateInput } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { seaTurtle } from "./three-d-turtle.mjs";

const motion = {
  bones: [
    { id: "Shoulder", head: [-0.55, -0.68, 0.78], tail: [-1.6, -0.55, 0.58] },
    { id: "Wrist", parent: "Shoulder", head: [-1.6, -0.55, 0.58], tail: [-2.4, 0.27, 0.43] },
    { id: "Paddle", head: [0.55, -0.68, 0.78], tail: [2.4, 0.27, 0.43] },
  ],
  bindings: [{ partId: "front-fin", bones: ["Shoulder", "Wrist"] }, { partId: "front-fin-2", bones: ["Paddle"] }],
  shapeKeys: [
    { id: "Smile", partId: "smile", scale: [1.2, 1, 1.6] },
    { id: "Curl", partId: "front-fin", offset: [0, 0, 0.2], center: [-0.75, 0.45, 0], radius: 0.8 },
    { id: "Blink", partId: "eye", scale: [1, 1, 0.1] },
  ],
  clips: [
    { id: "Swim", frames: 48, tracks: [
      { bone: "Shoulder", wave: { amplitude: [22, 0, -12] } },
      { bone: "Wrist", wave: { amplitude: [18, 0, -8], phase: -75 } },
      { bone: "Paddle", rotations: [[0, 0, 0, 0], [12, 22, 0, 10], [36, -22, 0, -10], [48, 0, 0, 0]] },
      { shapeKey: "Smile", weights: [[0, 0], [24, 1], [48, 0]] },
      { shapeKey: "Curl", weights: [[0, 0], [28, 1], [48, 0]] },
    ] },
    { id: "Idle", frames: 24, tracks: [
      { bone: "Shoulder", translations: [[0, 0, 0, 0], [12, 0, 0, 0.1], [24, 0, 0, 0]] },
      { shapeKey: "Blink", weights: [[0, 0], [3, 1], [6, 0], [24, 0]] },
    ] },
  ],
};
const turtle = () => ({ ...seaTurtle(), ...structuredClone(motion) });

const recipe = {
  title: "Swimmer",
  objects: [{ id: "fin", shape: "box", position: [0, 0, 1] }],
  bones: motion.bones.slice(0, 2),
  bindings: [{ partId: "fin", bones: ["Shoulder", "Wrist"] }],
  shapeKeys: [{ id: "Fold", partId: "fin", scale: [1, 1, 0.7] }],
  clips: [{ id: "Swim", frames: 12, tracks: [{ bone: "Wrist", wave: { amplitude: [0, 0, 15] } }] }],
};

test("rig, rigid and flexible parts, shape keys and multiple clips survive the scene tool boundary", async () => {
  const input = turtle();
  const call = createSceneTools({ outputRoot: "granted" }, async (_options, scene, context) => {
    assert.deepEqual(context.recipe, input);
    for (const field of Object.keys(motion)) assert.deepEqual(scene[field], motion[field]);
    return { files: [{ path: "model.glb" }] };
  });
  const { sceneId, revision, partIds } = await call("scene_create", input);
  assert.ok(partIds.includes("front-fin-2"));
  const job = await call("scene_export", { sceneId, revision, formats: ["glb"] });
  const status = await call("scene_status", { jobId: job.jobId, waitSeconds: 2 });
  assert.equal(status.state, "completed");
  const updated = await call("scene_update", { sceneId, revision, changes: { partEdits: [{ id: "smile", name: "Grin" }] } });
  assert.equal(updated.revision, 2);
  const { scene } = await call("scene_get", { sceneId });
  assert.equal(scene.objects.find(p => p.id === "smile").name, "Grin");
  assert.deepEqual(scene.shapeKeys, motion.shapeKeys);
  const cleared = { bones: [], bindings: [], shapeKeys: [], clips: [] };
  assert.equal((await call("scene_update", { ...updated, changes: cleared })).revision, 3);
  assert.deepEqual(normalizeScene({ ...seaTurtle(), ...cleared }), normalizeScene(seaTurtle()));
});

test("broken references, duplicate IDs, unstable topology and executable fields leave the prior draft intact", async () => {
  const call = createSceneTools({});
  const { sceneId, revision } = await call("scene_create", recipe);
  const [root, wrist] = recipe.bones;
  const [key] = recipe.shapeKeys;
  const edit = fields => ({ partEdits: [{ id: "fin", ...fields }] });
  for (const changes of [
    { objects: [{ ...recipe.objects[0], id: "private" }] },
    { bones: [{ ...root, parent: "Wrist" }, wrist] }, { bones: [{ ...root, head: root.tail }, wrist] },
    { bones: [root, { ...wrist, parent: "private" }] }, { bones: [root, wrist, wrist] },
    { bones: [root, { ...wrist, id: "private/path" }] }, { bones: Array(65).fill(root) },
    { bindings: [] }, { bindings: [...recipe.bindings, ...recipe.bindings] },
    { bindings: [{ partId: "fin", bones: ["Wrist", "Wrist"] }] },
    { bindings: [{ partId: "fin", bones: ["private"] }] },
    { shapeKeys: [key, key] }, { shapeKeys: [{ ...key, id: "Basis" }] },
    { shapeKeys: [{ ...key, partId: "private" }] }, { shapeKeys: [{ ...key, scale: [1, 1, 1] }] },
    { shapeKeys: [{ ...key, driver: "private" }] }, { clips: [...recipe.clips, ...recipe.clips] },
    edit({ bevel: 0.05 }), edit({ cutouts: [{ shape: "sphere", offset: [0, 0, 0], size: [1, 1, 1] }] }),
    edit({ array: { count: 2, step: [0, 0, 1] } }),
  ]) {
    const error = await call("scene_update", { sceneId, revision, changes });
    assert.equal(error.code, "THREE_D_INPUT_INVALID");
    assert.doesNotMatch(error.message, /private/u);
  }
  assert.deepEqual(await call("scene_get", { sceneId }), { sceneId, revision, scene: recipe });
});

test("sparse morph deltas name distinct existing control vertices on an indexed mesh only", async () => {
  const call = createSceneTools({});
  const mesh = { shape: "mesh", position: [0, 0, 1], subdivision: 1,
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 1]], triangles: [[0, 1, 2]] };
  const key = { id: "Lift", partId: "mesh", deltas: [[2, 0, 0, 0.5]] };
  const create = shape => call("scene_create", { title: "Lift", objects: [mesh], shapeKeys: [shape] });
  assert.equal((await create(key)).revision, 1);
  for (const change of [{ scale: [2, 1, 1] }, { deltas: [[3, 0, 0, 1]] }, { deltas: [[1.5, 0, 0, 1]] },
    { deltas: [[1, 0, 0, 1], [1, 0, 1, 0]] }, { deltas: [[1, 101, 0, 0]] }, { deltas: [[1, 0, 0, 0]] }])
    assert.equal((await create({ ...key, ...change })).code, "THREE_D_INPUT_INVALID");
  const box = { ...recipe, shapeKeys: [{ ...key, partId: "fin" }] };
  assert.equal((await call("scene_create", box)).code, "THREE_D_INPUT_INVALID");
});

test("keyframes are ordered, bounded, cover the full clip and give each channel a single owner", async () => {
  const call = createSceneTools({});
  const point = [0, 0, 0, 0], end = [12, 10, 0, 0], wave = { amplitude: [0, 5, 0] };
  for (const track of [
    {}, { bone: "Wrist" }, { bone: "private", wave }, { bone: "Wrist", wave, rotations: [point, end] },
    { bone: "Wrist", wave: { ...wave, cycles: 4 } }, { bone: "Wrist", wave: { ...wave, script: "private" } },
    { bone: "Wrist", translations: [point, [12, 200, 0, 0]] },
    { shapeKey: "private", weights: [[0, 0], [12, 1]] }, { shapeKey: "Fold", weights: [[0, 0], [12, 2]] },
    { shapeKey: "Fold", weights: [[0, 0], [12, 1]], bone: "Wrist" }, { shapeKey: "Fold", wave },
    ...[[end], [end, point], [point, point, end], [point, [6, 0, 0, 0]], [point, [5.5, 0, 0, 0], end],
      [point, [12, NaN, 0, 0]]].map(rotations => ({ bone: "Wrist", rotations })),
  ]) {
    const result = await call("scene_create", { ...recipe, clips: [{ id: "Swim", frames: 12, tracks: [track] }] });
    assert.equal(result.code, "THREE_D_INPUT_INVALID");
    assert.doesNotMatch(result.message, /private/u);
  }
  const repeat = Array(2).fill({ bone: "Wrist", wave });
  const duplicate = await call("scene_create", { ...recipe, clips: [{ id: "Swim", frames: 12, tracks: repeat }] });
  assert.match(duplicate.message, /once per clip/u);
  assert.deepEqual((await call("scene_get")).drafts, []);
});

// Explicit opt-in keeps the normal suite offline and independent of installed engines.
const blender = process.env.ORCHESTRA_TEST_BLENDER;
const localOnly = { skip: blender ? false : "Set ORCHESTRA_TEST_BLENDER to the local Blender 4.5 executable" };

async function blenderFixture(t) {
  assert.ok(isAbsolute(blender));
  const { engineEnvironment } = await import("../../integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs");
  const cwd = await mkdtemp(join(tmpdir(), "orchestra-motion-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const run = args => promisify(execFile)(blender, ["--background", "--factory-startup", "--disable-autoexec",
    "--python-use-system-env", "--python-exit-code", "1", ...args],
  { cwd, env: engineEnvironment(cwd), windowsHide: true, timeout: 90_000 });
  const launcher = resolve(import.meta.dirname, "../../integrations/acp/browser-runtime/launchers/three-d");
  return { cwd, run, launcher };
}

test("Blender exports named joint and morph channels and reopens editable actions on control meshes", localOnly, async t => {
  const { cwd, run, launcher } = await blenderFixture(t);
  const input = { ...turtle(), duration: 4 };
  // A static cutout array shares the export with a subdivided, skinned shape key.
  input.objects.push({ id: "rail", shape: "box", position: [0, 3, 1],
    cutouts: [{ shape: "box", offset: [0, 0, 0], size: [0.5, 0.5, 2] }],
    array: { count: 5, step: [1.5, 0, 0] } });
  validateInput(sceneTools.find(tool => tool.name === "scene_create").inputSchema, input);
  const request = { recipe: normalizeScene(input), formats: ["blend", "glb"], preview: false };
  await writeFile(join(cwd, "recipe.json"), JSON.stringify(request));
  await run(["--python", join(launcher, "create-scene.py")]);
  const bytes = await readFile(join(cwd, "model.glb"));
  const end = 20 + bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.subarray(20, end).toString());
  const part = id => gltf.nodes.find(n => n.extras?.orchestraId === id);
  const rail = gltf.meshes[part("rail").mesh].primitives[0];
  const positions = gltf.accessors[rail.attributes.POSITION];
  assert.deepEqual([positions.min[0], positions.max[0]], [-3.5, 3.5]);
  assert.ok(gltf.accessors[rail.indices].count > 5 * 36);
  const fin = part("front-fin"), rigid = part("front-fin-2");
  assert.equal(gltf.skins[fin.skin].joints.length, 3);
  assert.equal(fin.skin, rigid.skin);
  assert.deepEqual(gltf.meshes[fin.mesh].extras.targetNames, ["Curl"]);
  const primitive = gltf.meshes[fin.mesh].primitives[0];
  assert.ok(gltf.accessors[primitive.targets[0].POSITION].max.some(n => n > 0.1));
  const weights = gltf.accessors[primitive.attributes.WEIGHTS_0];
  const offset = end + 8 + (gltf.bufferViews[weights.bufferView].byteOffset ?? 0) + (weights.byteOffset ?? 0);
  assert.equal(weights.componentType, 5126);
  assert.ok(Array.from({ length: weights.count }, (_, i) => bytes.readFloatLE(offset + 16 * i)).some(n => n > 0 && n < 1));
  assert.deepEqual(gltf.animations.map(a => a.name).sort(), ["Idle", "Swim"]);
  const swim = gltf.animations.find(a => a.name === "Swim");
  for (const [node, path] of [[fin, "weights"], [part("smile"), "weights"], [gltf.nodes.find(n => n.name === "Wrist"), "rotation"]]) {
    const channel = swim.channels.find(c => gltf.nodes[c.target.node] === node && c.target.path === path);
    const times = gltf.accessors[swim.samplers[channel.sampler].input];
    assert.deepEqual([times.min[0], times.max[0], times.count], [0, 2, 49]);
  }
  await writeFile(join(cwd, "verify.py"), `
import bpy
import runpy
import sys
scene = bpy.context.scene
parts = {x.get("orchestraId"): x for x in scene.objects}
rig = next(x for x in scene.objects if x.type == "ARMATURE")
fin = parts["front-fin"]
assert [x.type for x in fin.modifiers] == ["SUBSURF", "ARMATURE"]
assert rig.pose.bones["Wrist"].parent.name == "Shoulder"
for frame in [13, 61]:
    scene.frame_set(frame)
    assert rig.pose.bones["Shoulder"].rotation_euler.x > 0.35
    assert fin.data.shape_keys.key_blocks["Curl"].value > 0.4
    assert parts["eye"].data.shape_keys.key_blocks["Blink"].value == 0
rail = parts["rail"]
assert [m.type for m in rail.modifiers] == ["BOOLEAN", "NODES"]
assert all(m.show_viewport and m.show_render for obj in (rail, fin) for m in obj.modifiers)
# Exercise the temporary export state itself. Reading the GLB alone cannot catch repeated
# evaluation of the baked array by Blender's dependency graph during animation sampling.
def vertex_count(obj):
    return len(obj.evaluated_get(bpy.context.evaluated_depsgraph_get()).data.vertices)

bake = runpy.run_path(sys.argv[-1])["_export_mesh"]
for obj in (rail, fin):
    expected = vertex_count(obj)
    bake(obj)
    assert len(obj.data.vertices) == expected == vertex_count(obj)
    assert all(m.show_viewport == (m.type == "ARMATURE") for m in obj.modifiers)
`);
  await run(["scene.blend", "--python", join(cwd, "verify.py"), "--", join(launcher, "motion.py")]);
});

test("Blender review identifies a detached cap and clears the gap after a centered stack", localOnly, async t => {
  const { cwd, run, launcher } = await blenderFixture(t);
  async function measure(base, cap) {
    const recipe = normalizeScene({ title: "Stack", objects: [
      { shape: "loft", sections: [[0, 1, 1, 0, 0], [2, 0.5, 0.5, 0, 0]], position: [0, 0, base] },
      { shape: "cylinder", size: [0.5, 0.5, 0.5], position: [0, 0, cap] },
    ] });
    await writeFile(join(cwd, "recipe.json"), JSON.stringify({ recipe, formats: ["png"], preview: true, review: true }));
    await run(["--python", join(launcher, "create-scene.py")]);
    return JSON.parse(await readFile(join(cwd, "review.json"), "utf8"));
  }
  const separated = await measure(1.5, 3.25);
  assert.deepEqual(separated.partGaps, { z: [2.5, 3] });
  assert.equal(separated.groundGap, 0.5);
  const stacked = await measure(1, 2.25);
  assert.equal(stacked.partGaps, undefined);
  assert.equal(stacked.groundGap, undefined);
});

test("motion review counts topology once, catches a mid-clip dip and fits the sampled orbit", localOnly, async t => {
  const { cwd, run, launcher } = await blenderFixture(t);
  const mover = {
    title: "Stroke", resolution: "640x360", duration: 1,
    camera: { target: [0, 0, 1], azimuth: 0, elevation: 0, distance: 4 },
    objects: [{ id: "block", shape: "box", position: [0, 0, 1] }],
    bones: [{ id: "Root", head: [0, 0, 0], tail: [0, 1, 0] }],
    bindings: [{ partId: "block", bones: ["Root"] }],
    clips: [{ id: "Dip", frames: 24, tracks: [{ bone: "Root",
      translations: [[0, 0, 0, 0], [12, 4, 0, -2], [24, 0, 0, 0]] }] }],
  };
  async function review() {
    const request = { recipe: normalizeScene(mover), formats: ["png"], preview: true, review: true };
    await writeFile(join(cwd, "recipe.json"), JSON.stringify(request));
    await run(["--python", join(launcher, "create-scene.py")]);
    return JSON.parse(await readFile(join(cwd, "review.json"), "utf8"));
  }

  const initial = await review();
  assert.equal(initial.poseSamples, 9);
  assert.equal(initial.triangles, 12);
  assert.deepEqual(initial.dimensions, [5, 1, 3]);
  assert.equal(initial.belowGround, true);
  assert.ok(Math.abs(initial.lift - 1.5) < 1e-5);
  assert.equal(initial.clipped, true);
  assert.ok(initial.fitDistance > mover.camera.distance && initial.fitDistance < 10);
  mover.camera.distance = initial.fitDistance;
  const fitted = await review();
  assert.equal(fitted.clipped, false);
  assert.equal(fitted.fitDistance, undefined);
  assert.deepEqual(fitted.dimensions, initial.dimensions);
});
