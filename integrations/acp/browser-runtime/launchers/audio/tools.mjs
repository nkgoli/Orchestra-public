/** Public, data-only vocabulary for short effects, musical scores and English narration. */
import { createSession, sessionTools } from "../creation-session.mjs";

const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const tool = (name, description, inputSchema, readOnlyHint = false, openWorldHint = false) => ({
  name, description, inputSchema, annotations: { readOnlyHint, destructiveHint: false, openWorldHint },
});

const start = { ...number(0, 120), description: "Seconds from the start of the mix." };
const gain = { ...number(0, 1), description: "Linear volume. Zero mutes this part." };
const note = object({
  start, duration: { ...number(0.01, 120), description: "Note length in seconds, including decay." },
  midi: { type: "integer", minimum: 12, maximum: 108, description: "MIDI pitch, middle C is 60. Required for bell, pluck, pad and sine." },
  velocity: { ...number(0, 1), description: "Note strength. Default 1." },
}, ["start", "duration"]);
const track = object({
  instrument: { type: "string", enum: ["bell", "pluck", "pad", "sine", "kick", "snare", "wind", "noise"] },
  gain, pan: { ...number(-1, 1), description: "Left -1 to right 1. Default center." },
  notes: { type: "array", minItems: 1, maxItems: 128, items: note, description: "Simultaneous notes form a chord." },
}, ["instrument", "notes"]);
const properties = {
  title: text(100),
  duration: { ...number(0.05, 120), description: "Seconds. All notes must fit. Non-looping mixes extend for speech up to 120 seconds." },
  playback: { type: "string", enum: ["once", "loop"], description: "Default once. In loops, note tails crossing the end wrap to the start." },
  tracks: { type: "array", minItems: 0, maxItems: 12, items: track,
    description: "Up to 512 notes totaling 480 seconds. Omit for voice only. Track gain defaults to 0.5." },
  narration: { ...object({ text: text(440), start, gain }, ["text"]),
    description: "Optional plain English speech. Default gain 1, start 0. Uses local Kokoro on first render." },
};
const audioId = text(36), revision = { type: "integer", minimum: 1 };
const formats = { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { type: "string", enum: ["wav", "ogg", "midi"] } };

export const audioTools = [
  tool("audio_create", "Draft editable music, effects or narration in a local projectOutput Task. Supply tracks or narration. All times are seconds. No installation until rendering. Keep audioId and revision on this connection.",
    object(properties, ["title", "duration"])),
  tool("audio_get", "Retrieve an editable recipe and revision or omit audioId to see drafts and recent jobs.", object({ audioId }, []), true),
  tool("audio_update", "Change selected fields at this revision. Send the full tracks array to change notes or mixing. Previous exports stay intact.",
    object({ audioId, revision, changes: { ...object(properties, []), minProperties: 1 } })),
  tool("audio_preview", "Review privately before exporting. Poll audio_status for full waveform peaks and a two-second WAV excerpt from start (default zero). Voice uses verified downloads on demand.",
    object({ audioId, revision, start }, ["audioId", "revision"]), false, true),
  tool("audio_export", "Save audio.json plus selected outputs. Default stereo WAV. MIDI is the instrumental score only, without narration or synthesized timbres. Ogg Opus and voice use verified downloads on demand. Poll audio_status and submit the returned files.",
    object({ audioId, revision, formats }, ["audioId", "revision"]), false, true),
  ...sessionTools("audio"),
];

const messages = {
  AUDIO_SILENT: "Include at least one audible note or narration with nonzero gain.",
  AUDIO_PITCH_REQUIRED: "Supply midi 12–108 for each bell, pluck, pad or sine note.",
  AUDIO_TIMING_INVALID: "Start each part before duration. Keep each note within the mix or use loop playback for a wrapping tail.",
  AUDIO_SCORE_TOO_LONG: "Use at most 512 notes totaling no more than 480 seconds of sound.",
  AUDIO_NARRATION_TOO_LONG: "Shorten the speech or extend the loop. Speech must end within 120 seconds.",
  AUDIO_VOICE_FAILED: "The local voice did not return valid speech. Check the narration and the Kokoro installation.",
  AUDIO_MIDI_NEEDS_TRACKS: "MIDI requires audible instrumental notes. Use WAV or Ogg for speech.",
  AUDIO_PREVIEW_RANGE: "Choose a start time within the rendered audio.",
  AUDIO_ENCODE_FAILED: "The local Ogg encoder could not complete its work. Try WAV or check the FFmpeg installation.",
  AUDIO_PLATFORM_UNSUPPORTED: "Voice and Ogg need Windows x64. Instrumental WAV and MIDI are available without those engines.",
  AUDIO_DOWNLOAD_FAILED: "The voice or encoding engine download failed. Check network access before trying again.",
  AUDIO_ENGINE_INVALID: "Engine verification failed. Check the shared video tools cache before trying again.",
  AUDIO_DEPENDENCY_FAILED: "The local voice or encoding engine could not be prepared. Check available disk space and the video tools cache.",
};

function normalize(recipe) {
  const { tracks = [], duration, playback, narration } = recipe;
  let notes = 0, seconds = 0, audible = false;
  for (const track of tracks) {
    const pitched = ["bell", "pluck", "pad", "sine"].includes(track.instrument);
    for (const note of track.notes) {
      if (pitched && note.midi === undefined) throw new Error("AUDIO_PITCH_REQUIRED");
      if (note.start >= duration || note.duration > duration ||
          (playback !== "loop" && note.start + note.duration > duration + 1e-9)) throw new Error("AUDIO_TIMING_INVALID");
      seconds += note.duration;
      notes++;
      if (track.gain !== 0 && note.velocity !== 0) audible = true;
    }
  }
  if (notes > 512 || seconds > 480) throw new Error("AUDIO_SCORE_TOO_LONG");
  if (narration && narration.start >= duration) throw new Error("AUDIO_TIMING_INVALID");
  if (!audible && (!narration || narration.gain === 0)) throw new Error("AUDIO_SILENT");
  return recipe;
}

function errorFor(error) {
  const code = error?.message;
  if (Object.hasOwn(messages, code)) return { code, message: messages[code] };
}

/** Bind local drafts, revision-checked edits and render receipts to one authenticated launch. */
export function createAudioTools(options, render = async (...args) => (await import("./render.mjs")).renderAudio(...args)) {
  // Scratch audio must never cross an authenticated session, even when the launch settings are reused.
  return createSession({ kind: "audio", tools: audioTools, options: { ...options, voice: undefined }, normalize, render, errorFor });
}
