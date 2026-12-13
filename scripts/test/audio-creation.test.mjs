/** FR-TOOL-004. Offline, synthetic checks for instrument, mix, output and receipt behavior. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAudioTools, audioTools } from "../../integrations/acp/browser-runtime/launchers/audio/tools.mjs";
import { mixAudio, wave } from "../../integrations/acp/browser-runtime/launchers/audio/synthesis.mjs";
import { waveSeconds } from "../../integrations/acp/browser-runtime/launchers/video/render.mjs";

const note = { start: 0, duration: 0.8, midi: 79 };
const bells = { instrument: "bell", gain: 0.54, notes: [note, { ...note, start: 0.28, midi: 83 }, { ...note, start: 0.56, midi: 86 }] };
const winter = { title: "Winter village · warm lights", duration: 2.5, tracks: [bells] };
const identity = ({ audioId, revision }) => ({ audioId, revision });

async function session(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "orchestra-audio-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputRoot = join(root, "output");
  await mkdir(outputRoot);
  const call = createAudioTools({ outputRoot });
  const ref = identity(await call("audio_create", winter));
  async function run(name, request = ref) {
    const job = await call(name, request);
    assert.equal(job.state, "running", job.code);
    const receipt = await call("audio_status", { jobId: job.jobId, waitSeconds: 5 });
    assert.equal(receipt.state, "completed", receipt.code);
    return receipt;
  }
  async function saved(receipt, name) {
    const file = receipt.files.find(entry => entry.path.endsWith("/" + name));
    assert.match(file.path, /^output\/audio\/[a-f0-9-]{36}\/(audio\.json|audio\.wav|melody\.mid)$/);
    const bytes = await readFile(join(root, file.path));
    assert.equal(file.bytes, bytes.length);
    assert.equal(file.sha256, createHash("sha256").update(bytes).digest("hex"));
    return bytes;
  }
  return { outputRoot, call, ref, run, saved };
}

test("no Task Output grants no downloads, no private preview and no export", async () => {
  assert.equal(new Set(audioTools.map(t => t.name)).size, 7);
  let renders = 0;
  const call = createAudioTools({}, () => { renders++; });
  const draft = await call("audio_create", { ...winter, narration: { text: "Good evening." } });
  assert.equal(draft.canExport, false);
  const ref = identity(draft);
  for (const op of ["audio_preview", "audio_export"]) assert.equal((await call(op, ref)).code, "AUDIO_TASK_OUTPUT_REQUIRED");
  assert.equal((await call("audio_export", { ...ref, output: "../custom" })).code, "AUDIO_INPUT_INVALID");
  assert.equal((await call("audio_export", { ...ref, formats: ["wav", "wav"] })).code, "AUDIO_INPUT_INVALID");
  assert.equal(renders, 0);
});

test("scores are closed, bounded, audible data and invalid updates retain the prior revision", async () => {
  const call = createAudioTools({});
  const ref = identity(await call("audio_create", winter));
  for (const [changes, expected] of [
    [{ narration: { text: "Bad\ninput" } }, "INPUT_INVALID"],
    [{ narration: { text: "Hi", path: "private" } }, "INPUT_INVALID"],
    [{ tracks: [] }, "SILENT"],
    [{ tracks: [{ ...bells, gain: 0 }] }, "SILENT"],
    [{ tracks: [{ ...bells, instrument: "other" }] }, "INPUT_INVALID"],
    [{ tracks: [{ ...bells, notes: [{ start: 0, duration: 1 }] }] }, "PITCH_REQUIRED"],
    [{ tracks: [{ ...bells, notes: [{ ...note, duration: NaN }] }] }, "INPUT_INVALID"],
    [{ tracks: Array(5).fill({ ...bells, notes: Array(128).fill(note) }) }, "SCORE_TOO_LONG"],
    [{ duration: 0.9 }, "TIMING_INVALID"],
    [{ duration: 121 }, "INPUT_INVALID"],
    [{ playback: "loop", tracks: [{ ...bells, notes: [{ ...note, start: 2.5 }] }] }, "TIMING_INVALID"],
  ]) {
    const receipt = await call("audio_update", { ...ref, changes });
    assert.equal(receipt.code, "AUDIO_" + expected);
    assert.doesNotMatch(receipt.message, /private/);
  }
  assert.deepEqual(await call("audio_get", { audioId: ref.audioId }), { ...ref, recipe: winter });
});

test("private WAV excerpts have bounded size, independent offsets, no draft leakage and no output", async t => {
  const { outputRoot, call, run, ref } = await session(t);
  const preview = await run("audio_preview");
  const sample = Buffer.from(preview.previewWav, "base64");
  assert.equal(sample.readUInt16LE(22), 1);
  assert.ok(sample.length < 100 * 1024);
  assert.equal(waveSeconds(sample), 2);
  assert.equal(preview.waveform.length, 64);
  assert.ok(preview.peak > 0.1 && preview.peak <= 0.96);
  const tail = await run("audio_preview", { ...ref, start: 2.2 });
  assert.notEqual(tail.jobId, preview.jobId);
  assert.equal(waveSeconds(Buffer.from(tail.previewWav, "base64")), 0.3);
  assert.equal((await call("audio_preview", ref)).jobId, preview.jobId);
  assert.doesNotMatch(JSON.stringify(await call("audio_get")), /previewWav/);
  const out = await call("audio_preview", { ...ref, start: 2.5 });
  const refusal = await call("audio_status", { jobId: out.jobId, waitSeconds: 5 });
  assert.equal(refusal.code, "AUDIO_PREVIEW_RANGE");
  assert.deepEqual(await readdir(outputRoot), []);
});

test("winter chime has repeatable stereo and MIDI outputs, immutable revisions and a quieter edit", async t => {
  const { call, ref, run, saved } = await session(t);
  const result = await run("audio_export", { ...ref, formats: ["wav", "midi"] });
  const wav = await saved(result, "audio.wav");
  assert.equal(waveSeconds(wav), winter.duration);
  assert.equal(wav.readUInt16LE(22), 2);
  const recipe = JSON.parse(await saved(result, "audio.json"));
  assert.deepEqual(recipe, winter);
  const midi = await saved(result, "melody.mid");
  assert.equal(midi.toString("ascii", 0, 4), "MThd");
  assert.equal(midi.toString("ascii", 14, 18), "MTrk");
  assert.equal(midi.readUInt32BE(18), midi.length - 22);
  assert.deepEqual([...midi.subarray(-3)], [0xff, 0x2f, 0]);
  assert.ok(midi.includes(Buffer.from([0x90, note.midi])));
  assert.equal((await call("audio_export", { ...ref, formats: ["midi", "wav"] })).jobId, result.jobId);
  const revised = await call("audio_update", { ...ref, changes: { tracks: [{ ...bells, gain: bells.gain / 2 }] } });
  assert.equal(revised.revision, 2);
  assert.equal((await call("audio_export", ref)).code, "AUDIO_REVISION_CHANGED");
  const softer = await run("audio_export", revised);
  assert.ok(Math.abs(result.peak - 2 * softer.peak) < 0.00002);
  assert.notEqual(result.files[0].path, softer.files[0].path);
  assert.deepEqual(await saved(result, "audio.wav"), wav);
  const fresh = await run("audio_export", identity(await call("audio_create", recipe)));
  assert.deepEqual(await saved(fresh, "audio.wav"), wav);
});

test("wind, percussion, chords and wrapping note tails are deterministic and do not clip", async () => {
  const tracks = ["wind", "kick", "snare", "pad", "sine", "noise", "bell", "pluck"].map(instrument => ({
    instrument, gain: 1, notes: Array(3).fill({ ...note, start: 0.6 }), pan: -1,
  }));
  const loop = { ...winter, playback: "loop", duration: 1, tracks };
  const mix = () => mixAudio(loop, undefined, new AbortController().signal);
  const a = await mix(), b = await mix();
  assert.ok(a.metrics.waveform[0] > 0, "a looping note must continue past the seam");
  assert.equal(a.metrics.peak, 0.96);
  const samples = wave(a);
  assert.deepEqual(samples, wave(b));
  for (let i = 44; i < samples.length; i += 4) {
    assert.ok(Math.abs(samples.readInt16LE(i)) <= 31457);
    assert.equal(samples.readInt16LE(i + 2), 0);
  }
});

test("speech extends a short one-shot, never truncates a loop, and is excluded from MIDI", async t => {
  const speech = { title: "Greeting", duration: 0.5, narration: { text: "Welcome" } };
  const samples = new Int16Array(24_000).fill(12345);
  const signal = new AbortController().signal;
  assert.equal((await mixAudio(speech, samples, signal)).metrics.seconds, 1);
  await assert.rejects(mixAudio({ ...speech, playback: "loop" }, samples, signal), /AUDIO_NARRATION_TOO_LONG/);
  const { call, outputRoot } = await session(t);
  const ref = identity(await call("audio_create", speech));
  const { jobId } = await call("audio_export", { ...ref, formats: ["midi"] });
  assert.equal((await call("audio_status", { jobId, waitSeconds: 2 })).code, "AUDIO_MIDI_NEEDS_TRACKS");
  assert.deepEqual(await readdir(outputRoot), []);
});

test("real synthesis yields for cancellation and leaves no partial export", async t => {
  const { outputRoot, call } = await session(t);
  const long = { ...winter, duration: 120, tracks: [{ ...bells, notes: [{ ...note, duration: 120 }] }] };
  const ref = identity(await call("audio_create", long));
  const { jobId } = await call("audio_export", ref);
  assert.equal((await call("audio_preview", ref)).code, "AUDIO_RENDER_BUSY");
  assert.equal((await call("audio_cancel", { jobId })).state, "cancelled");
  assert.deepEqual(await readdir(outputRoot), []);
});
