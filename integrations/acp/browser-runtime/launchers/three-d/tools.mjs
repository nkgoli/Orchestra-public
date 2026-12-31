/** Session-local draft revisions, cancellable jobs and one-shot paid requests for 3D creation. */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeScene, reviseRecipe, SceneInputError, sceneTools, validateInput } from "./scene.mjs";

import { imageCatalog } from "./images.mjs";

const fail = code => { throw new Error(code); };

const explanations = {
  THREE_D_IMAGE_RENDER_FAILED: "Local image reconstruction or rendering failed. Use one clearly visible, centered subject on a transparent or plain background. No remote service was used.",
  THREE_D_IMAGE_UNAVAILABLE: "Use the exact ID and revision of a PNG or JPEG from scene_get sceneInputs. The Task must still hold the same verified image.",
  THREE_D_TASK_OUTPUT_REQUIRED: "Render in a local Task with artifactPolicy projectOutput and writable Output.",
  THREE_D_INPUT_INVALID: "Check fields, bounded dimensions, colors, bevels and coordinates against the tool schema.",
  THREE_D_SCENE_NOT_FOUND: "List drafts with scene_get without arguments. Check saved Task Output before restoring a recipe in a new session.",
  THREE_D_JOB_NOT_FOUND: "List recent jobs with scene_get without arguments and check existing Task Output before considering a new render. Never repeat a potentially billed request.",
  THREE_D_REVISION_CHANGED: "Read scene_get and apply edits to the current revision.",
  THREE_D_RENDER_BUSY: "Use scene_get without arguments to find the running job, then wait with scene_status before starting another.",
  THREE_D_RENDER_TIMEOUT: "This render timed out. Try a shorter duration, lower resolution or fewer formats.",
  THREE_D_SESSION_FULL: "This session has reached its draft or paid request limit.",
  THREE_D_REQUEST_USED: "A previous session reserved this request. Check fal history and the original Task. Never resubmit automatically.",
  THREE_D_WINDOWS_X64_REQUIRED: "Local 3D rendering requires 64-bit Windows on x86.",
  THREE_D_REQUEST_CONFLICT: "This request ID already identifies a different asset.",
  THREE_D_APPROVAL_DECLINED: "Payment was not approved. Continue locally. Do not ask again automatically.",
  THREE_D_APPROVAL_UNAVAILABLE: "The native payment prompt could not open. No automatic approval is allowed.",
  THREE_D_PAYMENT_UNCERTAIN: "A paid request may have been submitted. Check fal history before any new request. Do not retry automatically.",
  THREE_D_PAID_ASSET_UNAVAILABLE: "fal returned a result but the asset could not be saved. Recover it from fal history. Do not pay again.",
};

// Only declared field paths and authored advice belong in rejected-call receipts.
// In particular, even an unexpected field name can contain the caller's private data.
function correctionAction({ path, rule }) {
  if (rule.startsWith("allows only ") && /\.partEdits\[\d+\]$/u.test(path))
    return "A part edit requires an existing ID and changed fields. To change shape, replace the complete objects list.";
  if (rule.startsWith("allows only ")) return "Remove unlisted fields from this object. Keep only the keys in the message.";
  if (rule === "is not supported for this shape") return "Remove this modifier or choose a shape that supports it. To change a shape, replace objects instead of using partEdits.";
  if (rule === "must use unique part IDs") return "Give each part a distinct ID, then update its bindings, shape keys and physics references together.";
  if (rule === "must use each shared edge twice in opposite directions") return "Check for a third face on the edge. Otherwise reverse the face winding by swapping two indices, then recheck neighboring faces.";
  if (rule === "must not repeat a triangle") return "Remove the duplicate face. Changing its vertex order still describes the same triangle.";
  if (rule === "must have nonzero area") return "Choose three distinct, non-collinear vertices. Remove the face if it duplicates a line.";
  if (rule === "must choose either objects or partEdits") return "Keep partEdits for existing parts, or submit the complete objects list for additions, removals or new shapes.";
  if (rule === "must choose either a procedural pattern or baseMap") return "Remove pattern to keep the assigned texture, or remove baseMap to keep the procedural surface.";
  if (rule === "must not form a cycle") return "Remove the parent from the root bone. Follow each parent chain back to that root.";
  if (rule === "must keep the editable scene within 112 KiB for a later scene_create")
    return "Reduce the full draft. Replace repeated parts with an array or describe a dense mesh with fewer loft rings.";
  if (rule === "supports one reconstructed subject per scene") return "Keep a single imageModel in this scene and reconstruct additional subjects in separate drafts.";
  if (rule === "needs shape imageModel and an assigned image, without modifiers, color or finish") return "Set shape to imageModel. Keep position and the assigned imageModel reference, and remove material and geometry modifiers.";
  const field = path.replace(/\[\d+\]/gu, "").split(".").at(-1);
  switch (field) {
    case "shape": return path.includes(".cutouts") ? "Use a box, cylinder or sphere for the volume to subtract."
      : "Select a listed primitive, loft for a ring profile, sweep for a curved tube, or mesh for indexed faces.";
    case "position": return "Supply the center as [x, y, z]. Z points up. For an upright box on the floor, set z to half its height.";
    case "size": return "Use three positive full dimensions [width, depth, height]. Double radii to get diameters.";
    case "bevel": return "Set bevel to 0 to remove it. For a box, cone or cylinder without cuts, use at most one quarter of the shortest dimension.";
    case "color": case "accent": case "background": case "ground": return "Use a six-digit RGB hex color such as #3399CC.";
    case "sections": return "Use [z, xRadius, yRadius, xOffset, yOffset] rings. Merge duplicate heights, sort by increasing z and keep both radii positive.";
    case "path": return "Use [x, y, z, radius] rows with positive radii. Remove repeated positions and use an offset bend instead of reversing in place.";
    case "triangles": return "Give each face three zero-based indices into vertices. After removing a vertex, remap all affected indices.";
    case "vertices": return "Use distinct XYZ points spanning all three axes. Remove unused points and renumber their triangle indices.";
    case "partEdits": return "Use each current part ID once. Read scene_get with includePartIds:true and keep the current revision.";
    case "partId": return "Use an exact ID from the object's id field. For edits, read scene_get with includePartIds:true.";
    case "assetId": case "reference": case "imageModel": return "Use scene_get without arguments and copy an assigned image's exact assetId and revision from sceneInputs.";
    case "constraints": return "Connect two different body IDs once. At least one must be dynamic. Set pivot in world coordinates.";
    case "collider": return "Omit collider for automatic selection, or use convexHull when the dimensions differ.";
    case "parent": case "bone": case "bones": return "Check the rig's bone IDs. Each parent, binding and bone track must refer to an existing bone.";
    case "wave": return "Use wave without rotations and allow at least four frames per cycle.";
  }
}

function errorFor(error, fallback = "THREE_D_RENDER_FAILED") {
  // Avoid exposing paths, external response text or tool arguments through job receipts.
  if (error instanceof SceneInputError) {
    const action = correctionAction(error);
    return { code: error.message, message: error.hint, ...(action && { correction: { field: error.path, action } }) };
  }
  const code = /^THREE_D_[A-Z0-9_]{1,55}$/u.test(error?.message) ? error.message : fallback;
  return { code, message: explanations[code] ?? (/DOWNLOAD|DIGEST|INTEGRITY|INSTALL|CACHE/u.test(code)
    ? "A local engine could not be installed or verified. Check disk space and network access."
    : "Check the current scene, session and reported stage before continuing.") };
}

// Propose changes only for the inspected revision. Never move characters away from their rigs.
function reviewFixes(metrics, draft, revision) {
  if (!draft || draft.revision !== revision) return;
  const { scene } = draft;
  const fixes = {};
  if (metrics.clipped) {
    const { azimuth, elevation, fov } = scene.camera;
    if (metrics.fitDistance > scene.camera.distance)
      fixes.camera = { ...draft.recipe.camera, distance: metrics.fitDistance };
    else if (draft.recipe.camera?.distance !== undefined || draft.recipe.camera?.target)
      fixes.camera = { azimuth, elevation, fov };
  }
  if (metrics.belowGround && metrics.lift > 0 && !scene.physics && !scene.bones?.length && !scene.shapeKeys?.length &&
      scene.objects.every(part => part.position[2] + metrics.lift <= 100)) {
    fixes.partEdits = scene.objects.map(({ id, position: [x, y, z] }) => ({ id, position: [x, y, z + metrics.lift] }));
    if (!fixes.camera && draft.recipe.camera) {
      const { azimuth, elevation, fov } = scene.camera;
      fixes.camera = { azimuth, elevation, fov };
    }
  }
  if (Object.keys(fixes).length) return fixes;
}

// Offer a translation only when the measured split agrees with the recipe's
// centered, axis-aligned bounds. Overlapping projections cannot prove contact.
function separatedGroup(parts, axis, [low, high]) {
  const left = [], right = [], moving = new Set();
  const tolerance = 1e-5; // Blender stores positions as floats.
  for (const part of parts) {
    if (part.rotation.some(Boolean) || part.subdivision || part.cutouts || part.relief || part.array || part.imageModel) return;
    const center = part.position[axis], half = part.size[axis] / 2;
    if (center + half <= low + tolerance) {
      if (Math.abs(center + half - low) <= tolerance) left.push(part);
    } else if (center - half >= high - tolerance) {
      moving.add(part.id);
      if (Math.abs(center - half - high) <= tolerance) right.push(part);
    } else return;
  }
  // A diagonal offset may indicate separate props. Look for facing surfaces
  // whose projections overlap on both other axes before proposing an edit.
  if (left.some(a => right.some(b => a.position.every((n, i) =>
    i === axis || Math.abs(n - b.position[i]) < (a.size[i] + b.size[i]) / 2)))) return moving;
}

// Contact is an artistic decision. Return explicit scene_update arguments
// separately from reviewFixes so even refine:true never closes a gap.
function placementSuggestion(metrics, draft) {
  const { scene, sceneId, revision } = draft;
  const { groundGap = 0, partGaps = {} } = metrics;
  const axes = Object.keys(partGaps);
  if ((!groundGap && !axes.length) || axes.length > 1 || metrics.clipped || metrics.belowGround ||
      scene.physics || scene.bones?.length || scene.shapeKeys?.length || scene.clips?.length) return;
  const axis = ["x", "y", "z"].indexOf(axes[0]);
  const gap = partGaps[axes[0]];
  const moving = gap && separatedGroup(scene.objects, axis, gap);
  if (gap && !moving) return;
  const partEdits = [];
  for (const part of scene.objects) {
    const shift = moving?.has(part.id);
    if (!groundGap && !shift) continue;
    const position = [...part.position];
    if (shift) position[axis] -= gap[1] - gap[0];
    position[2] -= groundGap;
    partEdits.push({ id: part.id, position });
  }
  const suggestion = { sceneId, revision, changes: { partEdits } };
  // A valid draft can still exceed the position or recipe byte budget after
  // translation. Suppress only an invalid suggestion, keeping the inspection.
  try {
    validateInput(sceneTools.find(tool => tool.name === "scene_update").inputSchema, suggestion);
    normalizeScene(reviseRecipe(draft, suggestion.changes));
    return suggestion;
  } catch (error) {
    if (!(error instanceof SceneInputError)) throw error;
  }
}

const localRender = async (...args) => (await import("./render.mjs")).renderScene(...args);
const cloudAsset = async (...args) => (await import("./paid-asset.mjs")).requestAsset(...args);

/** Construct one bounded tool session. Dependencies load only for an explicitly selected operation. */
export function createSceneTools(options, render = localRender, requestAsset = cloudAsset) {
  const drafts = new Map(), jobs = new Map(), requests = new Map();
  let active;
  const view = job => structuredClone({
    ...job.status, elapsedMs: Math.round((job.finished ?? performance.now()) - job.started),
  });

  function start(mode, args, draft) {
    if (!options.outputRoot) fail("THREE_D_TASK_OUTPUT_REQUIRED");
    const paid = mode === "asset";
    const formats = mode === "preview" ? ["png"] : paid ? ["glb"] : (args.formats ?? ["blend", "glb", "godot", "web", "mp4", "png"]).slice().sort();
    const inspection = mode === "preview" && (args.inspection === true || ((args.review === true || args.refine === true) && !!draft.scene.reference));
    const refine = mode === "preview" && args.refine === true;
    const review = mode === "preview" && (args.review === true || inspection || refine);
    const key = JSON.stringify([mode, draft?.sceneId, draft?.revision, formats, review, inspection, refine]);
    if (paid) {
      const previous = requests.get(args.requestId);
      if (previous) {
        if (previous.prompt !== args.prompt) fail("THREE_D_REQUEST_CONFLICT");
        return view(previous.job);
      }
      if (requests.size >= 8) fail("THREE_D_SESSION_FULL");
    } else {
      const previous = [...jobs.values()].find(job => job.key === key && ["running", "completed"].includes(job.status.state));
      if (previous) return view(previous);
    }
    if (active) fail("THREE_D_RENDER_BUSY");
    const controller = new AbortController(), started = performance.now();
    const status = { jobId: randomUUID(), mode, formats, ...(review && { views: inspection
      ? ["front", "right", "back", "top", "authored", "close-up", "silhouette", "wireframe", draft.scene.reference ? "reference" : "three-quarter"]
      : ["front", "right", "top", "authored"] }), state: "running", stage: paid ? "awaiting_approval" : "preparing",
      ...(paid ? { requestId: args.requestId, provider: "fal", model: "tripo3d/h3.5/text-to-3d" }
        : { sceneId: draft.sceneId, revision: draft.revision }), timings: [] };
    const job = { status, started, key, controller };
    // Retain every paid receipt for this session, including denials and uncertain outcomes.
    if (jobs.size >= 64) jobs.delete([...jobs.keys()].find(id => jobs.get(id).status.mode !== "asset"));
    if (paid) requests.set(args.requestId, { prompt: args.prompt, job });
    jobs.set(status.jobId, job);
    active = job;
    const timer = setTimeout(() => {
      if (status.stage !== "saving") controller.abort(new Error("THREE_D_RENDER_TIMEOUT"));
    }, 30 * 60_000);
    let last = started;
    const progress = stage => {
      const now = performance.now();
      if (status.timings.length < 32) status.timings.push({ stage: status.stage, ms: Math.round(now - last) });
      status.stage = stage;
      last = now;
    };
    const context = { progress, mode, formats, review, inspection, signal: controller.signal,
      ...(paid ? {} : { recipe: draft.recipe }) };
    let corrected;
    if (refine) {
      const checkCurrent = () => {
        if (drafts.get(draft.sceneId) !== draft) fail("THREE_D_REVISION_CHANGED");
      };
      context.propose = metrics => {
        checkCurrent();
        const changes = reviewFixes(metrics, draft, draft.revision);
        if (!changes || (metrics.belowGround && !changes.partEdits)) return;
        const recipe = reviseRecipe(draft, changes);
        const scene = normalizeScene(recipe);
        corrected = { sceneId: draft.sceneId, revision: draft.revision + 1, recipe, scene };
        return { scene, checkCurrent };
      };
    }
    job.done = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return paid ? requestAsset(options, args, context) : render(options, draft.scene, context);
    }).then(({ files, previewJpeg, reviewMetrics, performanceReport, refinedFrom, blendVerification }) => {
      if (!Array.isArray(files) || !files.length) fail("THREE_D_OUTPUT_MISSING");
      if (refinedFrom && corrected) {
        // A competing edit during rendering or publication always wins.
        if (drafts.get(draft.sceneId) !== draft) fail("THREE_D_REVISION_CHANGED");
        drafts.set(draft.sceneId, corrected);
        status.refinement = { fromRevision: draft.revision, before: refinedFrom };
        status.revision = corrected.revision;
      }
      // Keep image bytes out of job listings, text receipts and unrelated tool calls.
      if (review) {
        job.previewJpeg = previewJpeg;
        job.reviewMetrics = reviewMetrics;
        const current = drafts.get(status.sceneId);
        if (reviewMetrics && current?.revision === status.revision)
          job.placementSuggestion = placementSuggestion(reviewMetrics, current);
      }
      if (performanceReport) status.performanceReport = performanceReport;
      if (mode === "export" && formats.includes("blend") && blendVerification) job.blendVerification = blendVerification;
      progress("saved");
      Object.assign(status, { state: "completed", files });
    }).catch(error => {
      const reason = controller.signal.reason ?? error;
      if (paid && status.stage !== "awaiting_approval") {
        const code = status.stage === "submitting" ? "THREE_D_PAYMENT_UNCERTAIN" : "THREE_D_PAID_ASSET_UNAVAILABLE";
        Object.assign(status, { state: "failed", code, message: explanations[code] });
      } else if (reason?.message === "THREE_D_CANCELLED") status.state = "cancelled";
      else Object.assign(status, { state: "failed", ...errorFor(reason, paid ? "THREE_D_APPROVAL_UNAVAILABLE" : undefined) });
      progress(status.stage);
    }).finally(() => { job.finished = performance.now(); clearTimeout(timer); active = undefined; });
    return view(job);
  }

  return async function call(name, args = {}, signal) {
    try {
      const spec = sceneTools.find(tool => tool.name === name);
      if (!spec) fail("THREE_D_INPUT_INVALID");
      validateInput(spec.inputSchema, args);
      if (signal?.aborted) fail("THREE_D_CANCELLED");
      if (name === "scene_status" || name === "scene_cancel") {
        const job = jobs.get(args.jobId);
        if (!job) fail("THREE_D_JOB_NOT_FOUND");
        if (name === "scene_cancel" && active === job && job.status.stage !== "saving")
          job.controller.abort(new Error("THREE_D_CANCELLED"));
        if (active === job && (args.waitSeconds || name === "scene_cancel")) {
          await Promise.race([job.done, delay(1000 * (args.waitSeconds ?? 3), undefined, { signal, ref: false })]);
        }
        const receipt = view(job);
        if (name === "scene_status") {
          if (receipt.state === "completed" && job.blendVerification) receipt.blendVerification = { ...job.blendVerification };
          if (job.previewJpeg) receipt.previewJpeg = job.previewJpeg;
          if (job.reviewMetrics) {
            receipt.reviewMetrics = structuredClone(job.reviewMetrics);
            const current = drafts.get(receipt.sceneId);
            if (job.reviewMetrics.partGaps || job.reviewMetrics.groundGap) {
              receipt.placementCheck = "partGaps lists the widest empty interval per axis in pose one. groundGap measures clearance above the floor. Confirm which gaps are intentional.";
              if (job.placementSuggestion && current?.revision === receipt.revision) {
                receipt.placementSuggestion = structuredClone(job.placementSuggestion);
                if (job.reviewMetrics.partGaps) receipt.placementCheck += " The suggestion moves the group on the positive side of the split toward the other group.";
                if (job.reviewMetrics.groundGap) receipt.placementCheck += " The suggestion lowers the assembly to the floor.";
                receipt.placementCheck += " Only if contact is intended, pass placementSuggestion to scene_update and inspect again.";
              } else {
                receipt.placementCheck += " For an unintended gap, check the current draft and use scene_update to adjust the support or part centers, then inspect again. Z is up.";
              }
            }
            const corrections = reviewFixes(job.reviewMetrics, current, receipt.revision);
            if (corrections) receipt.recommendedChanges = corrections;
          }
        }
        return receipt;
      }
      if (name === "scene_request_asset") return start("asset", structuredClone(args));
      if (name === "scene_create") {
        if (drafts.size >= 32) fail("THREE_D_SESSION_FULL");
        const recipe = structuredClone(args);
        const sceneId = randomUUID(), revision = 1;
        const scene = normalizeScene(recipe);
        drafts.set(sceneId, { sceneId, revision, recipe, scene });
        return { sceneId, revision, canExport: Boolean(options.outputRoot), partIds: scene.objects.map(part => part.id) };
      }
      if (!args.sceneId) {
        const blender = options.cache && (await import("./dependencies.mjs")).blenderCacheStatus;
        return {
          ...(blender && { blender: await blender(options), canExport: Boolean(options.outputRoot) }),
          ...(options.sceneInputs?.length && { sceneInputs: imageCatalog(options.sceneInputs) }),
          drafts: [...drafts.values()].map(({ sceneId, revision, scene }) => ({ sceneId, revision, title: scene.title })),
          jobs: [...jobs.values()].slice(-8).map(view),
        };
      }
      const draft = drafts.get(args.sceneId);
      if (!draft) fail("THREE_D_SCENE_NOT_FOUND");
      if (name === "scene_get") {
        const scene = structuredClone(draft.recipe);
        if (args.includePartIds) scene.objects.forEach((part, i) => { part.id = draft.scene.objects[i].id; });
        return { sceneId: draft.sceneId, revision: draft.revision, scene };
      }
      if (draft.revision !== args.revision) fail("THREE_D_REVISION_CHANGED");
      if (name === "scene_update") {
        const recipe = reviseRecipe(draft, args.changes);
        const revision = draft.revision + 1;
        drafts.set(draft.sceneId, { sceneId: draft.sceneId, revision, recipe, scene: normalizeScene(recipe) });
        return { sceneId: draft.sceneId, revision };
      }
      return start(name === "scene_preview" ? "preview" : "export", args, draft);
    } catch (error) { return errorFor(error); }
  };
}
