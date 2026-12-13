/** Bounded local creative sessions with revision checks, replayable job receipts and atomic Task Output. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SceneInputError, validateInput } from "./three-d/scene.mjs";

const filesByKind = {
  studio: ["index.html", "document.pdf", "lesson.pdf", "dashboard.pdf", "presentation.pdf", "model.stl", "drawing.svg", "recipe.json"],
  art: ["art.png", "art.svg", "art.json"],
  audio: ["audio.wav", "audio.json", "melody.mid", "audio.ogg"],
};

class CreationError extends Error {}
const fail = code => { throw new CreationError(code); };

async function directory(path, identity) {
  const meta = await lstat(path, { bigint: true });
  if (!isAbsolute(path) || !meta.isDirectory() || meta.isSymbolicLink() ||
      resolve(await realpath(path)) !== resolve(path) ||
      identity && (identity.ino !== meta.ino || identity.dev !== meta.dev)) fail("OUTPUT_UNSAFE");
  return meta;
}

/** Publish allowlisted data under a unique Task-relative directory. Cancellation before the final rename discards staging. */
export async function saveOutput(outputRoot, kind, data, signal) {
  signal.throwIfAborted();
  const entries = Object.entries(data);
  if (!Object.hasOwn(filesByKind, kind) || !entries.length ||
      entries.some(([name, content]) => !filesByKind[kind].includes(name) ||
        !(typeof content === "string" || content instanceof Uint8Array) || !content.length)) fail("OUTPUT_UNSAFE");
  const root = await directory(outputRoot);
  const id = randomUUID(), parent = join(outputRoot, kind), dest = join(parent, id);
  await mkdir(parent).catch(error => { if (error.code !== "EEXIST") throw error; });
  const folder = await directory(parent);
  const stage = await mkdtemp(join(parent, ".publish-"));
  const staging = await directory(stage);
  const verify = async () => {
    await directory(outputRoot, root);
    await directory(parent, folder);
    await directory(stage, staging);
  };
  const files = [];
  try {
    for (const [name, content] of entries) {
      await verify();
      const file = join(stage, name);
      await writeFile(file, content, { signal, flag: "wx" });
      const meta = await lstat(file);
      if (!meta.isFile() || meta.nlink !== 1 || meta.size !== Buffer.byteLength(content)) fail("OUTPUT_UNSAFE");
      files.push({ path: "output/" + kind + "/" + id + "/" + name,
        bytes: meta.size, sha256: createHash("sha256").update(content).digest("hex") });
    }
    if (await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; })) fail("OUTPUT_UNSAFE");
    await verify();
    signal.throwIfAborted();
    await rename(stage, dest);
    return files;
  } catch (error) {
    // A replaced directory no longer belongs to this operation. Never clean up a different grant.
    await verify().then(() => rm(stage, { recursive: true, force: true })).catch(() => {});
    throw error;
  }
}

/** Status and cancellation descriptors for either session. Waiting never restarts work. */
export function sessionTools(kind) {
  const jobId = { type: "string", minLength: 1, maxLength: 36 };
  return ["status", "cancel"].map(operation => ({
    name: kind + "_" + operation,
    description: operation === "status"
      ? "Poll with the returned jobId and waitSeconds 10. Check preview or cite completed export files. Use " + kind + "_get for recent jobs if a receipt was lost."
      : "Cancel the current job before its final save. Completed exports are preserved.",
    inputSchema: { type: "object", required: ["jobId"], additionalProperties: false,
      properties: operation === "status" ? { jobId, waitSeconds: { type: "integer", minimum: 0, maximum: 10 } } : { jobId } },
    annotations: { readOnlyHint: operation === "status", destructiveHint: false, openWorldHint: false },
  }));
}

const hints = {
  INPUT_INVALID: "Check the tool schema.",
  TASK_OUTPUT_REQUIRED: "Use a local Task with artifactPolicy projectOutput and writable Output.",
  REVISION_CHANGED: "Read the current draft and use its latest revision.",
  RENDER_BUSY: "Wait for the active job before starting a different render.",
  RENDER_TIMEOUT: "The local render timed out. Check the stage and requested dimensions or duration.",
  OUTPUT_UNSAFE: "Check the Task Output directory. Only ordinary files and folders are allowed.",
  SESSION_FULL: "This session has reached its draft limit.",
  CANCELLED: "The request stopped. Check recent jobs before starting another.",
  RENDER_FAILED: "Check the reported stage and local tools before trying again.",
};

/**
 * Own one MCP connection's current recipes and recent render receipts. Validation precedes
 * replacement and each job keeps its own snapshot. A disconnected poll only stops waiting.
 */
export function createSession({ kind, tools, options, normalize, render, errorFor }) {
  const id = kind + "Id", drafts = new Map(), jobs = new Map();
  let active;
  function describe(error) {
    const code = error instanceof CreationError ? error.message :
      error instanceof SceneInputError ? "INPUT_INVALID" : error?.name === "AbortError" ? "CANCELLED" : "RENDER_FAILED";
    if (code === "RENDER_FAILED") {
      const specific = errorFor?.(error);
      if (specific) return specific;
    }
    return { code: kind.toUpperCase() + "_" + code, message: error instanceof SceneInputError ? error.hint :
      hints[code] ?? "Use " + kind + "_get to find current drafts and recent jobs. Check existing Task Output before restoring an exported recipe." };
  }
  function view(job, media = false) {
    const { previewJpeg, previewWav, ...summary } = job.status;
    return structuredClone({ ...(media ? job.status : summary),
      elapsedMs: Math.round((job.finished ?? performance.now()) - job.started) });
  }

  function start(mode, args, draft) {
    if (!options.outputRoot) fail("TASK_OUTPUT_REQUIRED");
    const key = JSON.stringify([mode, draft[id], draft.revision, args.start ?? 0, args.formats?.slice().sort()]);
    const previous = [...jobs.values()].find(job => job.key === key && ["running", "completed"].includes(job.status.state));
    if (previous) return view(previous);
    if (active) fail("RENDER_BUSY");
    const controller = new AbortController(), { signal } = controller;
    const status = { jobId: randomUUID(), [id]: draft[id], revision: draft.revision, mode,
      state: "running", stage: "preparing", timings: [] };
    const job = { status, key, controller, started: performance.now() };
    if (jobs.size >= 32) jobs.delete(jobs.keys().next().value);
    jobs.set(status.jobId, job);
    active = job;
    let last = job.started;
    const progress = stage => {
      const now = performance.now();
      if (status.timings.length < 32) status.timings.push({ stage: status.stage, ms: Math.round(now - last) });
      status.stage = stage;
      last = now;
    };
    const timeout = setTimeout(() => {
      if (status.stage !== "saving") controller.abort(new CreationError("RENDER_TIMEOUT"));
    }, 10 * 60_000);
    job.done = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return render(options, structuredClone(draft.recipe), { signal, mode, progress, args });
    }).then(result => {
      if (mode === "export" && !result?.files?.length) fail("RENDER_FAILED");
      progress(mode === "export" ? "saved" : "previewed");
      Object.assign(status, result, { state: "completed" });
    }).catch(error => {
      const reason = signal.reason ?? error;
      progress(status.stage);
      if (reason instanceof CreationError && reason.message === "CANCELLED") status.state = "cancelled";
      else Object.assign(status, { state: "failed", ...describe(reason) });
    }).finally(() => { clearTimeout(timeout); job.finished = performance.now(); active = undefined; });
    return view(job);
  }

  return async function call(name, input = {}, signal) {
    try {
      const spec = tools.find(tool => tool.name === name);
      if (!spec) fail("INPUT_INVALID");
      validateInput(spec.inputSchema, input);
      signal?.throwIfAborted();
      const args = structuredClone(input), op = name.slice(kind.length + 1);
      if (op === "status" || op === "cancel") {
        const job = jobs.get(args.jobId);
        if (!job) fail("JOB_NOT_FOUND");
        if (op === "cancel" && active === job && job.status.stage !== "saving")
          job.controller.abort(new CreationError("CANCELLED"));
        if (active === job && (op === "cancel" || args.waitSeconds))
          await Promise.race([job.done, delay(1000 * (args.waitSeconds ?? 3), undefined, { signal, ref: false })]);
        return view(job, op === "status");
      }
      if (op === "create") {
        if (drafts.size >= 32) fail("SESSION_FULL");
        const ref = { [id]: randomUUID(), revision: 1 };
        drafts.set(ref[id], { ...ref, recipe: normalize(args) });
        return { ...ref, canExport: Boolean(options.outputRoot) };
      }
      if (op === "get" && !args[id]) return {
        drafts: [...drafts.values()].map(draft => ({ [id]: draft[id], revision: draft.revision, title: draft.recipe.title })),
        jobs: [...jobs.values()].slice(-8).map(job => view(job)),
      };
      const draft = drafts.get(args[id]);
      if (!draft) fail("DRAFT_NOT_FOUND");
      if (op === "get") return structuredClone(draft);
      if (draft.revision !== args.revision) fail("REVISION_CHANGED");
      if (op === "update") {
        const ref = { [id]: args[id], revision: draft.revision + 1 };
        drafts.set(ref[id], { ...ref, recipe: normalize({ ...draft.recipe, ...args.changes }) });
        return ref;
      }
      return start(op, args, draft);
    } catch (error) { return describe(error); }
  };
}
