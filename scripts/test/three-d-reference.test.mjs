/** FR-TOOL-001/004. Compare synthetic cutouts offline using Blender's own NumPy. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createSceneTools } from "../../integrations/acp/browser-runtime/launchers/three-d/tools.mjs";
import { engineEnvironment } from "../../integrations/acp/browser-runtime/launchers/three-d/dependencies.mjs";

const blender = process.env.ORCHESTRA_TEST_BLENDER;
test("reference comparison separates shape, proportions and palette and declines ambiguous subjects", {
  skip: blender ? false : "Set ORCHESTRA_TEST_BLENDER to the local Blender executable",
}, async t => {
  assert.ok(isAbsolute(blender));
  const cwd = await mkdtemp(join(tmpdir(), "orchestra-reference-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const helper = resolve(import.meta.dirname, "../../integrations/acp/browser-runtime/launchers/three-d/visual-review.py");
  const checks = `
import runpy, sys
import numpy as np
review = runpy.run_path(sys.argv[-1])
compare = review["compare_reference"]
quality = review["visual_quality"]

camera = np.zeros((80, 60, 4), dtype=np.float32)
camera[20:60, 20:40] = (1, 0, 0, 1)
camera.flags.writeable = False
# Double the scale, offset the subject and change both backdrop and frame shape.
ref = np.ones((108, 144, 4), dtype=np.float32)
ref[8:88, 27:67] = (1, 0, 0, 1)
perfect = {"score": 100, "silhouette": 100, "color": 100, "proportions": 100}
assert compare(camera, ref) == perfect
assert compare(camera, camera) == perfect
assert quality(camera, 0.5, False, None)["proportions"] == 100
assert quality(camera, 0.5, True, None)["composition"] < quality(camera, 0.5, False, None)["composition"]
assert quality(camera, 1, False, None)["proportions"] == 50
assert quality(camera, 1, False, perfect)["proportions"] == 100
assert quality(np.zeros_like(camera), 1, False, None) == {"unavailable": "camera"}
dark = camera.copy()
dark[:, :, :3] = 0
lit = camera.copy()
lit[20:60, 20:40, :3] = np.linspace(0.05, 0.85, 20)[None, :, None]
plain = quality(dark, 0.5, False, None)
graded = quality(lit, 0.5, False, None)
assert graded["materials"] > plain["materials"] and graded["lighting"] > plain["lighting"]
assert graded["score"] > plain["score"]
ref[8:88, 27:67] = (0, 0, 1, 1)
blue = compare(camera, ref)
assert blue["color"] < 25 and blue["silhouette"] == blue["proportions"] == 100
assert 0 <= blue["score"] < 100

square = camera.copy()
square[20:60, 10:50] = (1, 0, 0, 1)
wide = compare(camera, square)
assert wide == {"score": 62, "silhouette": 50, "color": 100, "proportions": 50}
square[30:50, 20:40] = 0
hollow = compare(square, camera)
assert hollow["proportions"] == 50 and hollow["silhouette"] == 25
assert hollow["score"] < wide["score"]

blank = np.ones_like(camera)
faint = blank.copy()
faint[20:60, 20:40] = (0.98, 0.98, 0.98, 1)
noisy = blank.copy()
noisy[::2, ::2] = (0, 0, 0, 1)
cropped = camera[20:60]
for invalid in [blank, blank * 0, faint, noisy, cropped, np.full_like(blank, np.nan)]:
    assert compare(camera, invalid) == {"unavailable": "reference"}
    assert compare(invalid, camera) == {"unavailable": "camera"}
`;
  await promisify(execFile)(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-use-system-env",
    "--python-exit-code", "1", "--python-expr", checks, "--", helper],
  { cwd, env: engineEnvironment(cwd), windowsHide: true, timeout: 60_000 });
});

const cache = process.env.ORCHESTRA_TEST_3D_CACHE;
test("a real Blender review detects an assembly gap and the repaired model matches the assigned image", {
  skip: cache ? false : "Set ORCHESTRA_TEST_3D_CACHE to the local 3D engine cache",
  timeout: 180_000,
}, async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-review-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const options = { cache, scratch: join(root, "scratch"), outputRoot: join(root, "output") };
  await mkdir(options.scratch);
  await mkdir(options.outputRoot);
  async function preview(call, draft, review) {
    const { sceneId, revision } = draft;
    let job = await call("scene_preview", { sceneId, revision, review });
    while (job.state === "running") job = await call("scene_status", { jobId: job.jobId, waitSeconds: 5 });
    assert.equal(job.state, "completed", job.code);
    return job;
  }
  const recipe = {
    title: "Lagoon flask", ground: "none", resolution: "720x720", background: "#F0F3FA",
    camera: { azimuth: 12, elevation: 9, distance: 5.4, target: [0, 0, 1.5] },
    objects: [
      { id: "body", shape: "loft", color: "#02747E", metallic: 0.25, roughness: 0.24, position: [0, 0, 1],
        sections: [[0, 0.56], [0.08, 0.68], [0.25, 0.73], [1.25, 0.72], [1.53, 0.61], [1.77, 0.29], [2, 0.29]]
          .map(([z, r]) => [z, r, r, 0, 0]) },
      { id: "rim", shape: "cylinder", size: [0.7, 0.7, 0.16], position: [0, 0, 2.08],
        color: "#FFBB4A", metallic: 0.86, roughness: 0.28, bevel: 0.032 },
      { id: "cork", shape: "cylinder", size: [0.5, 0.5, 0.34], position: [0, 0, 2.33],
        color: "#A95523", finish: { pattern: "wood", accent: "#E5A45F" }, bevel: 0.04 },
    ],
  };
  const source = createSceneTools(options);
  const still = await preview(source, await source("scene_create", recipe), false);
  const path = join(root, still.files[0].path);
  const reference = { assetId: "flask", revision: 1 };
  const call = createSceneTools({ ...options, sceneInputs: [{ ...reference, path, format: "png",
    sha256: createHash("sha256").update(await readFile(path)).digest("hex") }] });
  const detached = structuredClone(recipe);
  detached.objects[2].position[2] += 0.55;
  const draft = await call("scene_create", { ...detached, reference });
  const before = await preview(call, draft, true);
  assert.equal(before.views.at(-1), "reference");
  assert.ok(before.reviewMetrics.partGaps.z);
  assert.equal(before.placementSuggestion.changes.partEdits[0].id, "cork");
  assert.equal((await call("scene_get", { sceneId: draft.sceneId })).revision, 1);
  const after = await preview(call, await call("scene_update", before.placementSuggestion), true);
  const { referenceMatch, quality } = after.reviewMetrics;
  assert.equal(quality.proportionBasis, "reference");
  assert.equal(quality.proportions, referenceMatch.proportions);
  assert.ok(referenceMatch.score >= 90);
  assert.ok(referenceMatch.silhouette > before.reviewMetrics.referenceMatch.silhouette);
  assert.ok(referenceMatch.proportions > before.reviewMetrics.referenceMatch.proportions);
  assert.equal(after.reviewMetrics.partGaps, undefined);
  assert.equal(after.placementSuggestion, undefined);
  assert.equal((await call("scene_status", { jobId: before.jobId })).placementSuggestion, undefined);
  assert.deepEqual(await readdir(options.scratch), []);
});
