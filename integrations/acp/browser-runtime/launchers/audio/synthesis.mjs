/** Deterministic stereo synth and PCM writer. The score contains seconds, never samples or executable DSP. */
import { setImmediate as yieldTurn } from "node:timers/promises";

// Match Kokoro's native rate so adding speech requires no resampler or external codec.
const rate = 24_000;
const frames = seconds => Math.round(seconds * rate);
const tau = 2 * Math.PI;

// Keep partials below Nyquist. Use the same seed for each note on every revision so edits
// to another part never change the sound of an otherwise identical noise or wind track.
function oscillator(instrument, { midi = 60, start }) {
  const frequency = 440 * 2 ** ((midi - 69) / 12);
  const omega = tau * frequency;
  const harmonic = (ratio, level) => frequency * ratio < rate * 0.49 ? level : 0;
  const second = harmonic(2, 0.32), third = harmonic(3, 0.16), overtone = harmonic(4.16, 0.13);
  let seed = (frames(start) + midi) | 1;
  let low = 0;
  function noise() {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed / 0x80000000;
  }
  switch (instrument) {
    case "bell": return t => 0.72 * Math.exp(-2.4 * t) * (Math.sin(omega * t) + Math.exp(-3 * t) *
      (second * Math.sin(2.01 * omega * t) + overtone * Math.sin(4.16 * omega * t)));
    case "pluck": return t => 0.8 * Math.exp(-4 * t) * (Math.sin(omega * t) +
      second * Math.sin(2 * omega * t) + third * Math.sin(3 * omega * t));
    case "pad": return t => (Math.sin(omega * t) + Math.sin(omega * 1.002 * t) + 0.5 * Math.sin(omega * 0.5 * t)) * 0.35;
    case "sine": return t => Math.sin(omega * t);
    case "kick": return t => Math.exp(-10 * t) * Math.sin(tau * (52 * t + 3 * (1 - Math.exp(-35 * t))));
    case "snare": return t => Math.exp(-17 * t) * (0.7 * noise() + 0.3 * Math.sin(tau * 180 * t));
    case "wind": return t => {
      low += 0.07 * (noise() - low);
      return low * (0.7 + 0.3 * Math.sin(2.7 * t));
    };
    case "noise": return noise;
    default: throw new Error("AUDIO_INPUT_INVALID");
  }
}

function envelope(instrument, count) {
  const attack = Math.min(count / 3, frames(instrument === "pad" ? 0.12 : instrument === "wind" ? 0.4 : 0.003));
  const release = Math.min(count / 3, frames(instrument === "pad" || instrument === "wind" ? 0.35 : 0.035));
  return i => Math.min(i / attack, 1, (count - 1 - i) / release);
}

/** Mix validated notes and optional mono voice. Yield during long notes for prompt cancellation. */
export async function mixAudio(recipe, voice, signal) {
  signal.throwIfAborted();
  const voiceStart = frames(recipe.narration?.start ?? 0);
  const voiceEnd = voice ? voiceStart + voice.length : 0;
  if (voiceEnd > frames(recipe.playback === "loop" ? recipe.duration : 120)) throw new Error("AUDIO_NARRATION_TOO_LONG");
  const count = Math.max(frames(recipe.duration), voiceEnd);
  const left = new Float32Array(count), right = new Float32Array(count);

  for (const { notes, instrument, gain = 0.5, pan = 0 } of recipe.tracks ?? []) {
    const angle = (pan + 1) * Math.PI / 4;
    const l = Math.cos(angle) * gain, r = Math.sin(angle) * gain;
    for (const note of notes) {
      if (!gain || note.velocity === 0) continue;
      const start = frames(note.start);
      const size = frames(note.start + note.duration) - start;
      const wave = oscillator(instrument, note);
      const fade = envelope(instrument, size);
      for (let i = 0; i < size; i++) {
        if (i % rate === 0) await yieldTurn(undefined, { signal });
        const sample = wave(i / rate) * (note.velocity ?? 1) * fade(i);
        const index = (start + i) % count;
        left[index] += sample * l;
        right[index] += sample * r;
      }
    }
  }
  let peak = 0;
  const peaks = Array(64).fill(0);
  for (let i = 0; i < count; i++) {
    if (i % (4 * rate) === 0) await yieldTurn(undefined, { signal });
    if (voice) {
      // Gently lower the backing score during speech and leave its other sections unchanged.
      const offset = i - voiceStart;
      const ramp = Math.max(0, Math.min(1, 1 + offset / 1200, 1 + (voice.length - 1 - offset) / 2400));
      const speech = (voice[offset] ?? 0) / 32768 * (recipe.narration.gain ?? 1);
      left[i] = left[i] * (1 - 0.65 * ramp) + speech;
      right[i] = right[i] * (1 - 0.65 * ramp) + speech;
    }
    const level = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    peak = Math.max(peak, level);
    const bin = Math.floor(i * peaks.length / count);
    peaks[bin] = Math.max(peaks[bin], level);
  }
  // Limit only peaks that would clip. Do not normalize a quieter user revision back to full volume.
  if (!(peak >= 1 / 32767)) throw new Error("AUDIO_SILENT");
  const scale = Math.min(1, 0.96 / peak);
  const rounded = n => Number(n.toFixed(5));
  const metrics = { seconds: rounded(count / rate), sampleRate: rate, peak: rounded(peak * scale),
    waveform: peaks.map(level => rounded(level * scale)) };
  return { left, right, scale, metrics };
}

/** Produce a stereo 16-bit WAV export or a bounded two-second mono preview from a sample-aligned offset. */
export function wave({ left, right, scale }, previewStart) {
  const start = frames(previewStart ?? 0);
  if (start >= left.length) throw new Error("AUDIO_PREVIEW_RANGE");
  const channels = previewStart === undefined ? 2 : 1;
  const count = channels === 1 ? Math.min(2 * rate, left.length - start) : left.length;
  const size = count * channels * 2;
  const out = Buffer.alloc(44 + size);
  out.write("RIFF");
  out.writeUInt32LE(size + 36, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(size, 40);
  let offset = 44;
  const put = n => { offset = out.writeInt16LE(Math.round(n * scale * 32767), offset); };
  for (let i = start; i < start + count; i++) {
    if (channels === 1) put((left[i] + right[i]) * 0.5);
    else { put(left[i]); put(right[i]); }
  }
  return out;
}
