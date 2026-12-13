/** Bind storyboard layers to the exact, approved Task inputs. Recipes never supply paths, URLs or scripts. */
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

const number = (minimum, maximum, type = "number") => ({ type, minimum, maximum });
const position = number(0, 100);
const grid = number(1, 64, "integer");
const clip = {
  assetId: { type: "string", minLength: 36, maxLength: 36, description: "UUID of a reviewed implementation asset bound to this Task." },
  revision: number(1, Number.MAX_SAFE_INTEGER, "integer"),
  start: { ...number(0, 60), description: "Seconds into this scene. Default 0." },
  duration: { ...number(0.04, 60), description: "Seconds. Omit to play through the rendered end, including narration." },
};
const tracks = (properties, description, required = []) => ({
  type: "array", minItems: 1, maxItems: 4, description,
  items: { type: "object", additionalProperties: false, required: ["assetId", "revision", ...required], properties: { ...clip, ...properties } },
});

/** Additional fields shared by video_create and video_edit_scene. */
export const sceneTracks = {
  backdrop: { type: "boolean", description: "For title scenes with layers but no lines or visual, hide the title card and draw on navy." },
  layers: tracks({
    x: position, y: position, endX: position, endY: position, width: number(1, 150),
    animation: { type: "string", enum: ["still", "float", "walk", "spin"] },
    columns: grid, rows: grid, frames: number(1, 4096, "integer"), fps: number(1, 30, "integer"),
  }, "Back to front. PNG/JPEG or self-contained GLB. Center (x,y) in % defaults to (50,50), width 35%. Travel to endX/endY. Sprite frames use row-major order, default entire grid at 12 fps. GLB spin rotates in 3D."),
  audio: tracks({
    role: { type: "string", enum: ["music", "effect"] },
    gain: { ...number(0, 2), description: "Linear volume. Defaults to 0.32 for music, 1 for effects." },
    offset: { ...number(0, 3600), description: "Seconds to skip at the start of the source." },
  }, "Mix approved WAV/OGG with narration. Music loops, effects play once.", ["role"]),
};

const invalid = () => { throw new Error("VIDEO_INPUT_INVALID"); };
const unavailable = () => { throw new Error("VIDEO_ASSET_UNAVAILABLE"); };

/** Resolve in-memory grants only. Checking metadata at edit time needs no file or engine access. */
export function grantsFor(scene, grants = []) {
  return [...(scene.layers ?? []), ...(scene.audio ?? [])].map((track, index) => {
    const grant = grants.find(asset => asset.assetId === track.assetId && asset.revision === track.revision);
    const image = index < (scene.layers?.length ?? 0);
    if (!grant || (grant.purpose !== undefined && grant.purpose !== "implementation") ||
        !/^[a-f0-9]{64}$/u.test(grant.sha256) || !isAbsolute(grant.path ?? "") ||
        !(image ? ["png", "jpg", "jpeg", "glb"] : ["wav", "ogg"]).includes(grant.format)) unavailable();
    const cells = (track.columns ?? 1) * (track.rows ?? 1);
    if ((track.start ?? 0) + (track.duration ?? 0.04) > (scene.duration ?? 5) + 1e-8 || track.frames > cells) invalid();
    if (grant.format === "glb" && ["columns", "rows", "frames", "fps"].some(key => key in track)) invalid();
    return grant;
  });
}

/** Check cross-field constraints and detach the recipe from mutable caller objects. */
export function normalizeTracks(input, grants) {
  if (input.backdrop && (input.kind !== "title" || !input.layers || input.visual || input.lines?.length)) invalid();
  grantsFor(input, grants);
  return {
    ...(input.backdrop ? { backdrop: true } : {}),
    ...(input.layers ? { layers: structuredClone(input.layers) } : {}),
    ...(input.audio ? { audio: structuredClone(input.audio) } : {}),
  };
}

// Embedded images and buffers only. Reject network-capable references before invoking Three's loader.
function verifyModel(bytes) {
  if (bytes.length < 24 || bytes.toString("ascii", 0, 4) !== "glTF" || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.toString("ascii", 16, 20) !== "JSON") unavailable();
  const size = bytes.readUInt32LE(12);
  const end = size + 20;
  if (!size || size > 4 * 1024 * 1024 || end % 4 || end + 8 > bytes.length || bytes.length % 4 ||
      bytes.readUInt32LE(end + 4) !== 0x004e4942 || bytes.readUInt32LE(end) !== bytes.length - end - 8) unavailable();
  const gltf = JSON.parse(bytes.toString("utf8", 20, size + 20), (key, value) => {
    if (key === "uri" || key === "url") unavailable();
    return value;
  });
  if (gltf.asset?.version !== "2.0" || gltf.buffers?.length !== 1 || !gltf.meshes?.length ||
      !gltf.nodes?.length || gltf.nodes.length > 4096 ||
      gltf.images?.length > 64 || gltf.accessors?.some(a => a.count > 6_000_000)) unavailable();
}

// Reject large surfaces before the browser starts decoding. Match the project reviewer's pixel budget.
function checkImage(bytes, format) {
  const dimensions = (width, height) => {
    if (!width || !height || width > 16_384 || height > 16_384 || width * height > 16_000_000) unavailable();
  };
  if (format === "png") {
    if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) || bytes.toString("ascii", 12, 16) !== "IHDR") unavailable();
    return dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes.readUInt16BE() !== 0xffd8) unavailable();
  let p = 2;
  while (p + 3 < bytes.length && bytes[p++] === 255) {
    while (bytes[p] === 255) p++;
    const marker = bytes[p++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const span = bytes.readUInt16BE(p);
    if (span < 2 || p + span > bytes.length) unavailable();
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (span < 8) unavailable();
      return dimensions(bytes.readUInt16BE(p + 5), bytes.readUInt16BE(p + 3));
    }
    p += span;
  }
  unavailable();
}

async function checkedSize(grant) {
  const info = await lstat(grant.path);
  if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > 64 * 1024 * 1024 ||
      resolve(await realpath(grant.path)) !== resolve(grant.path)) unavailable();
  return info.size;
}

/** Limit the total validated sources of one scene before installing or invoking any engine. */
export async function checkSceneBudget(grants) {
  const sizes = await Promise.all(grants.map(checkedSize)).catch(unavailable);
  if (sizes.reduce((sum, n) => sum + n, 0) > 128 * 1024 * 1024) throw new Error("VIDEO_ASSET_BUDGET");
}

/** Return only digest-checked bytes, copied once at use time. Never give the decoder a mutable source path. */
export async function readTrack(grant, signal) {
  try {
    const size = await checkedSize(grant);
    const bytes = await readFile(grant.path, { signal });
    if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== grant.sha256) unavailable();
    if (grant.format === "glb") verifyModel(bytes);
    if (["png", "jpg", "jpeg"].includes(grant.format)) checkImage(bytes, grant.format);
    if (grant.format === "wav" && (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE")) unavailable();
    if (grant.format === "ogg" && bytes.toString("ascii", 0, 4) !== "OggS") unavailable();
    return bytes;
  } catch {
    signal.throwIfAborted();
    unavailable();
  }
}
