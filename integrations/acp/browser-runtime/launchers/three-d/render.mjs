/** Render one validated scene with local engines. Only finished, explicitly named files enter Task Output. */
import { optimizeModel } from "./optimize.mjs";
import { resolveImages } from "./images.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const godotFiles = ["godot/project.godot", "godot/main.tscn", "godot/orbit.gd", "godot/model.glb", "godot/view.json"];
const deliverables = new Set(["asset.glb", "scene.blend", "model.glb", "scene.json", "render.png", "preview.png",
  "review.png", "orbit.mp4", "index.html", ...godotFiles]);
const fail = code => { throw new Error(code); };

async function ordinary(path, file = false) {
  const info = await lstat(path);
  if (!isAbsolute(path) || info.isSymbolicLink() || resolve(await realpath(path)) !== resolve(path) ||
      (file ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) fail("THREE_D_OUTPUT_UNSAFE");
  return info;
}

async function receipt(path, name, signal) {
  const { size } = await ordinary(path, true);
  if (!size) fail("THREE_D_OUTPUT_MISSING");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return { path: name, bytes: size, sha256: hash.digest("hex") };
}

/**
 * Publish a fixed set of ordinary scratch files in one directory rename. Return Task-relative
 * paths, byte counts and SHA-256 digests. Cancellation before the rename leaves no published result.
 */
export async function saveFiles(outputRoot, dir, names, signal, blendMeshes) {
  signal.throwIfAborted();
  if (!names.length || names.some(name => !deliverables.has(name)) || new Set(names).size !== names.length)
    fail("THREE_D_OUTPUT_UNSAFE");
  const root = await ordinary(outputRoot);
  await ordinary(dir);
  const id = randomUUID(), parent = join(outputRoot, "three-d"), dest = join(parent, id);
  await mkdir(parent).catch(error => { if (error.code !== "EEXIST") throw error; });
  const grant = await ordinary(parent);
  // On different volumes, stage the final copy next to the destination so rename stays atomic.
  const stage = await mkdtemp(join(grant.dev === (await lstat(dir)).dev ? dir : parent, ".publish-"));
  const staged = await ordinary(stage);
  const files = [];
  let published = false;
  try {
    if (names.some(name => godotFiles.includes(name))) await mkdir(join(stage, "godot"));
    for (const name of names) {
      signal.throwIfAborted();
      const source = join(dir, name), target = join(stage, name);
      await ordinary(dirname(source));
      await ordinary(source, true);
      await ordinary(dirname(target));
      await copyFile(source, target, constants.COPYFILE_EXCL);
      files.push(await receipt(target, "output/three-d/" + id + "/" + name, signal));
    }
    if (blendMeshes !== undefined) {
      // Match the script's private success marker against the bytes staged for publication.
      const proof = join(dir, "blend-verified");
      const blend = files.find(file => file.path.endsWith("/scene.blend"));
      const expected = blend?.sha256 + " " + blendMeshes;
      const marker = await ordinary(proof, true).catch(() => undefined);
      if (!blend || !Number.isSafeInteger(blendMeshes) || blendMeshes < 1 || marker?.size !== expected.length ||
          await readFile(proof, { signal, encoding: "utf8" }) !== expected) fail("THREE_D_BLEND_VERIFICATION_FAILED");
    }
    // Never replace a changed grant or a pre-existing destination, including a dangling link.
    if ((await ordinary(outputRoot)).ino !== root.ino || (await ordinary(parent)).ino !== grant.ino ||
        (await ordinary(stage)).ino !== staged.ino) fail("THREE_D_OUTPUT_UNSAFE");
    if (await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; })) fail("THREE_D_OUTPUT_UNSAFE");
    signal.throwIfAborted();
    await rename(stage, dest);
    published = true;
    return files;
  } finally {
    if (!published) await ordinary(stage).then(info => info.ino === staged.ino &&
      rm(stage, { recursive: true, force: true })).catch(() => {});
  }
}

async function run(executable, args, dir, signal, code) {
  signal.throwIfAborted();
  if (!isAbsolute(executable)) fail(code);
  const { engineEnvironment } = await import("./dependencies.mjs");
  signal.throwIfAborted();
  const child = spawn(executable, args, {
    cwd: dir, env: engineEnvironment(dir), windowsHide: true, stdio: "ignore", shell: false,
  });
  const stop = () => child.kill();
  signal.addEventListener("abort", stop, { once: true });
  try {
    // Wait for close on cancellation too. The engines may still have handles open in scratch.
    const status = await new Promise(resolve => {
      let failed = false;
      child.once("error", () => { failed = true; });
      child.once("close", status => resolve(failed ? null : status));
    });
    signal.throwIfAborted();
    if (status !== 0) fail(code);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function encode(exe, scene, dir, signal) {
  const common = ["-nostdin", "-loglevel", "error", "-xerror", "-n"];
  // A missing frame would otherwise produce a valid, silently truncated video.
  for (let frame = 1; frame <= scene.fps * scene.duration; frame++) {
    signal.throwIfAborted();
    await ordinary(join(dir, "frames", String(frame).padStart(4, "0") + ".png"), true);
  }
  await run(exe, [...common, "-framerate", String(scene.fps), "-start_number", "1", "-i", "frames/%04d.png",
    "-an", "-c:v", "libx264", "-crf", "17", "-preset", "fast", "-pix_fmt", "yuv420p", "-threads", "4",
    "-movflags", "+faststart", "orbit.mp4"], dir, signal, "THREE_D_ENCODE_FAILED");
  await run(exe, [...common, "-i", "orbit.mp4", "-map", "0:v:0", "-f", "null", "-"],
    dir, signal, "THREE_D_DECODE_FAILED");
}

// Resolve only the five pinned files verified by ensureEngine. The output is also opened
// from disk, where imports from local files are blocked, and in Preview, which forbids data: scripts.
const viewerModules = new Map([
  ["three", "three.module.js"],
  ["three/loader", "GLTFLoader.js"],
  ["./three.core.js", "three.core.js"],
  ["../utils/BufferGeometryUtils.js", "BufferGeometryUtils.js"],
  ["../utils/SkeletonUtils.js", "SkeletonUtils.js"],
]);

/** Bundle trusted viewer code before inserting scene data. Never resolve imports against a Task checkout. */
async function bundleViewer(three, signal) {
  const { build } = await import("esbuild");
  const entry = await readFile(join(import.meta.dirname, "viewer.mjs"), { encoding: "utf8", signal });
  const result = await build({
    stdin: { contents: entry, sourcefile: "viewer.mjs" },
    platform: "browser", format: "esm", target: "es2022", bundle: true, write: false,
    supported: { "inline-script": true }, logLevel: "silent",
    plugins: [{
      name: "verified-three",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) => {
          const file = viewerModules.get(path);
          if (!file) throw new Error("THREE_D_VIEWER_IMPORT_UNSUPPORTED");
          return { path: file, namespace: "verified-three" };
        });
        builder.onLoad({ filter: /.*/, namespace: "verified-three" }, async ({ path }) => ({
          contents: await readFile(join(three, path), { encoding: "utf8", signal }),
        }));
      },
    }],
  }).catch(() => {
    signal.throwIfAborted();
    fail("THREE_D_VIEWER_BUNDLE_FAILED");
  });
  signal.throwIfAborted();
  return result.outputFiles[0].text;
}

/**
 * Write an offline, single-file Three.js viewer from verified modules and a scratch GLB.
 * User data travels only as base64 bytes. Aborting can leave a partial page in private scratch.
 */
export async function writeViewer(three, dir, view, signal) {
  const script = await bundleViewer(three, signal);
  const license = await readFile(join(three, "LICENSE"), { encoding: "utf8", signal });
  const model = await readFile(join(dir, "model.glb"), { signal });
  const html = (await readFile(join(import.meta.dirname, "viewer.html"), { encoding: "utf8", signal }))
    .replace("THREE_LICENSE", () => license)
    .replace("VIEWER_SCRIPT", () => script)
    .replace("VIEW_DATA", Buffer.from(view).toString("base64"))
    .replace("MODEL_DATA", model.toString("base64"));
  await writeFile(join(dir, "index.html"), html, { signal, flag: "wx" });
}

const project = `config_version=5
[application]
config/name="Orbit Studio"
run/main_scene="res://main.tscn"
[rendering]
renderer/rendering_method="gl_compatibility"
renderer/rendering_method.mobile="gl_compatibility"
anti_aliasing/quality/msaa_3d=2
`;
const main = `[gd_scene load_steps=3 format=3]

[ext_resource type="PackedScene" path="res://model.glb" id="1_asset"]
[ext_resource type="Script" path="res://orbit.gd" id="2_controls"]

[node name="Studio" type="Node3D"]
script = ExtResource("2_controls")

[node name="Camera3D" type="Camera3D" parent="."]

[node name="Model" parent="." instance=ExtResource("1_asset")]
`;

// An editor import can exit zero even if a scene dependency failed. Instantiate the real project,
// exercise its camera controls and require an explicit receipt. This script stays in scratch.
const check = `extends SceneTree

func _initialize() -> void:
	call_deferred("verify")

func verify() -> void:
	var studio = load("res://main.tscn").instantiate()
	root.add_child(studio)
	var models = studio.get_node("Model").find_children("*", "MeshInstance3D", true, false)
	if models.is_empty() or not studio.camera.is_current() or (studio.view.has("activeClip") and not studio.motion):
		quit(1)
		return
	var start = studio.camera.position
	studio.playing = true
	studio._process(0.05)
	if studio.camera.position.is_equal_approx(start):
		quit(1)
		return
	studio.reset_view()
	var marker = FileAccess.open("res://checked", FileAccess.WRITE)
	marker.store_string("ok")
	marker.close()
	quit()
`;

async function game(exe, dir, view, signal) {
  const path = join(dir, "godot");
  await mkdir(path);
  await copyFile(join(dir, "model.glb"), join(path, "model.glb"), constants.COPYFILE_EXCL);
  await copyFile(join(import.meta.dirname, "orbit.gd"), join(path, "orbit.gd"), constants.COPYFILE_EXCL);
  for (const [name, content] of [["main.tscn", main], ["project.godot", project], ["view.json", view], ["verify.gd", check]]) {
    await writeFile(join(path, name), content, { signal, flag: "wx" });
  }
  const args = ["--headless", "--path", path];
  await run(exe, [...args, "--import"], dir, signal, "THREE_D_GODOT_IMPORT_FAILED");
  await run(exe, [...args, "--quit-after", "5", "--script", "res://verify.gd"],
    dir, signal, "THREE_D_GODOT_CHECK_FAILED");
  if (await readFile(join(path, "checked"), "utf8").catch(() => "") !== "ok") fail("THREE_D_GODOT_CHECK_FAILED");
}

// Keep renderer output data-only. Reconstruct feedback from known checks, never copy free text
// from a scratch file. Missing measurements are different from a measured zero.
function readScores(value, fields, allowReference = false) {
  if (!value || typeof value !== "object") return;
  if (value.unavailable === "camera" || (allowReference && value.unavailable === "reference")) {
    return { unavailable: value.unavailable, advice: [value.unavailable === "reference"
      ? "Use an assigned image of one subject with a clear margin on a plain or transparent background."
      : "Frame the complete subject with a clear margin and enough visible detail, then inspect again."] };
  }
  if (fields.every(field => Number.isInteger(value[field]) && value[field] >= 0 && value[field] <= 100))
    return Object.fromEntries(fields.map(field => [field, value[field]]));
}

// Scores guide the next inspection. Deliberate framing, lighting and stylization take precedence.
function readVisualReview(result, metrics, hasReference) {
  const match = hasReference && readScores(metrics.referenceMatch, ["score", "silhouette", "proportions", "color"], true);
  if (match) {
    result.referenceMatch = match;
    if (!match.unavailable) {
      const advice = [];
      if (match.silhouette < 70) advice.push("Match the viewing angle first. Then compare the outline, gaps and landmarks before reshaping parts.");
      if (match.proportions < 80) advice.push("Compare width against height and adjust the stretched or compressed parts.");
      if (match.color < 75) advice.push("Compare the lit palette with the reference. Check light tint before editing surface colors.");
      if (advice.length) match.advice = advice;
    }
  }
  const quality = readScores(metrics.quality, ["score", "composition", "lighting", "materials", "proportions"]);
  if (!quality) return;
  result.quality = quality;
  if (quality.unavailable) return;
  quality.proportionBasis = match && !match.unavailable ? "reference" : "orthographic";
  const advice = [];
  if (quality.composition < 70) advice.push("Check Camera framing. Adjust target and distance to give the subject room without losing detail.");
  if (quality.lighting < 75) advice.push("Inspect shadows and highlights. Adjust environment intensity and light direction to recover tonal detail.");
  if (quality.materials < 60) advice.push("Inspect the finish at viewing size. Check roughness, texture scale and light direction if surfaces look flat.");
  if (quality.proportionBasis === "orthographic" && quality.proportions < 80)
    advice.push("Check perspective against the straight-on views. For lens distortion, step back and narrow the field of view.");
  if (advice.length) quality.advice = advice;
}

// Only forward the engine's measured values and a bounded JPEG, never scratch metadata or paths.
async function readReview(dir, signal, hasReference) {
  const report = join(dir, "review.json");
  if ((await ordinary(report, true)).size > 1024) fail("THREE_D_OUTPUT_INVALID");
  const source = await readFile(report, { encoding: "utf8", signal });
  let metrics;
  try {
    metrics = JSON.parse(source);
  } catch {
    fail("THREE_D_OUTPUT_INVALID");
  }
  const { triangles, dimensions, belowGround, clipped } = metrics ?? {};
  if (!Number.isSafeInteger(triangles) || triangles < 1 || triangles > 10_000_000 ||
      !Array.isArray(dimensions) || dimensions.length !== 3 ||
      !dimensions.every(n => Number.isFinite(n) && n >= 0 && n <= 1000) ||
      typeof belowGround !== "boolean" || typeof clipped !== "boolean") fail("THREE_D_OUTPUT_INVALID");
  const result = { reviewMetrics: { triangles, dimensions, belowGround, clipped } };
  readVisualReview(result.reviewMetrics, metrics, hasReference);
  // Only numeric world coordinates from the renderer cross the tool boundary.
  if (!belowGround && Number.isFinite(metrics.groundGap) && metrics.groundGap > 0 && metrics.groundGap <= 1000)
    result.reviewMetrics.groundGap = metrics.groundGap;
  for (const axis of ["x", "y", "z"]) {
    const gap = metrics.partGaps?.[axis];
    if (Array.isArray(gap) && gap.length === 2 && gap.every(n => Number.isFinite(n) && Math.abs(n) <= 1000) && gap[1] > gap[0])
      (result.reviewMetrics.partGaps ??= {})[axis] = gap;
  }
  if (belowGround && Number.isFinite(metrics.lift) && metrics.lift > 0 && metrics.lift <= 300)
    result.reviewMetrics.lift = metrics.lift;
  if (Number.isSafeInteger(metrics.poseSamples) && metrics.poseSamples >= 2 && metrics.poseSamples <= 9)
    result.reviewMetrics.poseSamples = metrics.poseSamples;
  if (clipped && Number.isFinite(metrics.fitDistance) && metrics.fitDistance >= 0.25 && metrics.fitDistance <= 500)
    result.reviewMetrics.fitDistance = metrics.fitDistance;
  // The full sheet remains usable if its optional inline thumbnail is missing or too large.
  const path = join(dir, "review.jpg"), limit = 384 * 1024;
  const image = await ordinary(path, true).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (image && image.size >= 5 && image.size <= limit) {
    const data = await readFile(path, { signal });
    if (data.length === image.size && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff &&
        data.at(-2) === 0xff && data.at(-1) === 0xd9) result.previewJpeg = data.toString("base64");
  }
  return result;
}

/**
 * Build a normalized Z-up scene with Blender. Only the selected formats install additional engines.
 * Review previews publish a four- or nine-view PNG and return measurements and an optional inline JPEG.
 * Cancellation stops the active child, discards scratch and preserves all previous exports.
 */
export async function renderScene(options, scene, { signal, progress, mode, formats, recipe, review = false, inspection = false, propose }) {
  const { outputRoot, scratch } = options;
  signal.throwIfAborted();
  await ordinary(outputRoot);
  await ordinary(join(outputRoot, "three-d")).catch(error => { if (error.code !== "ENOENT") throw error; });
  await ordinary(scratch);
  const { ensureEngine, blenderPython } = await import("./dependencies.mjs");
  const engine = name => ensureEngine(name, { ...options, signal, progress });
  const preview = mode === "preview";
  const sheet = preview && (review === true || inspection === true);
  if (preview) formats = ["png"];
  const images = await resolveImages(scene, options.sceneInputs, sheet, signal);
  const blender = await engine("blender");
  // This configuration stays in private scratch. A saved scene can name an assigned image,
  // but never a Python package, file path or alternative inference engine.
  const subject = images.scene.objects?.find(part => part.imageModel);
  const inference = subject && {
    image: subject.imageModel,
    resolution: scene.simplify ? 48 : 64,
    runtime: await engine("onnx"), encoder: await engine("tripoEncoder"), decoder: await engine("tripoDecoder"),
  };
  const godot = formats.includes("godot") && await engine("godot");
  const three = formats.includes("web") && await engine("three");
  const ffmpeg = formats.includes("mp4") && await engine("ffmpeg");
  const dir = await mkdtemp(join(scratch, "render-"));
  const names = [];
  try {
    async function draw(folder, resolved) {
      await resolved.write(folder);
      if (inference && folder === dir) {
        // Run ONNX outside Blender's process to isolate conflicting native libraries. The
        // validated interpreter and weights never come from the draft or its image.
        progress("reconstructing_image");
        await writeFile(join(dir, "inference.json"), JSON.stringify(inference), { signal, flag: "wx" });
        await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-use-system-env",
          "--python-exit-code", "1", "--python", join(import.meta.dirname, "image-model.py")],
          dir, signal, "THREE_D_IMAGE_RENDER_FAILED");
        // Isolated Python (-I) ignores PYTHONPYCACHEPREFIX. Redirect reads explicitly too.
        await run(blenderPython(blender), ["-I", "-B", "-X", "pycache_prefix=" + join(dir, "pycache"),
          join(import.meta.dirname, "image-field.py")],
          dir, signal, "THREE_D_IMAGE_RENDER_FAILED");
      } else if (inference) {
        // The optional second pass only adjusts placements and framing.
        await copyFile(join(dir, "field.bin"), join(folder, "field.bin"), constants.COPYFILE_EXCL);
      }
      progress("rendering_blender");
      // Direct callers get the same layout as the MCP. A reference occupies the ninth tile.
      const nineViews = sheet && (inspection || resolved.scene.reference);
      const request = JSON.stringify({ recipe: resolved.scene, formats, preview, review: sheet, ...(nineViews && { inspection: true }) });
      await writeFile(join(folder, "recipe.json"), request, { signal, flag: "wx" });
      await run(blender, ["--background", "--factory-startup", "--disable-autoexec", "--python-use-system-env",
        "--python-exit-code", "1", "--python", join(import.meta.dirname, "create-scene.py")],
        folder, signal, inference ? "THREE_D_IMAGE_RENDER_FAILED" : "THREE_D_BLENDER_FAILED");
    }
    await draw(dir, images);
    if (sheet) {
      const original = await readReview(dir, signal, Boolean(images.scene.reference));
      const candidate = propose?.(original.reviewMetrics);
      if (candidate) {
        // At most one extra local pass. Publish a correction only if the recheck clears both defects.
        const trial = await mkdtemp(join(dir, "refine-"));
        await draw(trial, await resolveImages(candidate.scene, options.sceneInputs, true, signal));
        const result = await readReview(trial, signal, Boolean(images.scene.reference));
        if (!result.reviewMetrics.clipped && !result.reviewMetrics.belowGround) {
          candidate.checkCurrent();
          progress("saving");
          return { ...result, refinedFrom: original.reviewMetrics, files: await saveFiles(outputRoot, trial, ["review.png"], signal) };
        }
      }
      progress("saving");
      return { ...original, files: await saveFiles(outputRoot, dir, ["review.png"], signal) };
    }
    if (preview) {
      await rename(join(dir, "render.png"), join(dir, "preview.png"));
      names.push("preview.png");
    } else if (formats.includes("png")) names.push("render.png");
    if (formats.includes("blend")) names.push("scene.blend");
    let performanceReport;
    if (formats.includes("glb") || godot || three) {
      progress("checking_model");
      const stats = await optimizeModel(join(dir, "model.glb"), scene.quality, signal);
      performanceReport = { ...stats, simplified: scene.simplify, quality: scene.quality };
    }
    if (formats.includes("glb")) {
      names.push("model.glb");
      if (recipe) {
        // Only the validated scene_create inputs are editable source. Do not persist
        // service grants, engine settings, local paths or job metadata.
        const objects = recipe.objects.map((part, index) => ({ ...part, id: scene.objects[index].id }));
        await writeFile(join(dir, "scene.json"), JSON.stringify({ ...recipe, objects }), { signal, flag: "wx" });
        names.push("scene.json");
      }
    }
    const { title, camera, ground, background, duration, width, height, environment, simplify } = scene;
    const view = JSON.stringify({ title, camera, ground, background, duration, width, height,
      environment, simplify, activeClip: scene.clips?.[0]?.id });
    if (godot) {
      progress("checking_godot");
      await game(godot, dir, view, signal);
      names.push(...godotFiles);
    }
    if (three) {
      progress("packaging_three");
      await writeViewer(three, dir, view, signal);
      names.push("index.html");
    }
    if (ffmpeg) {
      progress("encoding_ffmpeg");
      await encode(ffmpeg, scene, dir, signal);
      names.push("orbit.mp4");
    }
    progress("saving");
    const blendMeshes = formats.includes("blend") ? scene.objects.length : undefined;
    const files = await saveFiles(outputRoot, dir, names, signal, blendMeshes);
    const blendVerification = blendMeshes && { reopened: true, validMeshes: blendMeshes,
      sha256: files.find(file => file.path.endsWith("/scene.blend")).sha256 };
    return { files, ...(performanceReport && { performanceReport }), ...(blendVerification && { blendVerification }) };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
