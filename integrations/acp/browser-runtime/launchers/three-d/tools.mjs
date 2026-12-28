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
function errorFor(error, fallback = "THREE_D_RENDER_FAILED") {
  // Avoid exposing paths, external response text or tool arguments through job receipts.
  if (error instanceof SceneInputError) return { code: error.message, message: error.hint };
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
    }).then(({ files, previewJpeg, reviewMetrics, performanceReport, refinedFrom }) => {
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
      }
      if (performanceReport) status.performanceReport = performanceReport;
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
          if (job.previewJpeg) receipt.previewJpeg = job.previewJpeg;
          if (job.reviewMetrics) {
            receipt.reviewMetrics = structuredClone(job.reviewMetrics);
            if (job.reviewMetrics.partGaps || job.reviewMetrics.groundGap)
              receipt.placementCheck = "Check intended contact. partGaps lists the widest empty interval per axis in pose one. groundGap measures clearance above the floor. For an assembled object, fix unintended gaps with scene_update and inspect again. Positions are centers, Z is up.";
            const corrections = reviewFixes(job.reviewMetrics, drafts.get(receipt.sceneId), receipt.revision);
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
      if (!args.sceneId) return { ...(options.sceneInputs?.length && { sceneInputs: imageCatalog(options.sceneInputs) }), drafts: [...drafts.values()].map(({ sceneId, revision, scene }) =>
        ({ sceneId, revision, title: scene.title })), jobs: [...jobs.values()].slice(-8).map(view) };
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
