/** FR-TOOL-001/004. Check data-only collision recipes and opt in to an offline Blender/GLB playback test. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { normalizeScene, sceneTools, validateInput } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { optimizeModel } from "../../integrations/acp/browser-runtime/launchers/three-d/optimize.mjs";

const ball = { id: "ball", shape: "sphere", position: [0, 0, 3] };
const pad = { id: "pad", shape: "box", position: [0, 0, 0.25], size: [2, 2, 0.5] };
const moving = { partId: "ball", type: "dynamic", restitution: 0.9 };
const support = { partId: "pad", type: "static", restitution: 0.85 };
const bounce = { title: "Bounce", duration: 2, resolution: "640x360", objects: [ball, pad], physics: { bodies: [moving, support] } };
const joint = { type: "hinge", a: "ball", b: "pad", pivot: [0, 0, 2], axis: "y" };
const schema = sceneTools.find(tool => tool.name === "scene_create").inputSchema;

test("physics is optional, keyed by part ID and duration, and can be cleared without changing the authored draft", async () => {
  const call = createSceneTools({});
  const { sceneId, revision } = await call("scene_create", bounce);
  assert.equal(revision, 1);
  const scene = normalizeScene(bounce);
  assert.deepEqual(scene.clips, [{ id: "Physics", frames: 48, tracks: [] }]);
  assert.equal(scene.physics.gravity, 9.81);
  assert.deepEqual(scene.physics.bodies[0], { ...moving, collider: "sphere", mass: 1, friction: 0.5 });
  assert.equal(scene.physics.bodies[1].collider, "box");
  assert.deepEqual((await call("scene_get", { sceneId })).scene, bounce);
  const changed = await call("scene_update", { sceneId, revision,
    changes: { objects: [pad, ball], duration: 1, physics: { ...bounce.physics, constraints: [joint] } } });
  const next = normalizeScene((await call("scene_get", { sceneId })).scene);
  assert.equal(next.clips[0].frames, 24);
  assert.equal(next.physics.bodies[0].collider, "sphere");
  assert.deepEqual(next.physics.constraints, [joint]);
  assert.equal((await call("scene_update", { ...changed, changes: { physics: { bodies: [] } } })).revision, 3);
  const cleared = normalizeScene((await call("scene_get", { sceneId })).scene);
  const { physics, ...rest } = bounce;
  assert.deepEqual(cleared, normalizeScene({ ...rest, objects: [pad, ball], duration: 1 }));
});

test("a hanging body anchored to a support keeps the camera on the object, even without a floor", () => {
  const scene = { ...bounce, ground: "none", duration: 5 };
  const fixed = normalizeScene({ ...scene, physics: { ...bounce.physics, constraints: [joint] } });
  assert.deepEqual(fixed.camera, normalizeScene({ ...scene, physics: { bodies: [] } }).camera);
  assert.ok(normalizeScene(scene).camera.distance > fixed.camera.distance * 5);
});

test("invalid bodies, joint endpoints and modifiers leave the previous revision intact", async () => {
  const call = createSceneTools({});
  const { sceneId, revision } = await call("scene_create", bounce);
  const withBody = patch => ({ physics: { bodies: [{ ...moving, ...patch }, support] } });
  const withJoints = (...constraints) => ({ physics: { ...bounce.physics, constraints } });
  const changeBall = patch => ({ objects: [{ ...ball, ...patch }, pad] });
  for (const changes of [
    { physics: { bodies: [support] } }, { physics: { bodies: [moving, moving] } },
    { physics: { bodies: [moving, { ...support, mass: 1 }] } }, { physics: { bodies: Array(33).fill(moving) } },
    { physics: { ...bounce.physics, gravity: -1 } }, { physics: { ...bounce.physics, gravity: 31 } },
    { physics: { ...bounce.physics, private: "private" } }, { ground: "none", duration: 12 },
    withBody({ mass: 0 }), withBody({ mass: Infinity }), withBody({ friction: 2 }), withBody({ restitution: -0.1 }),
    withBody({ collider: "private" }), withBody({ script: "private" }), withBody({ partId: "private" }),
    withJoints({ ...joint, b: "private" }), withJoints({ ...joint, b: joint.a }), withJoints({ ...joint, axis: "private" }),
    withJoints(joint, { ...joint, a: joint.b, b: joint.a }), withJoints({ ...joint, type: "point" }),
    withJoints({ ...joint, pivot: [101, 0, 0] }), withJoints(...Array(17).fill(joint)),
    changeBall({ size: [1, 0.01, 1] }), { ...changeBall({ size: [1, 1, 2] }), ...withBody({ collider: "sphere" }) },
    changeBall({ array: { count: 2, step: [1, 0, 0] } }),
    changeBall({ cutouts: [{ shape: "box", offset: [0, 0, 0], size: [0.1, 0.2, 0.4] }] }),
    { objects: [ball] }, { shapeKeys: [{ id: "Flatten", partId: "ball", scale: [1, 1, 0.8] }] },
    { bones: [{ id: "Root", head: [0, 0, 0], tail: [0, 1, 0] }], bindings: [{ partId: "ball", bones: ["Root"] }] },
  ]) {
    const result = await call("scene_update", { sceneId, revision, changes });
    assert.equal(result.code, "THREE_D_INPUT_INVALID");
    assert.doesNotMatch(result.message, /private/u);
  }
  assert.deepEqual(await call("scene_get", { sceneId }), { sceneId, revision, scene: bounce });
});

test("collision defaults, explicit proxy shapes and unrelated character clips survive normalization", async () => {
  const recipe = {
    ...bounce,
    objects: [...bounce.objects, { id: "puck", shape: "cylinder", position: [3, 0, 2], size: [1, 1, 0.5] },
      { id: "cone", shape: "cone", position: [-3, 0, 2] }, { id: "face", shape: "box", position: [0, 4, 1] }],
    physics: { gravity: 0, bodies: [...bounce.physics.bodies, { partId: "puck", type: "dynamic" }, { partId: "cone", type: "dynamic" }],
      constraints: [{ type: "point", a: "puck", b: "pad", pivot: [1, 0, 1] }, { type: "fixed", a: "cone", b: "puck", pivot: [0, 0, 2] }] },
    shapeKeys: [{ id: "Smile", partId: "face", scale: [1, 1.2, 1] }],
    clips: [{ id: "Idle", frames: 24, tracks: [{ shapeKey: "Smile", weights: [[0, 0], [12, 1], [24, 0]] }] }],
  };
  validateInput(schema, recipe);
  const scene = normalizeScene(recipe);
  assert.deepEqual(scene.clips.map(c => c.id), ["Physics", "Idle"]);
  assert.equal(scene.physics.gravity, 0);
  assert.deepEqual(scene.physics.bodies.map(b => b.collider), ["sphere", "box", "cylinder", "convexHull"]);
  const call = createSceneTools({});
  assert.equal((await call("scene_create", recipe)).revision, 1);
  assert.equal((await call("scene_create", { ...recipe, clips: [{ ...recipe.clips[0], id: "Physics" }] })).code, "THREE_D_INPUT_INVALID");
});

const blender = process.env.ORCHESTRA_TEST_BLENDER;

test("Blender bakes contacts and a hinge into one scrub-ready GLB action, and review samples the motion", {
  skip: blender ? false : "Set ORCHESTRA_TEST_BLENDER to the local Blender 4.5 executable",
}, async t => {
  assert.ok(isAbsolute(blender));
  const { engineEnvironment } = await import("../../integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs");
  const cwd = await mkdtemp(join(tmpdir(), "orchestra-rigid-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const run = args => promisify(execFile)(blender, ["--background", "--factory-startup", "--disable-autoexec",
    "--python-use-system-env", "--python-exit-code", "1", ...args],
  { cwd, env: engineEnvironment(cwd), windowsHide: true, timeout: 90_000 });
  const input = { ...bounce, objects: [...bounce.objects,
    { id: "anchor", shape: "box", position: [4, 0, 3], size: [0.1, 0.1, 0.1] },
    { id: "arm", shape: "box", position: [5, 0, 3], size: [2, 0.2, 0.2] },
    { id: "cube", shape: "box", position: [-3, 0, 2] }],
    physics: { bodies: [...bounce.physics.bodies, { partId: "anchor", type: "static" },
      { partId: "arm", type: "dynamic" }, { partId: "cube", type: "dynamic" }],
    constraints: [{ type: "hinge", a: "anchor", b: "arm", pivot: [4, 0, 3], axis: "y" }] } };
  validateInput(schema, input);
  const recipe = normalizeScene(input);
  const build = async options => {
    await writeFile(join(cwd, "recipe.json"), JSON.stringify({ recipe, ...options }));
    await run(["--python", resolve(import.meta.dirname, "../../integrations/acp/browser-runtime/launchers/three-d/create-scene.py")]);
  };
  await build({ formats: ["blend", "glb"], preview: false });
  const file = join(cwd, "model.glb");
  const stats = await optimizeModel(file, "auto", new AbortController().signal);
  assert.equal(stats.clips, 1);
  const bytes = await readFile(file);
  const end = 20 + bytes.readUInt32LE(12);
  const gltf = JSON.parse(bytes.subarray(20, end));
  const clip = gltf.animations[0];
  assert.equal(clip.name, "Physics");
  assert.equal(gltf.nodes.length, input.objects.length);
  function translations(id) {
    const channel = clip.channels.find(c => c.target.path === "translation" && gltf.nodes[c.target.node].extras.orchestraId === id);
    const sampler = clip.samplers[channel.sampler];
    const times = gltf.accessors[sampler.input];
    assert.deepEqual([times.min[0], times.max[0], times.count], [0, 2, 49]);
    const points = gltf.accessors[sampler.output];
    const view = gltf.bufferViews[points.bufferView];
    const offset = end + 8 + (view.byteOffset ?? 0) + (points.byteOffset ?? 0);
    return Array.from({ length: points.count }, (_, i) =>
      [0, 1, 2].map(axis => bytes.readFloatLE(offset + (view.byteStride ?? 12) * i + axis * 4)));
  }
  // GLB is Y-up. The platform stops the ball 0.5 m higher than the floor stops a matching cube.
  const heights = translations("ball").map(v => v[1]);
  assert.ok(Math.abs(heights[12] - (3 - 9.81 / 8)) < 0.04);
  assert.ok(Math.abs(heights.at(-1) - 1) < 0.03);
  const cube = translations("cube").map(v => v[1]);
  assert.ok(cube.some((height, i) => height > cube[i - 1] + 0.01));
  assert.ok(Math.abs(cube.at(-1) - 0.5) < 0.02);
  const arm = translations("arm");
  assert.ok(arm.some(v => v[0] < 3.5));
  assert.ok(arm.every(([x, y, z]) => Math.abs(Math.hypot(x - 4, y - 3) - 1) < 0.02 && Math.abs(z) < 0.001));
  assert.ok(clip.channels.some(c => c.target.path === "rotation" && gltf.nodes[c.target.node].extras.orchestraId === "arm"));
  await writeFile(join(cwd, "verify.py"), [
    "import bpy",
    "scene = bpy.context.scene",
    "assert not scene.rigidbody_world",
    "ball = next(o for o in scene.objects if o.get('orchestraId') == 'ball')",
    "for frame, height in [(49, 1), (1, 3), (13, 1.77), (49, 1)]:",
    "    scene.frame_set(frame)",
    "    assert abs(ball.matrix_world.translation.z - height) < .05",
  ].join("\n"));
  await run(["scene.blend", "--python", join(cwd, "verify.py")]);
  await build({ formats: ["png"], preview: true, review: true });
  const review = JSON.parse(await readFile(join(cwd, "review.json"), "utf8"));
  assert.equal(review.poseSamples, 9);
  assert.equal(review.clipped, false);
  assert.equal(review.belowGround, false);
  assert.ok(review.dimensions[2] > 3.4);
});
