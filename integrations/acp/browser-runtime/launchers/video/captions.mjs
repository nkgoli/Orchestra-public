/** One speech timeline drives both downloadable WebVTT and captions drawn into the standalone movie. */

function timestamp(seconds) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23);
}

// Prefer complete sentences. Preserve very long words in the transcript and let the renderer wrap them.
function* cues(clips) {
  let start = 0;
  for (const { scene, seconds } of clips) {
    const words = scene.narration.split(/\s+/u).filter(Boolean);
    const parts = [];
    for (const word of words) {
      if (!parts.length || parts.at(-1).length + word.length >= 68 ||
          (parts.at(-1).length >= 22 && /[?!.]$/u.test(parts.at(-1)))) parts.push(word);
      else parts[parts.length - 1] += " " + word;
    }
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    let offset = 0;
    for (const text of parts) {
      const from = start + seconds * offset / length;
      offset += text.length;
      yield { from, to: start + seconds * offset / length, text };
    }
    start += scene.duration;
  }
}

/** Use the measured length of each voiceover, with approximate phrase boundaries inside the scene. */
export function captions(clips) {
  let result = "WEBVTT\n\n";
  for (const { from, to, text } of cues(clips)) {
    result += timestamp(from) + " --> " + timestamp(to) + "\n" +
      text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "\n\n";
  }
  return result;
}

// The filter reads only our fixed, private track. Keep plain text out of the filter graph,
// block inline override groups, and separate literal backslashes from ASS control letters.
function literal(text) {
  return text.replaceAll("\\", "\\\u2060").replace(/[{}]/gu, "\\$&").replace(/[\r\n]/gu, " ")
    .replace(/\S{30}(?=\S)/gu, "$& ");
}

function eventTime(seconds) {
  const centiseconds = Math.round(seconds * 100);
  return timestamp(centiseconds / 100).slice(1, -1);
}

/** Generate an internal ASS track for the fixed 1280 × 720 encoder. Never accept source markup. */
export function openCaptions(clips) {
  const lines = [
    "[Script Info]", "ScriptType: v4.00+", "PlayResX: 1280", "PlayResY: 720", "WrapStyle: 0",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    "Style: Spoken,Segoe UI,38,&H00FFFFFF,&H00FFFFFF,&H14281C0E,&H00000000,0,0,0,0,100,100,0,0,3,6,0,2,66,66,23,1",
    "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  for (const { from, to, text } of cues(clips)) {
    lines.push("Dialogue: 0," + eventTime(from) + "," + eventTime(to) + ",Spoken,,0,0,0,," + literal(text));
  }
  return lines.join("\n") + "\n";
}
