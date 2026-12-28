/** FR-TOOL-001/004, UI-160. Test the local 3D studio with a real small image and synthetic engine responses. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveImages } from "../../integrations/acp/browser-runtime/launchers/three-d/images.mjs";
import { normalizeScene } from "../../integrations/acp/browser-runtime/launchers/three-d/scene.mjs";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";

const ref = { assetId: "input-35", revision: 3 };
const box = { id: "stand", shape: "box", position: [0, 0, 0.25] };
const recipe = { title: "Exhibit", objects: [box] };
const signal = new AbortController().signal;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "3d-test-")));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const bytes = await readFile(new URL("../../app/src-tauri/icons/128x128.png", import.meta.url));
  const path = join(dir, "private name.png");
  await writeFile(path, bytes);
  return { bytes, dir, grant: { ...ref, path, format: "png", sha256: digest(bytes) } };
}

test("only exact assigned images reach renderer scratch, without leaking source paths into recipes", async t => {
  const { bytes, dir, grant } = await fixture(t);
  const call = createSceneTools({ sceneInputs: [grant] });
  assert.deepEqual((await call("scene_get")).sceneInputs, [{ ...ref, format: "png", sha256: grant.sha256 }]);
  const part = { ...box, relief: { image: ref, depth: 0.4 }, finish: { baseMap: ref, uv: "planar" } };
  const data = { ...recipe, objects: [part], reference: ref };
  const { sceneId } = await call("scene_create", data);
  assert.ok(sceneId);
  const prepared = await resolveImages(data, [grant], true, signal);
  await prepared.write(dir);
  assert.equal(prepared.scene.reference, "input-0.png");
  assert.equal(prepared.scene.objects[0].finish.baseMap, prepared.scene.reference);
  assert.equal(prepared.scene.objects[0].relief.image, prepared.scene.reference);
  assert.deepEqual(await readFile(join(dir, "input-0.png")), bytes);
  assert.equal((await readdir(dir)).length, 2);
  assert.deepEqual((await call("scene_get", { sceneId })).scene, data);
  assert.deepEqual(data.reference, ref);
  const plain = await resolveImages({ ...recipe, reference: ref }, [], false, signal);
  assert.equal(plain.scene.reference, undefined);
});

test("stale, ambiguous, changed, oversized or unauthorized references stop before rendering", async t => {
  const { bytes, grant } = await fixture(t);
  const scene = { ...recipe, reference: ref };
  const unavailable = list => assert.rejects(resolveImages(scene, list, true, signal), /^Error: THREE_D_IMAGE_UNAVAILABLE$/u);
  for (const invalid of [[], [grant, grant], [{ ...grant, revision: 2 }], [{ ...grant, purpose: "reference" }],
    [{ ...grant, format: "svg" }], [{ ...grant, path: "input.png" }], [{ ...grant, sha256: "0".repeat(64) }]])
    await unavailable(invalid);
  bytes.writeUInt32BE(65536, 16);
  await writeFile(grant.path, bytes);
  await unavailable([grant]);
  await unavailable([{ ...grant, sha256: digest(bytes) }]);
  const aborted = AbortSignal.abort();
  await assert.rejects(resolveImages(scene, [grant], true, aborted), { name: "AbortError" });
});

test("model modifiers and finishes enforce the renderer's bounds before a draft can be saved", async () => {
  const call = createSceneTools({});
  const hole = { shape: "cylinder", offset: [0, 0, 0], size: [0.2, 0.2, 2] };
  for (const invalid of [
    { finish: { pattern: "wood", baseMap: ref } }, { finish: { normalMap: { ...ref, path: "secret" } } },
    { finish: { roughnessMap: { ...ref, assetId: "../input" } } }, { finish: { shader: "script" } },
    { relief: { image: ref, depth: 2 } }, { shape: "sphere", relief: { image: ref, depth: 0.05 } },
    { bevel: 0.1, cutouts: [hole] }, { cutouts: [hole], relief: { image: ref, depth: 0.2 } },
    { array: { count: 4, step: [0, 0, 0] } }, { array: { count: 80, step: [0, 3, 0] } },
    { cutouts: Array(5).fill(hole), array: { count: 64, step: [0, 1, 0] } },
  ]) assert.equal((await call("scene_create", { ...recipe, objects: [{ ...box, ...invalid }] })).code, "THREE_D_INPUT_INVALID");
  assert.equal((await call("scene_get")).drafts.length, 0);
  const authored = { ...recipe, environment: { preset: "moonlight", fog: 0.1, intensity: 2, rotation: -45 },
    objects: [{ ...box, cutouts: [hole], array: { count: 4, step: [1.2, 0, 0] },
      finish: { uv: "box", pattern: "wood", repeat: 2, roughnessMap: ref, normalMap: ref, coat: 0.2, ior: 1.45 } }] };
  assert.ok((await call("scene_create", authored)).sceneId);
  const model = normalizeScene(authored);
  assert.deepEqual(model.objects[0].cutouts, [hole]);
  assert.deepEqual(model.objects[0].array, authored.objects[0].array);
  assert.deepEqual(model.objects[0].finish, authored.objects[0].finish);
  assert.equal(model.environment.rotation, -45);
  assert.ok(model.camera.distance > normalizeScene(recipe).camera.distance);
});

test("automatic detail reduction accounts for replicated geometry, explicit quality and palette overrides", () => {
  const dense = { ...recipe, objects: [{ ...box, shape: "sphere", array: { count: 60, step: [1, 0, 0] } }] };
  assert.equal(normalizeScene(dense).simplify, true);
  assert.equal(normalizeScene({ ...dense, quality: "full" }).simplify, false);
  assert.equal(normalizeScene(recipe).simplify, false);
  const mobile = normalizeScene({ ...recipe, quality: "mobile", background: "#112233", ground: "none",
    environment: { preset: "sunset" } });
  assert.equal(mobile.simplify, true);
  assert.equal(mobile.background, "#112233");
  assert.equal(mobile.ground, null);
});

test("invalid drafts receive actionable repair steps without reproducing caller data", async () => {
  const call = createSceneTools({}, () => assert.fail("a rejected input must not render"));
  const mesh = { ...box, shape: "mesh", vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]],
    triangles: [[0, 1, 2], [0, 1, 3]] };
  for (const [part, field, step] of [
    [{ ...box, "user-private": true }, "arguments.objects[0]", /Remove unlisted fields/u],
    [{ ...box, position: [0, "user-private", 0] }, "arguments.objects[0].position[1]", /center.*half its height/u],
    [{ ...box, bevel: 2 }, "objects[0].bevel", /bevel to 0/u],
    [mesh, "objects[0].triangles[1]", /swapping two indices/u],
    [{ ...mesh, triangles: [[0, 1, 2], [2, 1, 0]] }, "objects[0].triangles[1]", /duplicate face/u],
    [{ ...box, shape: "loft" }, "objects[0].sections", /increasing z/u],
  ]) {
    const result = await call("scene_create", { title: "user-private", objects: [{ ...part, id: "user-private" }] });
    assert.equal(result.code, "THREE_D_INPUT_INVALID");
    assert.equal(result.correction.field, field);
    assert.match(result.correction.action, step);
    assert.doesNotMatch(JSON.stringify(result), /user-private/u);
  }
  assert.deepEqual((await call("scene_get")).drafts, []);
  const { sceneId, revision } = await call("scene_create", recipe);
  const changed = await call("scene_update", { sceneId, revision, changes: { partEdits: [{ id: "user-private", bevel: 0 }] } });
  assert.match(changed.correction.action, /includePartIds/u);
  assert.doesNotMatch(JSON.stringify(changed), /user-private/u);
  assert.deepEqual((await call("scene_get", { sceneId })).scene, recipe);
});

test("gap suggestions stay optional under refine and move an assembly as a group at the reviewed revision", async () => {
  const metrics = { partGaps: { z: [2.5, 3] }, groundGap: 0.5, clipped: false, belowGround: false };
  const call = createSceneTools({ outputRoot: "granted" }, async (_, _scene, ctx) => {
    assert.equal(ctx.propose(metrics), undefined);
    return { files: [{ path: "output/review.png" }], reviewMetrics: metrics };
  });
  const objects = [
    { shape: "loft", sections: [[0, 1, 1, 0, 0], [2, 0.5, 0.5, 0, 0]], position: [0, 0, 1.5] },
    { id: "cap", shape: "cylinder", size: [0.5, 0.5, 0.5], position: [0, 0, 3.25] },
    { id: "pin", shape: "box", size: [0.1, 0.1, 0.25], position: [0.1, 0, 3.625] },
  ];
  const { sceneId, revision, partIds } = await call("scene_create", { ...recipe, objects });
  const { jobId } = await call("scene_preview", { sceneId, revision, refine: true });
  const result = await call("scene_status", { jobId, waitSeconds: 1 });
  assert.match(result.placementCheck, /Only if contact is intended/u);
  assert.equal(result.recommendedChanges, undefined);
  assert.deepEqual(result.placementSuggestion, { sceneId, revision, changes: { partEdits: [
    { id: partIds[0], position: [0, 0, 1] }, { id: "cap", position: [0, 0, 2.25] }, { id: "pin", position: [0.1, 0, 2.625] },
  ] } });
  assert.deepEqual((await call("scene_get", { sceneId })).scene.objects, objects);
  assert.equal((await call("scene_get")).jobs[0].placementSuggestion, undefined);
  assert.equal((await call("scene_update", result.placementSuggestion)).revision, 2);
  assert.equal((await call("scene_status", { jobId })).placementSuggestion, undefined);
  assert.equal((await call("scene_update", result.placementSuggestion)).code, "THREE_D_REVISION_CHANGED");
});

test("placement suggestions cover horizontal and floor gaps and defer ambiguous or unsafe moves", async () => {
  const pair = [{ ...box, position: [0, 0, 0.5] }, { ...box, id: "cap", position: [2, 0, 0.5] }];
  const split = { partGaps: { x: [0.5, 1.5] } };
  async function suggest(data, reviewMetrics) {
    const call = createSceneTools({ outputRoot: "granted" }, async () => ({ files: [{}], reviewMetrics }));
    const { sceneId, revision } = await call("scene_create", { ...recipe, objects: pair, ...data });
    const { jobId } = await call("scene_preview", { sceneId, revision, review: true });
    const result = await call("scene_status", { jobId, waitSeconds: 1 });
    assert.equal(result.state, "completed");
    assert.deepEqual(result.reviewMetrics, reviewMetrics);
    return result.placementSuggestion?.changes.partEdits;
  }
  assert.deepEqual(await suggest({}, split), [{ id: "cap", position: [1, 0, 0.5] }]);
  assert.deepEqual(await suggest({ objects: [{ ...box, position: [0, 0, 1] }] }, { groundGap: 0.5 }),
    [{ id: "stand", position: [0, 0, 0.5] }]);
  assert.equal(await suggest({}, { partGaps: { x: [0.5, 1.5], y: [1, 2] } }), undefined);
  assert.equal(await suggest({}, { partGaps: { x: [0.5, 1.25] } }), undefined);
  assert.equal(await suggest({}, { ...split, belowGround: true }), undefined);
  assert.equal(await suggest({ objects: [pair[0], { ...pair[1], rotation: [0, 0, 45] }] }, split), undefined);
  assert.equal(await suggest({ objects: [pair[0], { ...pair[1], position: [2, 2, 0.5] }] }, split), undefined);
  assert.equal(await suggest({ physics: { bodies: [{ type: "dynamic", partId: "stand" }] } }, split), undefined);
  assert.equal(await suggest({}, { groundGap: 101 }), undefined);
});

test("only requested refinement advances a draft, using the completed revision and respecting later edits", async () => {
  const metrics = { clipped: true, belowGround: false, poseSamples: 9, fitDistance: 6 };
  const measured = { ...metrics, clipped: false };
  let intervene;
  const call = createSceneTools({ outputRoot: "granted" }, async (_options, _scene, ctx) => {
    const files = [{ path: "output/review.png" }];
    if (!ctx.propose) return { files, reviewMetrics: metrics };
    const candidate = ctx.propose(metrics);
    assert.equal(candidate.scene.camera.distance, 6);
    if (intervene) await intervene();
    candidate.checkCurrent();
    return { files, reviewMetrics: measured, refinedFrom: metrics };
  });
  const { sceneId } = await call("scene_create", { ...recipe, camera: { distance: 2 } });
  const check = async (revision, settings) => {
    const { jobId } = await call("scene_preview", { sceneId, revision, ...settings });
    return call("scene_status", { jobId, waitSeconds: 1 });
  };
  const guided = await check(1, { review: true });
  assert.equal(guided.revision, 1);
  assert.equal(guided.refinement, undefined);
  const refined = await check(1, { refine: true });
  assert.equal(refined.state, "completed");
  assert.equal(refined.refinement.fromRevision, 1);
  assert.equal(refined.revision, 2);
  assert.equal(refined.reviewMetrics.clipped, false);
  assert.equal((await call("scene_get", { sceneId })).scene.camera.distance, 6);
  const next = await call("scene_update", { sceneId, revision: 2, changes: { camera: { distance: 2 } } });
  intervene = () => call("scene_update", { ...next, changes: { title: "Keep my edit" } });
  const stale = await check(3, { refine: true });
  assert.equal(stale.code, "THREE_D_REVISION_CHANGED");
  assert.equal((await call("scene_get", { sceneId })).scene.title, "Keep my edit");
});

test("inspection proposals target the reviewed revision and never overwrite later human edits", async () => {
  const call = createSceneTools({ outputRoot: "granted" }, async (_options, _scene, ctx) => {
    assert.ok(ctx.inspection && ctx.review);
    return { files: [{ path: "output/review.png" }], previewJpeg: "private",
      reviewMetrics: { belowGround: true, clipped: true, lift: 0.25 } };
  });
  const { sceneId, revision } = await call("scene_create", { ...recipe, reference: ref,
    camera: { distance: 1, azimuth: 20, target: [0, 8, 1] } });
  const { jobId } = await call("scene_preview", { sceneId, revision, review: true });
  const checked = await call("scene_status", { jobId, waitSeconds: 1 });
  assert.equal(checked.state, "completed");
  assert.equal(checked.views.length, 9);
  assert.equal(checked.views.at(-1), "reference");
  assert.equal(checked.recommendedChanges.camera.azimuth, 20);
  assert.equal(checked.recommendedChanges.camera.target, undefined);
  assert.deepEqual(checked.recommendedChanges.partEdits, [{ id: "stand", position: [0, 0, 0.5] }]);
  assert.equal((await call("scene_get", { sceneId })).revision, revision);
  assert.equal((await call("scene_get")).jobs[0].previewJpeg, undefined);
  const change = { sceneId, revision, changes: checked.recommendedChanges };
  assert.equal((await call("scene_update", change)).revision, 2);
  assert.equal((await call("scene_status", { jobId })).recommendedChanges, undefined);
  assert.equal((await call("scene_update", change)).code, "THREE_D_REVISION_CHANGED");
  const other = await call("scene_create", recipe);
  const sheet = await call("scene_preview", { sceneId: other.sceneId, revision: 1, inspection: true });
  assert.equal(sheet.views.at(-1), "three-quarter");
  assert.equal((await call("scene_status", { jobId: sheet.jobId, waitSeconds: 1 })).state, "completed");
});
