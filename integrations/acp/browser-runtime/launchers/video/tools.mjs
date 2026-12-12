/** Bounded declarative video tools. A scoped launch owns the drafts, active job and private clip cache. */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { renderVideo } from "./render.mjs";

const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const scene = object({
  kind: { type: "string", enum: ["title", "explain", "math"], description: "HyperFrames title or explanation, or a Manim equation sequence." },
  title: text(68),
  lines: { type: "array", items: text(72), maxItems: 4, description: "Plain text, one step per line. Required except on title cards. Use Unicode math, no markup." },
  narration: { type: "string", maxLength: 440, description: "Optional English voiceover. Spell out symbols as spoken words." },
  duration: { type: "number", minimum: 3, maximum: 60, description: "Minimum seconds, defaults to 5. Extends to fit speech." },
}, ["kind", "title"]);
const videoId = text(36), jobId = text(36);
const number = { type: "integer", minimum: 1, maximum: 16, description: "Scene number, starting at 1." };
const revision = { type: "integer", minimum: 1 };
const tool = (name, description, inputSchema, readOnlyHint = false) => ({
  name, description, inputSchema, annotations: { readOnlyHint, destructiveHint: false, openWorldHint: name === "video_export" || name === "video_preview" },
});

export const videoTools = [
  tool("video_create", "Draft an explainer in this session from plain text. No downloads. Use a local projectOutput Task for rendering. Next call video_export, then video_status on that same connection.",
    object({ title: text(100), scenes: { type: "array", minItems: 1, maxItems: 16, items: scene } })),
  tool("video_storyboard", "Read a draft and its current revision. Omit videoId to list drafts and recent jobs.",
    object({ videoId }, []), true),
  tool("video_edit_scene", "Replace one scene at the current revision. Previous exports stay intact. Unchanged scenes can reuse rendered clips.",
    object({ videoId, revision, number, scene })),
  tool("video_preview", "Render one scene to a new Task Output MP4. Downloads required tools on first use. Poll video_status for the result.",
    object({ videoId, revision, number })),
  tool("video_export", "Render the complete video locally to Task Output. Downloads missing engines on first use. Wait for video_status to return completed and cite its output paths. Do not commit generated files.",
    object({ videoId, revision })),
  tool("video_status", "Read render progress or final output paths. Use waitSeconds 10 between updates. Remain on the same connection until complete.",
    object({ jobId, waitSeconds: { type: "integer", minimum: 0, maximum: 10 } }, ["jobId"]), true),
  tool("video_cancel", "Stop this session's active render. Previously finished exports remain untouched.", object({ jobId })),
];

const invalid = () => { throw new Error("VIDEO_INPUT_INVALID"); };
// Keep the wire schema and execution validation in sync, including unknown keys and Unicode lengths.
function validate(schema, value) {
  if (schema.type === "object") {
    if (!value || Array.isArray(value) || typeof value !== "object" ||
        !schema.required.every(key => Object.hasOwn(value, key))) invalid();
    for (const [key, v] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) invalid();
      validate(schema.properties[key], v);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > schema.maxItems) invalid();
    for (const v of value) validate(schema.items, v);
  } else if (schema.type === "string") {
    if (typeof value !== "string" || (schema.enum && !schema.enum.includes(value)) ||
        value.trim().length < (schema.minLength ?? 0) || [...value].length > schema.maxLength ||
        /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u.test(value)) invalid();
  } else if (!Number.isFinite(value) || (schema.type === "integer" && !Number.isSafeInteger(value)) ||
      value < schema.minimum || value > (schema.maximum ?? Number.MAX_SAFE_INTEGER)) invalid();
}

function normalize(input) {
  const lines = input.lines?.map(line => line.trim()) ?? [];
  if (!lines.length && input.kind !== "title") throw new Error("VIDEO_SCENE_NEEDS_LINES");
  return { kind: input.kind, title: input.title.trim(), lines, duration: input.duration ?? 5, narration: input.narration?.trim() ?? "" };
}

const explanations = {
  VIDEO_TASK_OUTPUT_REQUIRED: "Use a local Task with artifactPolicy projectOutput and a writable Output folder.",
  VIDEO_REVISION_CHANGED: "Read video_storyboard and use its current revision.",
  VIDEO_NARRATION_TOO_LONG: "Shorten the voiceover or split this scene, then export the updated draft.",
  VIDEO_OUTPUT_UNSAFE: "The Output location changed or contains a link. Check the Task output binding.",
  VIDEO_INPUT_INVALID: "Check the tool schema, character limits, scene number and required fields. Use plain text.",
  HYPERFRAMES_TEXT_OVERFLOW: "Shorten the scene's title or lines.",
  VIDEO_CACHE_INVALID: "Local video tools failed integrity checks. Reinstall the affected video tools before retrying.",
  VIDEO_SESSION_FULL: "This session has reached its draft limit.",
  VIDEO_RENDER_TIMEOUT: "Rendering exceeded 30 minutes. Preview a shorter scene to isolate the problem.",
};
const errorFor = error => {
  const code = /^(VIDEO|HYPERFRAMES)_[A-Z_]{1,55}$/u.test(error?.message) ? error.message : "VIDEO_RENDER_FAILED";
  return { code, message: explanations[code] ?? (/DOWNLOAD|DIGEST|INTEGRITY/.test(code)
    ? "A dependency could not be downloaded or verified. Check network access before retrying."
    : "Check the reported step and the current draft before retrying.") };
};

export function createVideoTools(options, render = renderVideo) {
  const drafts = new Map(), jobs = new Map(), clips = new Map();
  let active;
  const view = job => ({ ...job.status });
  function start(draft, number) {
    if (!options.outputRoot) throw new Error("VIDEO_TASK_OUTPUT_REQUIRED");
    const { videoId, revision, title, scenes } = draft;
    const same = [...jobs.values()].find(job => job.status.videoId === videoId && job.status.revision === revision &&
      job.status.number === number && ["running", "completed"].includes(job.status.state));
    if (same) return view(same);
    if (active) return { code: "VIDEO_RENDER_BUSY", activeJobId: active.status.jobId, next: "Wait for video_status before starting another render." };
    const selected = number ? [scenes[number - 1]] : scenes;
    const status = { jobId: randomUUID(), videoId, revision, ...(number ? { number } : {}),
      state: "running", stage: "preparing", sceneCount: selected.length };
    const controller = new AbortController();
    const job = { status, controller };
    if (jobs.size >= 64) jobs.delete(jobs.keys().next().value);
    jobs.set(status.jobId, job);
    active = job;
    const timer = setTimeout(() => controller.abort(new Error("VIDEO_RENDER_TIMEOUT")), 30 * 60_000);
    const progress = (stage, sceneNumber) => {
      status.stage = stage;
      if (sceneNumber) status.currentScene = sceneNumber;
    };
    job.done = Promise.resolve().then(() => render({ ...options, clips }, { title, scenes: selected }, {
      signal: controller.signal, progress,
    })).then(result => {
      Object.assign(status, { state: "completed", stage: "saved", ...result });
    }).catch(error => {
      const reason = controller.signal.reason ?? error;
      if (reason?.message === "VIDEO_CANCELLED") status.state = "cancelled";
      else Object.assign(status, { state: "failed", ...errorFor(reason) });
    }).finally(() => { clearTimeout(timer); active = undefined; });
    return view(job);
  }

  return async function call(name, args = {}, signal) {
    try {
      const spec = videoTools.find(t => t.name === name);
      if (!spec) invalid();
      validate(spec.inputSchema, args);
      if (name === "video_create") {
        if (drafts.size >= 32) throw new Error("VIDEO_SESSION_FULL");
        const videoId = randomUUID();
        const draft = { videoId, revision: 1, title: args.title.trim(), scenes: args.scenes.map(normalize) };
        drafts.set(videoId, draft);
        return { videoId, revision: 1, sceneCount: draft.scenes.length, canExport: Boolean(options.outputRoot) };
      }
      if (name === "video_status" || name === "video_cancel") {
        const job = jobs.get(args.jobId);
        if (!job) throw new Error("VIDEO_JOB_NOT_FOUND");
        if (name === "video_cancel" && active === job && job.status.stage !== "saving")
          job.controller.abort(new Error("VIDEO_CANCELLED"));
        if (active === job && (args.waitSeconds || name === "video_cancel"))
          await Promise.race([job.done, delay((args.waitSeconds ?? 3) * 1000, undefined, { signal, ref: false })]);
        return view(job);
      }
      if (!args.videoId) return { drafts: [...drafts.values()].map(({ videoId, revision, title }) => ({ videoId, revision, title })),
        jobs: [...jobs.values()].slice(-8).map(view) };
      const draft = drafts.get(args.videoId);
      if (!draft) throw new Error("VIDEO_DRAFT_NOT_FOUND");
      if (name === "video_storyboard") return structuredClone(draft);
      if (args.revision !== draft.revision) throw new Error("VIDEO_REVISION_CHANGED");
      if (args.number > draft.scenes.length) invalid();
      if (name === "video_edit_scene") {
        const scenes = draft.scenes.slice();
        scenes[args.number - 1] = normalize(args.scene);
        const revision = draft.revision + 1;
        drafts.set(args.videoId, { ...draft, revision, scenes });
        return { videoId: draft.videoId, revision, number: args.number };
      }
      return start(draft, args.number);
    } catch (error) { return errorFor(error); }
  };
}
