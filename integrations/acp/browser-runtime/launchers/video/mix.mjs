/** Build one private stereo clip from narration, looping music and timed one-shot effects. */
import { stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readTrack } from "./tracks.mjs";

const pcm = ["-f", "f32le", "-ar", "48000", "-ac", "2"];

/** Resolve offsets before looping, and bound every decoded source by the scene's actual length. */
export async function mixAudio(ffmpeg, runtime, { scene, voice, base }, grants, signal) {
  const run = args => ffmpeg(runtime.ffmpeg, base, args, signal, "VIDEO_MIX_FAILED");
  const length = scene.duration.toFixed(6);
  const args = voice ? ["-i", voice] : ["-f", "lavfi", "-t", length, "-i", "anullsrc=r=48000:cl=stereo"];
  const filters = ["[0:a]aresample=48000,aformat=channel_layouts=stereo,apad,atrim=duration=" + length + "[bed]"];
  let inputs = "[bed]";
  for (const [i, clip] of scene.audio.entries()) {
    const { start = 0, offset = 0, role, duration = scene.duration - start, gain = role === "music" ? 0.32 : 1 } = clip;
    const { format } = grants[i];
    const source = "source-" + i + "." + format, raw = "sound-" + i + ".pcm";
    await writeFile(join(base, source), await readTrack(grants[i], signal), { flag: "wx", signal });
    await run(["-protocol_whitelist", "file", "-f", format, "-ss", offset.toFixed(6), "-i", source,
      "-map", "0:a:0", "-t", duration.toFixed(6), ...pcm, raw]);
    await unlink(join(base, source));
    const samples = (await stat(join(base, raw))).size / 8;
    if (!samples) throw new Error("VIDEO_MIX_FAILED");
    args.push(...pcm, "-i", raw);
    const label = "[sound" + i + "]";
    const loop = role === "music" ? "aloop=loop=-1:size=" + samples + "," : "";
    filters.push("[" + (i + 1) + ":a]" + loop + "atrim=duration=" + duration.toFixed(6) +
      ",asetpts=N/SR/TB,volume=" + gain.toFixed(6) + ",adelay=" + Math.round(start * 48000) + "S:all=1" + label);
    inputs += label;
  }
  filters.push(inputs + "amix=inputs=" + (scene.audio.length + 1) + ":duration=first:normalize=0," +
    "alimiter=limit=0.95:level=0:latency=1,apad,atrim=duration=" + length + "[mix]");
  await run([...args, "-filter_complex", filters.join(";"), "-map", "[mix]", "-c:a", "pcm_s16le", "mix.wav"]);
  await Promise.all(scene.audio.map((_, i) => unlink(join(base, "sound-" + i + ".pcm"))));
  return join(base, "mix.wav");
}
