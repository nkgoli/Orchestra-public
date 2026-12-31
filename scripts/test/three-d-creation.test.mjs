/** FR-TOOL-001/004, UI-160. Synthetic sessions never install tools, show dialogs or issue network calls. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundledMcpSettings, MCP_COMPONENTS } from "@orchestra/schemas/wire/mcp";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { normalizeScene, SceneInputError, sceneTools, validateInput } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { requestAsset } from "../../integrations/acp/browser-runtime/launchers/three-d/paid-asset.mjs";

const part = { shape: "sphere", position: [0, 0, 1] };
const recipe = { title: "Small scene", objects: [part] };
const grant = { outputRoot: "granted" };
const localResult = { files: [{ path: "output/three-d/example/model.glb" }] };
const status = (call, { jobId }) => call("scene_status", { jobId, waitSeconds: 3 });
const identity = ({ sceneId, revision }) => ({ sceneId, revision });

test("3D defaults on independently of video and respects saved switches and Task Output grants", async () => {
  const id = "bundled:3d-creation";
  for (const [saved, enabled] of [
    [undefined, true],
    [[{ id: "bundled:video-creation", enabled: false }], true],
    [[{ id, enabled: true }], true],
    [[{ id, enabled: false }], false],
  ]) {
    assert.equal(bundledMcpSettings(saved).find(server => server.id === id).enabled, enabled);
  }
  assert.equal(MCP_COMPONENTS.find(component => component.id === "3d-creation").bundledId, id);
  const manifest = JSON.parse(await readFile(new URL("../../app/src-tauri/mcp/launch-manifest.json", import.meta.url)));
  assert.deepEqual(manifest.servers[id].workspaceArguments, ["$" + "{WORKSPACE}"]);
  assert.match(manifest.servers[id].arguments[0], /launchers\/three-d\/server\.mjs$/u);
  assert.equal(new Set(sceneTools.map(tool => tool.name)).size, 8);
});

test("tool discovery teaches a local render without assuming a paid request or a full export", () => {
  const byName = Object.fromEntries(sceneTools.map(tool => [tool.name, tool]));
  assert.match(byName.scene_create.description, /projectOutput/u);
  assert.match(byName.scene_get.description, /recent jobs/u);
  assert.match(byName.scene_preview.description, /verified Blender/u);
  assert.match(byName.scene_preview.description, /reviewMetrics\.quality.*reviewMetrics\.referenceMatch/u);
  assert.match(byName.scene_export.description, /web.*offline.*Three\.js/u);
  assert.match(byName.scene_export.description, /scene_status/u);
  assert.match(byName.scene_request_asset.description, /fresh native approval/u);
  assert.equal(byName.scene_request_asset.annotations.openWorldHint, true);
});

test("scene discovery reports private Blender separately from Task access without installing anything",
  { skip: process.platform !== "win32" || process.arch !== "x64" }, async t => {
    const root = await mkdtemp(join(tmpdir(), "orchestra-engine-status-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const options = { cache: join(root, "private"), scratch: root };
    const call = createSceneTools(options);
    const absent = await call("scene_get");
    assert.equal(absent.blender.status, "notCached");
    assert.equal(absent.canExport, false);
    assert.deepEqual(await readdir(root), []);
    const folder = join(options.cache, "blender-" + absent.blender.version);
    await mkdir(folder, { recursive: true });
    const binary = join(folder, "blender.exe");
    await writeFile(binary, "");
    assert.equal((await call("scene_get")).blender.status, "unavailable");
    // An executable-shaped fixture can prove discovery only, never integrity or permission.
    await writeFile(binary, "inert");
    const found = await call("scene_get");
    assert.equal(found.blender.status, "cached");
    assert.equal(found.canExport, false);
    assert.equal(JSON.stringify(found).includes("orchestra-engine-status-"), false);
    assert.equal((await createSceneTools({ ...options, ...grant })("scene_get")).canExport, true);
    const { ensureEngine } = await import("../../integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs");
    await assert.rejects(ensureEngine("blender", options), /THREE_D_CACHE_INVALID/u);
  });

test("all published 3D schemas stay within the constraints enforced by validateInput", () => {
  // New schema features need a runtime check before the MCP advertises them.
  const supported = {
    object: ["properties", "required", "additionalProperties", "minProperties"],
    array: ["items", "minItems", "maxItems", "uniqueItems"],
    string: ["minLength", "maxLength", "enum", "pattern"],
    number: ["minimum", "maximum"],
    integer: ["minimum", "maximum"],
    boolean: [],
  };
  function check(schema, path) {
    const { type } = schema;
    assert.ok(Object.hasOwn(supported, type), path);
    const keys = ["type", "description", ...supported[type]];
    assert.deepEqual(Object.keys(schema).filter(key => !keys.includes(key)), [], path);
    const reject = value => assert.throws(() => validateInput(schema, value), SceneInputError, path);
    reject(null);
    if (type === "object") {
      assert.equal(schema.additionalProperties, false, path);
      for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key), path);
      for (const [key, field] of Object.entries(schema.properties)) check(field, path + "." + key);
    } else if (type === "array") {
      assert.ok(Number.isInteger(schema.maxItems) && schema.maxItems >= (schema.minItems ?? 0), path);
      // Set-based equality only handles scalars. Nested values would need structural equality.
      if (schema.uniqueItems) assert.ok(["string", "integer", "number", "boolean"].includes(schema.items.type), path);
      check(schema.items, path + "[]");
    } else if (type === "integer" || type === "number") {
      validateInput(schema, schema.minimum);
      reject(schema.minimum - 1);
      if (schema.maximum !== undefined) {
        validateInput(schema, schema.maximum);
        reject(schema.maximum + 1);
      }
      if (type === "integer") reject(schema.minimum + 0.5);
    } else if (schema.enum) {
      for (const value of schema.enum) validateInput(schema, value);
      reject("unknown-value");
    }
  }
  for (const tool of sceneTools) check(tool.inputSchema, tool.name);
});

test("each 3D command rejects missing and unexpected fields before dispatch", async () => {
  const ref = { sceneId: randomUUID(), revision: 1 };
  const job = { jobId: randomUUID() };
  const samples = {
    scene_create: recipe, scene_get: {}, scene_update: { ...ref, changes: { title: "Rename" } },
    scene_preview: ref, scene_export: { ...ref, formats: ["png"] }, scene_status: job, scene_cancel: job,
    scene_request_asset: { requestId: randomUUID(), prompt: "Synthetic example" },
  };
  const call = createSceneTools({});
  for (const { name, inputSchema } of sceneTools) {
    const sample = samples[name];
    validateInput(inputSchema, sample);
    const extra = await call(name, { ...sample, privateField: true });
    assert.equal(extra.code, "THREE_D_INPUT_INVALID", name);
    assert.doesNotMatch(JSON.stringify(extra), /privateField/u);
    for (const key of inputSchema.required) {
      const incomplete = { ...sample };
      delete incomplete[key];
      assert.equal((await call(name, incomplete)).code, "THREE_D_INPUT_INVALID", name + "." + key);
    }
  }
  assert.deepEqual((await call("scene_get")).drafts, []);
});

test("length checks count code points and optional arrays state a zero minimum", () => {
  const { title, objects } = sceneTools.find(tool => tool.name === "scene_create").inputSchema.properties;
  const label = { ...title, minLength: 3, maxLength: 4 };
  const star = "\u{1f31f}";
  for (const length of [3, 4]) validateInput(label, star.repeat(length));
  for (const length of [2, 5]) {
    assert.throws(() => validateInput(label, star.repeat(length), "arguments.title"), error => {
      assert.equal(error.path, "arguments.title");
      assert.match(error.rule, length === 2 ? /at least 3/u : /at most 4/u);
      assert.equal(error.hint, error.path + " " + error.rule + ".");
      return error instanceof SceneInputError;
    });
  }
  const { cutouts } = objects.items.properties;
  validateInput(cutouts, []);
  assert.throws(() => validateInput(cutouts, null), { hint: /0 to 6 entries/u });
});

test("validation identifies the failing constraint without echoing supplied data or changing a draft", async () => {
  const call = createSceneTools(grant, () => assert.fail("invalid input must not render"));
  for (const [change, expected] of [
    [{ objects: [{ ...part, position: [0, 250, 0] }] }, /objects\[0\]\.position\[1\].*-100.*100/u],
    [{ objects: [{ ...part, shape: "private" }] }, /objects\[0\]\.shape.*sphere/u],
    [{ objects: [{ ...part, color: "private" }] }, /objects\[0\]\.color.*#RRGGBB/u],
    [{ objects: [part, { shape: "box" }] }, /objects\[1\]\.position.*required/u],
    [{ objects: Array(65).fill(part) }, /objects.*64/u],
    [{ camera: { private: "data" } }, /camera.*target/u],
  ]) {
    const result = await call("scene_create", { ...recipe, ...change });
    assert.equal(result.code, "THREE_D_INPUT_INVALID");
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /private|data/u);
  }
  assert.deepEqual((await call("scene_get")).drafts, []);
  const ref = identity(await call("scene_create", recipe));
  const invalid = await call("scene_update", { ...ref, changes: { objects: [{ ...part, bevel: 0.5 }] } });
  assert.match(invalid.message, /objects\[0\]\.bevel.*quarter/u);
  assert.deepEqual(await call("scene_get", { sceneId: ref.sceneId }), { ...ref, scene: recipe });
  const missing = await call("scene_status", { jobId: randomUUID() });
  assert.match(missing.message, /scene_get/u);
  assert.match(missing.message, /Output/u);
});

test("3D part IDs survive recipe handoff and reordering, and duplicates cannot misdirect feedback", async () => {
  const input = { ...recipe, objects: [{ ...part, name: "Glass dome" }, { ...part, id: "highlight" }, { ...part, name: "Glass dome" }] };
  const original = normalizeScene(input);
  assert.deepEqual(original.objects.map(obj => obj.id), ["glass-dome", "highlight", "glass-dome-2"]);
  const updated = input.objects.map((object, i) => ({ ...object, id: original.objects[i].id })).reverse();
  const call = createSceneTools(grant);
  const saved = await call("scene_create", { ...recipe, objects: updated });
  const { scene } = await call("scene_get", { sceneId: saved.sceneId });
  assert.deepEqual(normalizeScene(scene).objects.map(obj => obj.id), ["glass-dome-2", "highlight", "glass-dome"]);
  for (const objects of [[updated[0], updated[0]], [{ ...part, id: "../file" }]]) {
    assert.equal((await call("scene_update", { ...identity(saved), changes: { objects } })).code, "THREE_D_INPUT_INVALID");
  }
  assert.deepEqual((await call("scene_get", { sceneId: saved.sceneId })).scene, scene);
});

const loft = { ...part, shape: "loft", sections: [[0, 1, 2, 0, 0], [3, 1, 2, 0, 0]] };
const sweep = { ...part, shape: "sweep", path: [[0, 0, 0, 0.5], [0, 0, 2, 0.2]] };
const mesh = { ...part, shape: "mesh", vertices: [[0, 0, 0], [1, 0, 1], [0, 2, 0]], triangles: [[0, 1, 2]] };

test("targeted edits pin inferred IDs across renames and render from the updated recipe", async () => {
  let rendered;
  const call = createSceneTools(grant, async (_, scene, context) => {
    rendered = { scene, recipe: context.recipe };
    return localResult;
  });
  const input = { ...recipe, objects: [{ ...loft, name: "Fin" }, { ...sweep, name: "Fin" }, { ...mesh, id: "fin" }] };
  const { sceneId, revision, partIds } = await call("scene_create", input);
  assert.deepEqual(partIds, ["fin-2", "fin-3", "fin"]);
  const parts = input.objects.map((object, i) => ({ ...object, id: partIds[i] }));
  assert.deepEqual((await call("scene_get", { sceneId, includePartIds: true })).scene, { ...input, objects: parts });
  assert.deepEqual((await call("scene_get", { sceneId })).scene, input);

  const rename = { id: "fin-2", name: "Tail", mirror: "x", subdivision: 1, smooth: false };
  const edited = await call("scene_update", { sceneId, revision, changes: { partEdits: [rename] } });
  assert.deepEqual(edited, { sceneId, revision: revision + 1 });
  const patch = { id: "fin-3", path: [[0, 0, 0, 0.5], [0, 0, 5, 0.25]] };
  const updated = await call("scene_update", { ...edited, changes: { partEdits: [patch] } });
  const expected = { ...input, objects: [{ ...parts[0], ...rename }, { ...parts[1], ...patch }, parts[2]] };
  assert.deepEqual(await call("scene_get", { sceneId, includePartIds: true }), { ...updated, scene: expected });
  assert.equal((await status(call, await call("scene_export", { ...updated, formats: ["glb"] }))).state, "completed");
  assert.deepEqual(rendered.recipe, expected);
  assert.deepEqual(rendered.scene.objects.map(obj => [obj.id, obj.geometry.vertices.length, obj.smooth, obj.subdivision]), [
    ["fin-2", 32, false, 1], ["fin-3", 24, true, 0], ["fin", 3, false, 0],
  ]);
  assert.deepEqual(rendered.scene.objects.map(obj => obj.size), [[2, 4, 3], [1, 1, 5], [1, 2, 1]]);
  assert.equal(rendered.scene.objects[0].geometry.vertices[0][0], -1);
});

test("invalid and stale part edits leave every field and the revision unchanged", async () => {
  const call = createSceneTools(grant);
  const input = { ...recipe, objects: [loft, mesh] };
  const original = identity(await call("scene_create", input));
  const current = await call("scene_update", { ...original, changes: { title: "Current" } });
  const edit = { id: "loft", name: "Changed" };
  const changes = { title: "Stale", partEdits: [edit] };
  assert.equal((await call("scene_update", { ...original, changes })).code, "THREE_D_REVISION_CHANGED");
  for (const update of [
    { partEdits: [{ id: "loft" }] }, { partEdits: [{ ...edit, shape: "mesh" }] },
    { partEdits: [edit, edit] }, { partEdits: [edit, { id: "private", smooth: true }] },
    { partEdits: [edit], objects: [part] }, { partEdits: [edit, { id: "mesh", path: sweep.path }] },
    { partEdits: [edit, { id: "mesh", triangles: [[0, 1, 4]] }] },
  ]) {
    const failed = await call("scene_update", { ...current, changes: { title: "Unexpected", ...update } });
    assert.equal(failed.code, "THREE_D_INPUT_INVALID");
    assert.doesNotMatch(failed.message, /private/u);
  }
  assert.deepEqual(await call("scene_get", { sceneId: original.sceneId }), { ...current, scene: { ...input, title: "Current" } });
});

test("custom shape schemas and geometry constraints reject malformed recipes before saving", async () => {
  const call = createSceneTools(grant);
  for (const [object, hint] of [
    [{ ...part, shape: "loft" }, /sections.*required/u],
    [{ ...loft, sections: [loft.sections[0], [1, 2]] }, /sections\[1\].*exactly 5/u],
    [{ ...loft, sections: Array(33).fill(loft.sections[0]) }, /sections.*32/u],
    [{ ...loft, sections: [...loft.sections].reverse() }, /sections.*increasing/u],
    [{ ...loft, path: sweep.path }, /path.*not supported/u],
    [{ ...sweep, path: [[0, 0, 0, 1]] }, /path.*2 to 48/u],
    [{ ...sweep, path: Array(49).fill(sweep.path[0]) }, /path.*48/u],
    [{ ...sweep, path: [sweep.path[0], [1, 2, 3, 0]] }, /path\[1\].*radius/u],
    [{ ...sweep, bevel: 0.1 }, /bevel/u],
    [{ ...mesh, vertices: Array(513).fill(mesh.vertices[0]) }, /vertices.*512/u],
    [{ ...mesh, triangles: Array(1025).fill(mesh.triangles[0]) }, /triangles.*1024/u],
    [{ ...mesh, triangles: [[0, 1, 1.5]] }, /triangles\[0\]\[2\].*integer/u],
    [{ ...mesh, triangles: [[0, 1, 3]] }, /triangles\[0\].*existing vertices/u],
    [{ ...mesh, mirror: "xy" }, /mirror/u], [{ ...mesh, smooth: 1 }, /smooth.*boolean/u],
    [{ ...mesh, subdivision: 3 }, /subdivision.*0 to 2/u], [{ ...part, sections: loft.sections }, /sections/u],
  ]) {
    const error = await call("scene_create", { ...recipe, objects: [object] });
    assert.equal(error.code, "THREE_D_INPUT_INVALID");
    assert.match(error.message, hint);
  }
  assert.deepEqual((await call("scene_get")).drafts, []);
});

test("custom geometry and editable recipe budgets apply to the whole draft after a patch", async () => {
  const call = createSceneTools(grant);
  // Each 32-ring loft costs 16,128 triangles at level two. Raising the last one
  // takes this scene from 245,952 to 258,048 triangles across all parts.
  const detailed = { ...loft, sections: Array.from({ length: 32 }, (_, z) => [z, 1, 1, 0, 0]), subdivision: 2 };
  const objects = [...Array(15).fill(detailed), { ...detailed, id: "last", subdivision: 1 }];
  const ref = identity(await call("scene_create", { ...recipe, objects }));
  const excess = await call("scene_update", { ...ref, changes: { partEdits: [{ id: "last", subdivision: 2 }] } });
  assert.equal(excess.code, "THREE_D_INPUT_INVALID");
  assert.match(excess.message, /250000.*triangles/u);
  assert.deepEqual(await call("scene_get", { sceneId: ref.sceneId }), { ...ref, scene: { ...recipe, objects } });

  // Two small batches can exceed the size of a recipe that can be reopened in one request.
  const saved = await call("scene_create", { ...recipe, objects: Array(46).fill(loft) });
  const r = 0.1234567890123456;
  const sections = Array.from({ length: 32 }, (_, z) => [z, r, r, r, r]);
  const edit = ids => ({ partEdits: ids.map(id => ({ id, sections })) });
  const first = await call("scene_update", { ...identity(saved), changes: edit(saved.partIds.slice(0, 23)) });
  assert.equal(first.revision, 2);
  const second = await call("scene_update", { ...first, changes: edit(saved.partIds.slice(23)) });
  assert.equal(second.code, "THREE_D_INPUT_INVALID");
  assert.match(second.message, /112 KiB/u);
  assert.equal((await call("scene_get", { sceneId: saved.sceneId })).revision, first.revision);
});

test("review previews cache separately and only scene_status carries their image and measurements", async () => {
  const renders = [], previewJpeg = "/9j/2Q==";
  const reviewMetrics = { triangles: 44, dimensions: [1, 2, 3], belowGround: false, clipped: true };
  const call = createSceneTools(grant, async (_, scene, { review }) => {
    renders.push(review);
    // Supply both even on a normal preview to test the tool's response boundary.
    return { files: [{ path: "output/three-d/example/" + (review ? "review.png" : "preview.png") }], previewJpeg, reviewMetrics };
  });
  const ref = identity(await call("scene_create", recipe));
  assert.equal((await call("scene_preview", { ...ref, review: "yes" })).code, "THREE_D_INPUT_INVALID");
  const plain = await call("scene_preview", ref);
  const single = await status(call, plain);
  assert.equal(single.state, "completed");
  assert.equal((await call("scene_preview", { ...ref, review: false })).jobId, plain.jobId);
  const sheet = await call("scene_preview", { ...ref, review: true });
  assert.notEqual(sheet.jobId, plain.jobId);
  assert.deepEqual(sheet.views, ["front", "right", "top", "authored"]);
  const result = await status(call, sheet);
  assert.equal(result.state, "completed");
  assert.equal(result.previewJpeg, previewJpeg);
  assert.deepEqual(result.reviewMetrics, reviewMetrics);
  const cached = await call("scene_preview", { ...ref, review: true });
  assert.equal(cached.jobId, sheet.jobId);
  assert.deepEqual(renders, [false, true]);
  const list = await call("scene_get");
  assert.deepEqual(list.jobs.map(job => job.jobId), [plain.jobId, sheet.jobId]);
  const cancel = await call("scene_cancel", { jobId: sheet.jobId });
  assert.equal(cancel.state, "completed");
  for (const receipt of [single, sheet, cached, list, cancel])
    assert.doesNotMatch(JSON.stringify(receipt), /previewJpeg|reviewMetrics|\/9j\/2Q==/u);
});

test("review measurements remain available if the optional thumbnail is absent", async () => {
  const reviewMetrics = { triangles: 12, dimensions: [1, 1, 1], belowGround: true, clipped: false };
  const call = createSceneTools(grant, async () => ({ ...localResult, reviewMetrics }));
  const ref = identity(await call("scene_create", recipe));
  const result = await status(call, await call("scene_preview", { ...ref, review: true }));
  assert.deepEqual(result.reviewMetrics, reviewMetrics);
  assert.equal(result.previewJpeg, undefined);
});

test("drafts are offline and all rendering, including paid assets, needs Task Output", async () => {
  let starts = 0;
  const touch = () => { starts++; };
  const call = createSceneTools({}, touch, touch);
  const draft = await call("scene_create", recipe);
  assert.equal(draft.canExport, false);
  assert.deepEqual((await call("scene_get", { sceneId: draft.sceneId })).scene, recipe);
  for (const op of ["scene_export", "scene_preview"])
    assert.equal((await call(op, identity(draft))).code, "THREE_D_TASK_OUTPUT_REQUIRED");
  assert.equal((await call("scene_request_asset", { requestId: randomUUID(), prompt: "A toy train" })).code, "THREE_D_TASK_OUTPUT_REQUIRED");
  assert.equal(starts, 0);
});

test("reject malformed scenes, executable fields, unknown formats, forged approvals and stale edits", async () => {
  const call = createSceneTools(grant);
  for (const change of [{ title: "\u202Ehi" }, { objects: [] }, { objects: Array(65).fill(part) },
    { script: "unauthorized" }, { outputRoot: "." }, { provider: "fal" }, { path: "input" }, { duration: 13 },
    { camera: { fov: 0 } }, { objects: [{ ...part, bevel: 1 }] }, { objects: [{ ...part, size: [1, 1, -1] }] },
    { objects: [{ ...part, color: "red" }] }, { objects: [{ ...part, position: [0, Infinity, 1] }] }])
    assert.equal((await call("scene_create", { ...recipe, ...change })).code, "THREE_D_INPUT_INVALID");
  const ref = identity(await call("scene_create", recipe));
  for (const formats of [[], ["mp4", "mp4"], ["fal"], ["../file"]])
    assert.equal((await call("scene_export", { ...ref, formats })).code, "THREE_D_INPUT_INVALID");
  for (const key of ["approved", "apiKey", "endpoint", "price", "autoApprove"])
    assert.equal((await call("scene_request_asset", { requestId: randomUUID(), prompt: "model", [key]: true })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: {} })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: { objects: [{ ...part, bevel: 2 }] } })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_update", { ...ref, changes: { title: "new" } })).revision, 2);
  assert.equal((await call("scene_export", ref)).code, "THREE_D_REVISION_CHANGED");
  assert.equal((await createSceneTools(grant)("scene_get", { sceneId: ref.sceneId })).code, "THREE_D_SCENE_NOT_FOUND");
});

test("local jobs use one immutable revision, only selected engines, deduplication and safe cancellation", async () => {
  const renders = [];
  const call = createSceneTools(grant, async (_, scene, { formats, signal, progress }) => {
    renders.push({ scene, formats });
    progress("rendering_blender");
    if (formats.includes("png") && formats.length === 1)
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    return localResult;
  }, () => assert.fail("unexpected paid request"));
  const ref = identity(await call("scene_create", recipe));
  const preview = await call("scene_preview", ref);
  assert.equal((await call("scene_preview", ref)).jobId, preview.jobId);
  const update = await call("scene_update", { ...ref, changes: { title: "Edited", ground: "none" } });
  assert.equal((await call("scene_export", update)).code, "THREE_D_RENDER_BUSY");
  assert.equal((await call("scene_cancel", { jobId: preview.jobId })).state, "cancelled");
  const full = await call("scene_export", update);
  const result = await status(call, full);
  assert.equal(result.state, "completed");
  assert.deepEqual(renders[0].formats, ["png"]);
  assert.equal(renders[0].scene.title, "Small scene");
  assert.equal(renders[1].scene.ground, null);
  assert.deepEqual(renders[1].formats, ["blend", "glb", "godot", "mp4", "png", "web"]);
  assert.equal((await call("scene_export", update)).jobId, full.jobId);
  const selected = await call("scene_export", { ...update, formats: ["glb", "blend"] });
  assert.deepEqual((await status(call, selected)).formats, ["blend", "glb"]);
  assert.equal((await call("scene_export", { ...update, formats: ["blend", "glb"] })).jobId, selected.jobId);
  assert.equal(renders.length, 3);
  assert.ok(result.timings.some(({ stage, ms }) => stage === "rendering_blender" && ms >= 0));
});

test("only a reopened Blender export with matching staged bytes and model count reaches Output and scene_status", async t => {
  const options = await fixture(t);
  const outputRoot = await realpath(options.outputRoot), scratch = await realpath(options.scratch);
  // Intercept just this module's engine calls. Exercise real staging, publication and job receipts.
  const renderer = new URL("../../integrations/acp/browser-runtime/launchers/three-d/render.mjs", import.meta.url);
  renderer.searchParams.set("fixture", randomUUID());
  const stub = "data:text/javascript," + encodeURIComponent(`
    export const engine = {};
    export const spawn = (...args) => engine.start(...args);
    export const ensureEngine = () => process.execPath;
    export const engineEnvironment = () => ({});
  `);
  const hooks = registerHooks({ resolve(name, context, next) {
    if (context.parentURL === renderer.href && ["node:child_process", "./dependencies.mjs"].includes(name))
      return { url: stub, shortCircuit: true };
    return next(name, context);
  } });
  t.after(() => hooks.deregister());
  const { engine } = await import(stub);
  const { renderScene } = await import(renderer);
  const bytes = "editable model", sha256 = createHash("sha256").update(bytes).digest("hex");
  let marker;
  engine.start = (_, args, { cwd }) => {
    assert.ok(args.includes("--factory-startup") && args.includes("--disable-autoexec"));
    assert.match(args.at(-1), /create-scene\.py$/u);
    writeFileSync(join(cwd, "scene.blend"), bytes);
    writeFileSync(join(cwd, "render.png"), "still");
    if (marker) writeFileSync(join(cwd, "blend-verified"), marker);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  const call = createSceneTools({ outputRoot, scratch }, renderScene);
  const ref = identity(await call("scene_create", { ...recipe, objects: [part, part] }));
  const render = async formats => status(call, await call("scene_export", { ...ref, formats }));
  for (marker of [undefined, sha256 + " 1", "0".repeat(64) + " 2"]) {
    const failed = await render(["blend", "png"]);
    assert.equal(failed.code, "THREE_D_BLEND_VERIFICATION_FAILED");
    assert.equal(failed.state, "failed");
    assert.equal(failed.blendVerification, undefined);
    assert.deepEqual(await readdir(join(outputRoot, "three-d")), []);
  }
  marker = sha256 + " 2";
  const result = await render(["blend", "png"]);
  assert.equal(result.state, "completed");
  assert.deepEqual(result.blendVerification, { reopened: true, validMeshes: 2, sha256 });
  assert.equal(result.files.find(file => file.path.endsWith("/scene.blend")).sha256, sha256);
  const [folder] = await readdir(join(outputRoot, "three-d"));
  assert.deepEqual((await readdir(join(outputRoot, "three-d", folder))).sort(), ["render.png", "scene.blend"]);
  assert.equal((await render(["png"])).blendVerification, undefined);
  assert.equal((await status(call, await call("scene_preview", ref))).blendVerification, undefined);
  assert.doesNotMatch(JSON.stringify(await call("scene_get")), /blendVerification/u);
  assert.deepEqual(await readdir(scratch), []);
});

test("a failed local job cannot start a paid fallback or leak raw errors", async () => {
  let requests = 0;
  const call = createSceneTools(grant, async () => { throw new Error("private body"); }, () => requests++);
  const exportJob = await call("scene_export", identity(await call("scene_create", recipe)));
  const result = await status(call, exportJob);
  assert.equal(result.state, "failed");
  assert.doesNotMatch(JSON.stringify(result), /private body/u);
  assert.equal(requests, 0);
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "orchestra-paid-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const options = { outputRoot: join(dir, "output"), scratch: join(dir, "scratch"), cache: join(dir, "cache") };
  await Promise.all([mkdir(options.outputRoot), mkdir(options.scratch)]);
  return options;
}

test("denials and uncertain payments are single-use across simultaneous calls and launcher restarts", async t => {
  const options = await fixture(t);
  let prompts = 0, submitted = 0, downloads = 0;
  const create = () => createSceneTools(options, undefined, (opts, args, context) =>
    requestAsset(opts, args, context, async ({ prompt }, { progress }) => {
      prompts++;
      if (prompt === "decline") throw new Error("THREE_D_APPROVAL_DECLINED");
      progress("submitting");
      submitted++;
      throw new Error("private provider error");
    }, () => downloads++));
  for (const [prompt, code] of [["decline", "THREE_D_APPROVAL_DECLINED"], ["ship", "THREE_D_PAYMENT_UNCERTAIN"]]) {
    const first = create(), second = create(), args = { requestId: randomUUID(), prompt };
    const job = await first("scene_request_asset", args);
    assert.equal((await first("scene_request_asset", args)).jobId, job.jobId);
    assert.equal((await first("scene_request_asset", { ...args, prompt: "changed" })).code, "THREE_D_REQUEST_CONFLICT");
    const other = await second("scene_request_asset", args);
    const outcomes = await Promise.all([status(first, job), status(second, other)]);
    assert.deepEqual(outcomes.map(s => s.code).sort(), [code, "THREE_D_REQUEST_USED"].sort());
    const restarted = create();
    assert.equal((await status(restarted, await restarted("scene_request_asset", args))).code, "THREE_D_REQUEST_USED");
    assert.doesNotMatch(JSON.stringify(outcomes), /private provider error|prompt/u);
    assert.equal(await readFile(join(options.cache, "requests", args.requestId), "utf8"), "reserved");
  }
  assert.deepEqual([prompts, submitted, downloads], [2, 1, 0]);
  assert.deepEqual(await readdir(options.outputRoot), []);
});

function glb(external) {
  const obj = { asset: { version: "2.0" }, buffers: [{ byteLength: 36, ...(external ? { uri: "outside" } : {}) }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, type: "VEC3", componentType: 5126, count: 3 }] };
  const json = JSON.stringify(obj);
  const length = Math.ceil(json.length / 4) * 4;
  const bytes = Buffer.alloc(28 + length + 36);
  bytes.write("glTF"); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(length, 12); bytes.write("JSON", 16); bytes.write(json.padEnd(length), 20);
  bytes.writeUInt32LE(36, length + 20); bytes.writeUInt32LE(0x004e4942, length + 24);
  return bytes;
}

test("approved asset retrieval allows only a bounded standalone GLB from fal, never sends credentials to media", async t => {
  const opts = await fixture(t);
  let downloads = 0;
  const request = async (address, body) => {
    const call = createSceneTools(opts, undefined, (o, args, context) =>
      requestAsset(o, args, context, async (_, controls) => { controls.progress("submitting"); return address; },
        async (url, init) => {
          downloads++;
          assert.equal(url.hostname, "v3b.fal.media");
          assert.equal(init.redirect, "error");
          assert.equal(init.credentials, "omit");
          assert.equal(init.headers, undefined);
          return new Response(body);
        }));
    return status(call, await call("scene_request_asset", { requestId: randomUUID(), prompt: "Test" }));
  };
  const address = "https://v3b.fal.media/signed";
  assert.equal((await request("https://example.org/model", glb())).code, "THREE_D_PAID_ASSET_UNAVAILABLE");
  assert.equal(downloads, 0);
  for (const bad of [glb(true), Buffer.alloc(32), glb().subarray(0, -1)])
    assert.equal((await request(address, bad)).code, "THREE_D_PAID_ASSET_UNAVAILABLE");
  const ok = await request(address, glb());
  assert.equal(ok.state, "completed");
  assert.match(ok.files[0].path, /^output\/three-d\/[a-f0-9-]+\/asset\.glb$/u);
  assert.doesNotMatch(JSON.stringify(ok), /signed|https:/u);
  assert.equal((await readdir(join(opts.outputRoot, "three-d"))).length, 1);
});
