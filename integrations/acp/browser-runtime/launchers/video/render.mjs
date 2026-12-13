/** Local, recipe-only rendering. No command lines, markup, Python or paths come from the model. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { captions, openCaptions } from "./captions.mjs";
import { checkSceneBudget, grantsFor } from "./tracks.mjs";
import { mixAudio } from "./mix.mjs";

export { captions };

const FPS = 30;
const fail = code => { throw new Error(code); };
const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Kokoro returns mono PCM WAV. Measure samples rather than estimating spoken length from words. */
export function waveSeconds(wav) {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") fail("VIDEO_AUDIO_INVALID");
  let rate = 0;
  for (let p = 12; p + 8 <= wav.length;) {
    const id = wav.toString("ascii", p, p + 4);
    const bytes = wav.readUInt32LE(p + 4);
    if (p + 8 + bytes > wav.length) break;
    if (id === "fmt " && bytes >= 16) rate = wav.readUInt32LE(p + 16);
    if (id === "data" && rate && bytes) return bytes / rate;
    p += 8 + bytes + bytes % 2;
  }
  fail("VIDEO_AUDIO_INVALID");
}

function ffmpeg(executable, cwd, args, signal, code) {
  signal.throwIfAborted();
  return new Promise((done, reject) => {
    const child = spawn(executable, ["-nostdin", "-loglevel", "error", "-xerror", ...args], {
      cwd, signal, windowsHide: true, stdio: "ignore", shell: false,
    });
    child.once("error", () => reject(new Error(code)));
    child.once("close", status => status === 0 ? done() : reject(new Error(code)));
  });
}

// Normalize both engines, pad each voice individually and encode one continuous audio track.
async function assemble(runtime, clips, dir, signal, captioned) {
  const args = [], filters = [], streams = [];
  const channels = clips.some(clip => clip.mix) ? "stereo" : "mono";
  for (const [index, clip] of clips.entries()) {
    const vi = index * 2, ai = vi + 1, d = clip.scene.duration.toFixed(6);
    args.push("-threads", "2", "-i", clip.video);
    if (clip.mix || clip.voice) args.push("-i", clip.mix ?? clip.voice);
    else args.push("-f", "lavfi", "-t", d, "-i", "anullsrc=r=48000:cl=mono");
    // Animated diagrams reserve a caption area. Fit older cards and math into the space
    // above it so even a full four-line lesson remains readable in a standalone MP4.
    const fill = clip.scene.kind === "explain" ? "0xfbf9f0" : "0x0e223a";
    const layout = captioned && clip.voice && !clip.scene.visual ? "scale=1088:612,pad=1280:720:96:0:" + fill : "scale=1280:720";
    filters.push("[" + vi + ":v]fps=30," + layout + ",setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1," +
      "trim=duration=" + d + ",setpts=PTS-STARTPTS[v" + index + "]");
    filters.push("[" + ai + ":a]aresample=48000,aformat=channel_layouts=" + channels + ",apad,atrim=duration=" + d +
      ",asetpts=PTS-STARTPTS[a" + index + "]");
    streams.push("[v" + index + "][a" + index + "]");
  }
  filters.push(streams.join("") + "concat=n=" + clips.length + ":v=1:a=1" + (captioned ? "[base]" : "[v]") + "[a]");
  if (captioned) {
    await writeFile(join(dir, "speech.ass"), openCaptions(clips), { signal, flag: "wx" });
    filters.push("[base]ass=speech.ass[v]");
  }
  await ffmpeg(runtime.ffmpeg, dir, [...args, "-filter_complex_threads", "2", "-filter_complex", filters.join(";"),
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-threads", "4", "-crf", "19", "-preset", "veryfast",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "video.mp4"], signal, "VIDEO_EXPORT_FAILED");
  await ffmpeg(runtime.ffmpeg, dir, ["-threads", "2", "-i", "video.mp4", "-map", "0:v:0", "-map", "0:a:0",
    "-f", "null", "-"], signal, "VIDEO_DECODE_FAILED");
}

// Show motion across a single scene and sample every scene of a full draft. Only
// the small review image crosses MCP. The draft MP4 never enters Task Output.
async function review(runtime, clips, dir, signal) {
  const frames = [];
  let start = 0;
  const fractions = clips.length === 1 ? [0.15, 0.42, 0.66, 0.88] : clips.length <= 4 ? [0.3, 0.75] : [0.55];
  for (const { scene } of clips) {
    const count = Math.round(scene.duration * FPS);
    for (const fraction of fractions) frames.push(start + Math.floor(count * fraction));
    start += count;
  }
  const cols = frames.length <= 6 || frames.length === 8 ? 2 : frames.length <= 9 ? 3 : 4;
  const width = cols === 2 ? 512 : cols === 3 ? 384 : 320;
  const select = frames.map(frame => "eq(n\\," + frame + ")").join("+");
  const tile = cols + "x" + Math.ceil(frames.length / cols);
  const filter = "select=" + select + ",scale=" + width + ":-2,tile=" + tile + ":nb_frames=" + frames.length + ":padding=2";
  const image = join(dir, "review.jpg");
  for (const quality of ["4", "11"]) {
    await ffmpeg(runtime.ffmpeg, dir, ["-threads", "2", "-i", "video.mp4", "-an", "-vf", filter,
      "-frames:v", "1", "-q:v", quality, "-update", "1", "-y", "review.jpg"], signal, "VIDEO_PREVIEW_FAILED");
    // Stay comfortably under the minimum wire limit even after base64 expansion.
    if ((await stat(image)).size <= 384 * 1024) {
      return { previewJpeg: (await readFile(image, { signal })).toString("base64"),
        sampleTimes: frames.map(frame => Number((frame / FPS).toFixed(3))) };
    }
  }
  fail("VIDEO_PREVIEW_TOO_LARGE");
}

async function ordinary(dir) {
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || resolve(await realpath(dir)) !== resolve(dir)) fail("VIDEO_OUTPUT_UNSAFE");
}

async function publish(outputRoot, dir, files, signal) {
  // Resolve the exact staging grant. Never follow a workspace-supplied videos junction or overwrite a file.
  await ordinary(outputRoot);
  const parent = join(outputRoot, "videos");
  await mkdir(parent).catch(error => { if (error.code !== "EEXIST") throw error; });
  await ordinary(parent);
  const id = randomUUID(), dest = join(parent, id);
  await mkdir(dest);
  const results = [];
  for (const name of files) {
    signal.throwIfAborted();
    await ordinary(dest);
    const source = join(dir, name);
    await copyFile(source, join(dest, name), constants.COPYFILE_EXCL);
    results.push({ path: "output/videos/" + id + "/" + name, bytes: (await stat(source)).size });
  }
  return results;
}

/** Shared dependency cache contains no media. Only this supervised session may reuse its scratch clips. */
export async function renderVideo(options, recipe, { signal, progress }) {
  const { scratch, outputRoot } = options;
  await ordinary(outputRoot);
  const math = recipe.scenes.some(s => s.kind === "math");
  const narration = recipe.scenes.some(s => s.narration);
  const useHtml = recipe.scenes.some(s => s.kind !== "math" && !s.backdrop);
  const useBrowser = useHtml || recipe.scenes.some(s => s.layers);
  const bindings = recipe.scenes.map(scene => grantsFor(scene, options.reviewedAssets));
  for (const grants of bindings) if (grants.length) await checkSceneBudget(grants);
  const { preparePython, renderMath, narrate } = await import("./python.mjs");
  const runtime = await preparePython({ ...options, signal, progress, math, narration });
  const hf = useBrowser ? await import("./hyperframes.mjs") : undefined;
  const web = await hf?.prepareHyperframes({ ...options, html: useHtml, signal, progress, ffmpeg: runtime.ffmpeg });
  const dir = await mkdtemp(join(scratch, "mix-"));
  const clips = [];
  let reused = 0;
  try {
    for (const [i, input] of recipe.scenes.entries()) {
      signal.throwIfAborted();
      const grants = bindings[i];
      const key = fingerprint([input, grants.map(asset => asset.sha256)]);
      if (options.clips.has(key)) {
        clips.push(options.clips.get(key));
        reused++;
        progress("reused", i + 1);
        continue;
      }
      const base = await mkdtemp(join(scratch, "clip-"));
      try {
        const video = join(base, "picture.mp4");
        let voice, seconds = 0;
        if (input.narration) {
          progress("narrating", i + 1);
          voice = join(base, "voice.wav");
          await narrate(runtime, { text: input.narration, output: voice, signal });
          seconds = waveSeconds(await readFile(voice));
        }
        const duration = Math.ceil(Math.max(input.duration, seconds + 0.45) * FPS) / FPS;
        if (duration > 60) fail("VIDEO_NARRATION_TOO_LONG");
        const scene = { ...input, duration };
        progress(input.kind === "math" ? "animating_math" : "animating", i + 1);
        const underlay = input.kind === "math" && scene.layers ? join(base, "math.mp4") : undefined;
        if (input.kind === "math") await renderMath(runtime, { scene, output: underlay ?? video, signal });
        if (input.kind !== "math" || scene.layers) {
          await hf.renderHyperframe(web, { scene, output: video, signal, grants, underlay });
        }
        const clip = { base, video, voice, seconds, scene };
        if (scene.audio) {
          progress("mixing_audio", i + 1);
          clip.mix = await mixAudio(ffmpeg, runtime, clip, grants.slice(scene.layers?.length ?? 0), signal);
        }
        options.clips.set(key, clip);
        clips.push(clip);
      } catch (error) {
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    progress("encoding");
    const standalone = options.format === "mp4";
    await assemble(runtime, clips, dir, signal, standalone && narration);
    const metrics = { seconds: Number(clips.reduce((sum, clip) => sum + clip.scene.duration, 0).toFixed(3)), reusedScenes: reused };
    if (options.preview) {
      progress("sampling");
      const sheet = await review(runtime, clips, dir, signal);
      signal.throwIfAborted();
      return { ...metrics, outputs: [], ...sheet };
    }
    const files = [];
    if (!standalone) {
      await writeFile(join(dir, "storyboard.json"), JSON.stringify({ ...recipe, renderedDurations: clips.map(c => c.scene.duration) }, null, 2) + "\n", { signal });
      files.push("storyboard.json");
      if (narration) {
        await writeFile(join(dir, "captions.vtt"), captions(clips), { signal });
        files.push("captions.vtt");
      }
    }
    progress("saving");
    // Only an explicit export publishes. Existing exports remain immutable.
    const outputs = await publish(outputRoot, dir, [...files, "video.mp4"], signal);
    return { ...metrics, outputs };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    while (options.clips.size > 16) {
      const [key, clip] = options.clips.entries().next().value;
      options.clips.delete(key);
      await rm(clip.base, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
