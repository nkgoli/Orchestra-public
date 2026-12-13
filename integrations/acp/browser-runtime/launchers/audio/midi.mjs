/** Portable Standard MIDI type 0 score. General MIDI patches approximate the synth instruments. */
const programs = { bell: 10, pluck: 24, sine: 80, pad: 89, wind: 121, noise: 120 };
const drums = { kick: 36, snare: 38 };
const ticks = seconds => Math.round(seconds * 1000);

function delta(value) {
  const bytes = [value & 127];
  while ((value >>>= 7)) bytes.unshift(128 | (value & 127));
  return bytes;
}

/** Export one tick per millisecond at 120 BPM, retaining chord timing, wrapped tails and rests. */
export function midiScore(recipe) {
  const end = ticks(recipe.duration);
  const events = [{ at: 0, data: [0xff, 0x51, 3, 7, 0xa1, 0x20] }];
  let audible = false;
  for (const [index, track] of (recipe.tracks ?? []).entries()) {
    const drum = drums[track.instrument];
    const channel = drum ? 9 : index >= 9 ? index + 1 : index;
    if (!drum) {
      events.push({ at: 0, data: [0xc0 | channel, programs[track.instrument]] },
        { at: 0, data: [0xb0 | channel, 10, Math.round(((track.pan ?? 0) + 1) * 63.5)] });
    }
    for (const note of track.notes) {
      const level = (note.velocity ?? 1) * (track.gain ?? 0.5);
      if (!level) continue;
      const midi = drum ?? note.midi ?? 60;
      function add(start, finish) {
        if (finish <= start) return;
        audible = true;
        events.push({ at: start, data: [0x90 | channel, midi, Math.max(1, Math.round(level * 127))] },
          { at: finish, data: [0x80 | channel, midi, 0], off: true });
      }
      const finish = ticks(note.start + note.duration);
      add(ticks(note.start), Math.min(end, finish));
      if (finish > end) add(0, finish - end);
    }
  }
  if (!audible) throw new Error("AUDIO_MIDI_NEEDS_TRACKS");
  // Release before retriggering the same pitch at a boundary.
  events.sort((a, b) => a.at - b.at || Number(Boolean(b.off)) - Number(Boolean(a.off)));
  events.push({ at: end, data: [0xff, 0x2f, 0] });
  const bytes = [];
  let last = 0;
  for (const event of events) {
    bytes.push(...delta(event.at - last), ...event.data);
    last = event.at;
  }
  const header = Buffer.from("4d546864000000060000000101f44d54726b00000000", "hex");
  header.writeUInt32BE(bytes.length, 18);
  return Buffer.concat([header, Buffer.from(bytes)]);
}
