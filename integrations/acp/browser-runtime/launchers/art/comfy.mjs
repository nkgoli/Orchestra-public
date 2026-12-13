/** Optional, local-only SDXL backgrounds. The user supplies a trusted ComfyUI installation and pinned weights. */
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, realpath, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { crc32 } from "node:zlib";

// Stability AI SDXL base 1.0, CreativeML Open RAIL++-M. No model files or license acceptance are bundled.
// https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/sd_xl_base_1.0.safetensors
const digest = "31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b";
const checkpoint = "orchestra-sdxl-31e35c80.safetensors";
const gib = 1024 ** 3;
const messages = {
  ART_AI_DISABLED: "Local AI requires the user's separate opt-in in Orchestra's private art cache. Do not change it. Use ordinary layers without ai.",
  ART_AI_OFFLINE: "Check that the user's trusted local ComfyUI is running on 127.0.0.1:8188. No workflow was submitted.",
  ART_AI_HARDWARE: "This integration requires at least 12 GiB RAM and a primary CUDA device with 8 GiB total and 4 GiB free video memory.",
  ART_AI_MODEL: "Check the official SDXL 1.0 base file, its checksum and the unique local checkpoint name in ComfyUI.",
  ART_AI_PREVIEW_REQUIRED: "Preview this prompt and seed in this session before exporting. No generation was started.",
  ART_AI_LIMIT: "This session already has four local AI backgrounds. Existing previews remain exportable.",
  ART_AI_UNCERTAIN: "Local generation may have started. Check ComfyUI history. Do not resubmit automatically or change the seed to work around this.",
  ART_AI_REFUSED: "ComfyUI rejected the fixed local workflow. Check its local setup and model before trying again.",
  ART_AI_FAILED: "ComfyUI reported a failed workflow. Inspect its local history before trying again.",
  ART_AI_IMAGE: "ComfyUI did not return the required single 1024 × 1024 temporary PNG. Check local history before any further generation.",
};
/** An allowlisted recovery hint with no service output, prompt, or system details. */
export class LocalAIError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
    this.hint = messages[code];
  }
}
const fail = code => { throw new LocalAIError(code); };

// Resolve fixed names only, with no links through the cache or into a different directory.
async function ordinary(file, limit, consume) {
  if (!isAbsolute(file) || await realpath(file) !== file) throw new Error("Invalid cache");
  const expected = await lstat(file, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > limit) throw new Error("Invalid file");
  const handle = await open(file, "r");
  try {
    const info = await handle.stat({ bigint: true });
    if (info.ino !== expected.ino || info.dev !== expected.dev || info.size !== expected.size) throw new Error("Changed file");
    const result = await consume(handle);
    const current = await lstat(file, { bigint: true });
    if (current.ino !== info.ino || current.dev !== info.dev || current.ctimeNs !== info.ctimeNs ||
        current.size !== info.size || await realpath(file) !== file) throw new Error("Changed file");
    return result;
  } finally { await handle.close(); }
}

async function enabled(cache) {
  try {
    const marker = await ordinary(join(cache, "enable-local-sdxl.txt"), 64, async file => {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(65), 0, 65, 0);
      return buffer.toString("utf8", 0, bytesRead).trim();
    });
    if (marker === "enable-sdxl-1.0") return;
  } catch { /* Missing, unreadable and unsafe all mean off. */ }
  fail("ART_AI_DISABLED");
}

async function verifyCheckpoint(cache, signal) {
  try {
    const checksum = await ordinary(join(cache, "checkpoints", checkpoint), 7 * gib, async file => {
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false, signal, end: 7 * gib })) hash.update(chunk);
      return hash.digest("hex");
    });
    if (checksum === digest) return;
  } catch { signal.throwIfAborted(); }
  fail("ART_AI_MODEL");
}

// Use a fresh direct socket. Never consult HTTP proxy settings, follow redirects or forward headers.
async function exchange(connect, path, signal, body) {
  const image = path.startsWith("/view?");
  const limit = image ? 5 * 1024 ** 2 : 256 * 1024;
  const response = await new Promise((resolve, reject) => {
    const req = connect({ hostname: "127.0.0.1", port: 8188, agent: false, path,
      method: body ? "POST" : "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: body ? { "Content-Type": "application/json" } : {} }, resolve);
    req.on("error", reject);
    req.end(body && JSON.stringify(body));
  });
  try {
    if (body && response.statusCode === 400) fail("ART_AI_REFUSED");
    if (response.statusCode !== 200) throw new Error("Unexpected status");
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error("Response too large");
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    return image ? data : JSON.parse(data.toString("utf8"));
  } finally { response.destroy(); }
}

// Only core nodes are used. No graph, filenames, URLs, model names or extra fields come from the agent.
function workflow({ prompt, seed }) {
  return {
    1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
    2: { class_type: "EmptyLatentImage", inputs: { width: 1024, height: 1024, batch_size: 1 } },
    3: { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["1", 1] } },
    4: { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["1", 1] } },
    5: { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["3", 0], negative: ["4", 0],
      latent_image: ["2", 0], seed, steps: 24, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1 } },
    6: { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    7: { class_type: "PreviewImage", inputs: { images: ["6", 0] } },
  };
}

// ComfyUI may add workflow metadata to PNGs. Keep only the critical chunks of one 8-bit RGB(A)
// frame, with bounded size and valid CRCs, before Chromium decodes it in an offline image context.
function stripMetadata(data) {
  const bad = () => fail("ART_AI_IMAGE");
  if (data.length < 57 || data.readBigUInt64BE() !== 0x89504e470d0a1a0an) bad();
  const keep = [data.subarray(0, 8)];
  for (let pos = 8, chunks = 0; pos + 12 <= data.length && ++chunks <= 1024;) {
    const end = pos + data.readUInt32BE(pos) + 12;
    const tag = data.toString("latin1", pos + 4, pos + 8);
    if (end > data.length || data.readUInt32BE(end - 4) !== crc32(data.subarray(pos + 4, end - 4))) bad();
    if (pos === 8) {
      if (tag !== "IHDR" || end !== 33 || data.readUInt32BE(16) !== 1024 || data.readUInt32BE(20) !== 1024 ||
          data[24] !== 8 || ![2, 6].includes(data[25]) || data[26] || data[27] || data[28]) bad();
    } else if (tag === "IEND") {
      if (end !== data.length || end - pos !== 12 || keep.length < 3) bad();
      return Buffer.concat([...keep, data.subarray(pos, end)]);
    } else if (tag !== "IDAT" && !/^[a-z][a-zA-Z]{3}$/u.test(tag)) bad();
    if (tag === "IHDR" || tag === "IDAT") keep.push(data.subarray(pos, end));
    pos = end;
  }
  bad();
}

async function collect(send, id, signal) {
  for (;;) {
    const record = (await send("/history/" + id, signal))?.[id];
    if (record?.status?.status_str === "error") fail("ART_AI_FAILED");
    if (record?.status?.completed === true) {
      const images = record.outputs?.["7"]?.images;
      const file = images?.[0];
      if (!Array.isArray(images) || images.length !== 1 || file?.type !== "temp" || file.subfolder !== "" ||
          typeof file.filename !== "string" || !/^ComfyUI_temp_[a-z]{5}_\d{5,12}_\.png$/u.test(file.filename)) fail("ART_AI_IMAGE");
      return stripMetadata(await send("/view?type=temp&filename=" + file.filename, signal));
    }
    await delay(1000, undefined, { signal });
  }
}

/**
 * Cache up to four distinct SDXL images for edits and exports in one Task session. Check the private
 * opt-in on each access. Only an explicit preview may submit a job. Stop waiting on cancellation
 * without interrupting other ComfyUI work. Leave an opaque reservation after any uncertain dispatch.
 */
export function createComfySession({ cache, outputRoot }, connect = request, verify = verifyCheckpoint) {
  const send = (path, signal, body) => exchange(connect, path, signal, body);
  const images = new Map();
  return async ({ prompt, seed }, { signal, progress, mode }) => {
    await enabled(cache);
    const key = createHash("sha256").update(JSON.stringify([outputRoot, prompt, seed])).digest("hex");
    if (images.has(key)) return images.get(key);
    if (mode !== "preview") fail("ART_AI_PREVIEW_REQUIRED");
    if (images.size >= 4) fail("ART_AI_LIMIT");
    const reservation = join(cache, key + ".pending");
    if (await lstat(reservation).catch(error => error.code === "ENOENT" ? null : true)) fail("ART_AI_UNCERTAIN");
    progress("checking_local_ai");
    const stats = await send("/system_stats", signal).catch(() => fail("ART_AI_OFFLINE"));
    const gpu = stats?.devices?.[0];
    if (gpu?.type !== "cuda" || !(Number.isSafeInteger(gpu.vram_total) && gpu.vram_total >= 8 * gib) ||
        !(Number.isSafeInteger(gpu.vram_free) && gpu.vram_free >= 4 * gib) ||
        !(Number.isSafeInteger(stats.system?.ram_total) && stats.system.ram_total >= 12 * gib)) fail("ART_AI_HARDWARE");
    const names = await send("/models/checkpoints", signal).catch(() => fail("ART_AI_OFFLINE"));
    if (!Array.isArray(names) || !names.includes(checkpoint)) fail("ART_AI_MODEL");
    progress("verifying_local_model");
    await verify(cache, signal);
    await enabled(cache);
    signal.throwIfAborted();
    const id = randomUUID();
    await writeFile(reservation, id, { flag: "wx", flush: true }).catch(() => fail("ART_AI_UNCERTAIN"));
    try {
      progress("generating_background");
      const ack = await send("/prompt", signal, { prompt_id: id, prompt: workflow({ prompt, seed }) });
      if (ack?.prompt_id !== id) fail("ART_AI_UNCERTAIN");
      const image = await collect(send, id, signal);
      images.set(key, image);
      await unlink(reservation);
      return image;
    } catch (error) {
      if (error instanceof LocalAIError && ["ART_AI_REFUSED", "ART_AI_FAILED"].includes(error.code))
        await unlink(reservation).catch(() => {});
      if (error instanceof LocalAIError) throw error;
      fail("ART_AI_UNCERTAIN");
    }
  };
}
