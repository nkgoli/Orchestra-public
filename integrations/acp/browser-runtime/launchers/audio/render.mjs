/** Mix validated scores locally. Only narration and Ogg need the video component's verified engines. */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { saveOutput } from "../creation-session.mjs";
import { midiScore } from "./midi.mjs";
import { mixAudio, wave } from "./synthesis.mjs";

// Read only the exact mono 16-bit PCM format produced by the bundled narration worker.
function voiceSamples(bytes) {
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 16) !== "WAVEfmt " ||
      bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1 ||
      bytes.readUInt32LE(24) !== 24000 || bytes.readUInt16LE(34) !== 16 || bytes.toString("ascii", 36, 40) !== "data" ||
      bytes.readUInt32LE(40) !== bytes.length - 44 || bytes.length <= 44 || bytes.length % 2) throw new Error("AUDIO_VOICE_FAILED");
  const voice = new Int16Array((bytes.length - 44) / 2);
  for (let i = 0; i < voice.length; i++) voice[i] = bytes.readInt16LE(44 + 2 * i);
  return voice;
}

async function encodeOgg(ffmpeg, cwd, wav, signal) {
  await writeFile(join(cwd, "mix.wav"), wav, { flag: "wx", signal });
  const ok = await new Promise(resolve => {
    const child = spawn(ffmpeg, ["-nostdin", "-loglevel", "error", "-xerror", "-i", "mix.wav", "-vn",
      "-c:a", "libopus", "-b:a", "96k", "-n", "audio.ogg"], {
      cwd, env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd }, stdio: "ignore", signal, windowsHide: true,
    });
    let failed = false;
    child.on("error", () => { failed = true; });
    child.once("close", status => resolve(!failed && status === 0));
  });
  signal.throwIfAborted();
  if (!ok) throw new Error("AUDIO_ENCODE_FAILED");
  const bytes = await readFile(join(cwd, "audio.ogg"), { signal });
  if (bytes.toString("ascii", 0, 4) !== "OggS" || !bytes.includes("OpusHead")) throw new Error("AUDIO_ENCODE_FAILED");
  return bytes;
}

// Classify the local engine failure using only fixed codes. Never return package paths or raw process output.
function engineFailure(error) {
  const code = error?.message;
  if (code === "VIDEO_WINDOWS_X64_REQUIRED") return new Error("AUDIO_PLATFORM_UNSUPPORTED");
  if (["VIDEO_DOWNLOAD_FAILED", "VIDEO_DOWNLOAD_ORIGIN"].includes(code)) return new Error("AUDIO_DOWNLOAD_FAILED");
  if (["VIDEO_CACHE_INVALID", "VIDEO_FFMPEG_DIGEST", "VIDEO_DOWNLOAD_SIZE", "VIDEO_DOWNLOAD_DIGEST"].includes(code)) {
    return new Error("AUDIO_ENGINE_INVALID");
  }
  return new Error("AUDIO_DEPENDENCY_FAILED");
}

// Retain just the latest narration in this session, outside the shared engine cache.
// A score revision or final export can then reuse the exact speech from its preview.
async function renderMix(options, recipe, { progress, signal }, ogg) {
  const text = recipe.narration?.gain === 0 ? undefined : recipe.narration?.text;
  const needsVoice = Boolean(text && options.voice?.text !== text);
  let dir, runtime;
  try {
    if (needsVoice || ogg) {
      const { preparePython, narrate } = await import("../video/python.mjs");
      progress("checking_tools");
      runtime = await preparePython({ cache: options.cache, scratch: options.scratch, narration: needsVoice, signal, progress })
        .catch(error => { throw engineFailure(error); });
      dir = await mkdtemp(join(options.scratch, "audio-"));
      if (needsVoice) {
        progress("narrating");
        const output = join(dir, "speech.wav");
        await narrate(runtime, { text, output, signal }).catch(() => { throw new Error("AUDIO_VOICE_FAILED"); });
        if ((await stat(output)).size > 120 * 48000 + 44) throw new Error("AUDIO_NARRATION_TOO_LONG");
        options.voice = { text, samples: voiceSamples(await readFile(output, { signal })) };
      }
    }
    progress("mixing");
    const mix = await mixAudio(recipe, text ? options.voice.samples : undefined, signal);
    if (!ogg) return { mix };
    progress("encoding");
    const wav = wave(mix);
    const encoded = await encodeOgg(runtime.ffmpeg, dir, wav, signal);
    return { mix, wav, encoded };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Preview carries only a bounded excerpt. Publish a new complete bundle after all encoders finish. */
export async function renderAudio(options, recipe, context) {
  const { mode, args, signal, progress } = context;
  if (mode === "preview") {
    const { mix } = await renderMix(options, recipe, context, false);
    const start = args.start ?? 0;
    const sample = wave(mix, start);
    return { files: [], ...mix.metrics, start, previewWav: sample.toString("base64") };
  }
  const formats = args.formats ?? ["wav"];
  const data = { "audio.json": JSON.stringify(recipe, null, 2) + "\n" };
  if (formats.includes("midi")) data["melody.mid"] = midiScore(recipe);
  let metrics = { seconds: recipe.duration };
  if (formats.includes("wav") || formats.includes("ogg")) {
    const { mix, wav, encoded } = await renderMix(options, recipe, context, formats.includes("ogg"));
    if (formats.includes("wav")) data["audio.wav"] = wav ?? wave(mix);
    if (encoded) data["audio.ogg"] = encoded;
    metrics = mix.metrics;
  }
  signal.throwIfAborted();
  progress("saving");
  return { ...metrics, files: await saveOutput(options.outputRoot, "audio", data, signal) };
}
