/** Compare the owner-selected region of two Chromium PNGs. No image data leaves the evidence reader. */
import { crc32, inflate } from "node:zlib";
import { promisify } from "node:util";
import { setImmediate as yieldToService } from "node:timers/promises";

const inflateImage = promisify(inflate);
type Region = readonly [number, number, number, number];

// Keep untrusted PNG expansion bounded even for projects that allow very large files.
// Chromium screenshots are non-interlaced 8-bit RGB or RGBA. Reject animation and
// unsupported layouts instead of treating compressed-byte differences as motion.
async function decodeRegion(bytes: Uint8Array, region: Region) {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  if (png.length < 45 || png.readBigUInt64BE(0) !== 0x89504e470d0a1a0an) return;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const [x, y, w, h] = region;
  if (width * height > 4096 * 2160 || region.some(n => !Number.isSafeInteger(n) || n < 0) ||
    !w || !h || x + w > width || y + h > height || w * h > width * height / 2) return;
  const channels = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  if (!channels || png[24] !== 8 || png[26] || png[27] || png[28]) return;
  const parts: Buffer[] = [];
  let end = false;
  for (let pos = 8, count = 0; pos + 12 <= png.length && ++count <= 4096;) {
    const length = png.readUInt32BE(pos), last = pos + 8 + length;
    if (last + 4 > png.length || crc32(png.subarray(pos + 4, last)) !== png.readUInt32BE(last)) return;
    const type = png.toString("latin1", pos + 4, pos + 8);
    if (pos === 8) {
      if (type !== "IHDR" || length !== 13) return;
    } else if (type === "IDAT") parts.push(png.subarray(pos + 8, last));
    else if (type === "IEND") { end = length === 0 && last + 4 === png.length; break; }
    else if (type === "acTL" || type === "tRNS" || /^[A-Z]/u.test(type)) return;
    pos = last + 4;
  }
  if (!end || !parts.length) return;
  const stride = width * channels + 1, limit = height * stride;
  const raw = await inflateImage(Buffer.concat(parts), { maxOutputLength: limit });
  if (raw.length !== limit) return;
  const pixels = Buffer.alloc(w * h * 4);
  for (let row = 0; row < y + h; row++) {
    if (row % 64 === 0) await yieldToService();
    const start = row * stride + 1, filter = raw[start - 1]!;
    if (filter > 4) return;
    // PNG predictors depend only on pixels above and to the left of this region.
    for (let i = start; filter && i < start + (x + w) * channels; i++) {
      const a = i >= start + channels ? raw[i - channels]! : 0;
      const b = row ? raw[i - stride]! : 0;
      const c = row && i >= start + channels ? raw[i - stride - channels]! : 0;
      const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2 * c);
      const predictor = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 :
        da <= db && da <= dc ? a : db <= dc ? b : c;
      raw[i] = raw[i]! + predictor;
    }
    if (row < y) continue;
    for (let col = 0; col < w; col++) {
      const i = start + (x + col) * channels;
      // Premultiply RGB to ignore hidden color, but keep alpha so an opaque black control
      // appearing where the frame was transparent also counts as a change.
      const offset = ((row - y) * w + col) * 4;
      const alpha = channels === 4 ? raw[i + 3]! : 255;
      pixels[offset + 3] = alpha;
      for (let channel = 0; channel < 3; channel++)
        pixels[offset + channel] = Math.round(raw[i + channel]! * alpha / 255);
    }
  }
  return { width, height, pixels };
}

/** Count material changes in the same visible area. This cannot prove the semantic cause of a change. */
export async function comparePngRegion(a: Uint8Array, b: Uint8Array, region: Region): Promise<"changed" | "unchanged" | "unreadable"> {
  const before = await decodeRegion(a, region).catch(() => undefined);
  if (!before) return "unreadable";
  const after = await decodeRegion(b, region).catch(() => undefined);
  if (!after || before.width !== after.width || before.height !== after.height) return "unreadable";
  let changed = 0;
  for (let i = 0; i < before.pixels.length; i += 4) {
    if (i % (4 * 65536) === 0) await yieldToService();
    for (let c = i; c < i + 4; c++) {
      if (Math.abs(before.pixels[c]! - after.pixels[c]!) < 8) continue;
      if (++changed >= 4) return "changed";
      break;
    }
  }
  return "unchanged";
}
