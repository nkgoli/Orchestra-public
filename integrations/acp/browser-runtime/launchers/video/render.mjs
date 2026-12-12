/** Local, recipe-only rendering. No command lines, markup, Python or paths come from the model. */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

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

function timestamp(seconds) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
}

/** A cue follows the actual audio track of each scene. Approximate phrase boundaries within a scene. */
export function captions(clips) {
  let result = "WEBVTT\n\n", start = 0;
  for (const { scene, seconds } of clips) {
    const words = scene.narration.split(/\s+/u).filter(Boolean);
    const parts = [];
    for (const word of words) {
      if (!parts.length || parts.at(-1).length + word.length >= 68) parts.push(word);
      else parts[parts.length - 1] += " " + word;
    }
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    let offset = 0;
    for (const part of parts) {
      const from = start + seconds * offset / length;
      offset += part.length;
      result += timestamp(from) + " --> " + timestamp(start + seconds * offset / length) + "\n" +
        part.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "\n\n";
    }
    start += scene.duration;
  }
  return result;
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
async function assemble(runtime, clips, dir, signal) {
  const args = [], filters = [], streams = [];
  for (const [index, clip] of clips.entries()) {
    const vi = index * 2, ai = vi + 1, d = clip.scene.duration.toFixed(6);
    args.push("-threads", "2", "-i", clip.video);
    if (clip.voice) args.push("-i", clip.voice);
    else args.push("-f", "lavfi", "-t", d, "-i", "anullsrc=r=48000:cl=mono");
    filters.push("[" + vi + ":v]fps=30,scale=1280:720,setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=1," +
      "trim=duration=" + d + ",setpts=PTS-STARTPTS[v" + index + "]");
    filters.push("[" + ai + ":a]aresample=48000,aformat=channel_layouts=mono,apad,atrim=duration=" + d +
      ",asetpts=PTS-STARTPTS[a" + index + "]");
    streams.push("[v" + index + "][a" + index + "]");
  }
  filters.push(streams.join("") + "concat=n=" + clips.length + ":v=1:a=1[v][a]");
  await ffmpeg(runtime.ffmpeg, dir, [...args, "-filter_complex_threads", "2", "-filter_complex", filters.join(";"),
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-threads", "4", "-crf", "19", "-preset", "veryfast",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "video.mp4"], signal, "VIDEO_EXPORT_FAILED");
  await ffmpeg(runtime.ffmpeg, dir, ["-threads", "2", "-i", "video.mp4", "-map", "0:v:0", "-map", "0:a:0",
    "-f", "null", "-"], signal, "VIDEO_DECODE_FAILED");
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
  const useHtml = recipe.scenes.some(s => s.kind !== "math");
  const { preparePython, renderMath, narrate } = await import("./python.mjs");
  const runtime = await preparePython({ ...options, signal, progress, math, narration });
  const hf = useHtml ? await import("./hyperframes.mjs") : undefined;
  const web = await hf?.prepareHyperframes({ ...options, signal, progress, ffmpeg: runtime.ffmpeg });
  const dir = await mkdtemp(join(scratch, "mix-"));
  const clips = [];
  let reused = 0;
  try {
    for (const [i, input] of recipe.scenes.entries()) {
      signal.throwIfAborted();
      const key = fingerprint(input);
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
        if (input.kind === "math") await renderMath(runtime, { scene, output: video, signal });
        else await hf.renderHyperframe(web, { scene, output: video, signal });
        const clip = { base, video, voice, seconds, scene };
        options.clips.set(key, clip);
        clips.push(clip);
      } catch (error) {
        await rm(base, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    progress("encoding");
    await assemble(runtime, clips, dir, signal);
    const files = ["storyboard.json"];
    await writeFile(join(dir, files[0]), JSON.stringify(recipe, null, 2) + "\n");
    if (narration) {
      await writeFile(join(dir, "captions.vtt"), captions(clips));
      files.push("captions.vtt");
    }
    progress("saving");
    // The video is the final file. No partially rendered file is ever reported as a successful result.
    const outputs = await publish(outputRoot, dir, [...files, "video.mp4"], signal);
    return { outputs, seconds: Number(clips.reduce((sum, clip) => sum + clip.scene.duration, 0).toFixed(3)), reusedScenes: reused };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    while (options.clips.size > 16) {
      const [key, clip] = options.clips.entries().next().value;
      options.clips.delete(key);
      await rm(clip.base, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
