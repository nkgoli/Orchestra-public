/** Optional single-asset export. Approval and payment stay in a separate native process. */
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { saveFiles } from "./render.mjs";

const unavailable = () => { throw new Error("THREE_D_PAID_ASSET_UNAVAILABLE"); };
const maxBytes = 64 * 1024 * 1024;

async function directory(path) {
  if (!isAbsolute(path) || !(await lstat(path)).isDirectory() || resolve(await realpath(path)) !== resolve(path))
    throw new Error("THREE_D_OUTPUT_UNSAFE");
}

// Refuse external references. A paid result is an untrusted, standalone artifact, never a renderer input.
function checkGlb(data) {
  if (data.length < 28 || data.readUInt32LE(0) !== 0x46546c67 || data.readUInt32LE(4) !== 2 ||
      data.readUInt32LE(8) !== data.length || data.readUInt32LE(16) !== 0x4e4f534a) unavailable();
  const length = data.readUInt32LE(12);
  if (!length || length > 4 * 1024 * 1024 || length + 28 > data.length ||
      data.readUInt32LE(24 + length) !== 0x004e4942 || data.readUInt32LE(20 + length) !== data.length - 28 - length) unavailable();
  const model = JSON.parse(data.toString("utf8", 20, 20 + length), (key, value) => {
    if (key === "uri") unavailable();
    return value;
  });
  const binary = data.length - 28 - length;
  const bytes = model?.buffers?.[0]?.byteLength;
  if (length % 4 || binary % 4 || model?.asset?.version !== "2.0" || !Number.isSafeInteger(bytes) ||
      bytes < 36 || model.buffers.length !== 1 || bytes > binary || binary - bytes > 3 ||
      !Array.isArray(model.meshes) || !Array.isArray(model.accessors) || !Array.isArray(model.bufferViews)) unavailable();
  const natural = value => Number.isSafeInteger(value) && value >= 0;
  const hasGeometry = model.meshes.some(mesh => Array.isArray(mesh?.primitives) && mesh.primitives.some(part => {
    const index = part?.attributes?.POSITION;
    const accessor = natural(index) && model.accessors[index];
    if (!accessor || accessor.type !== "VEC3" || accessor.componentType !== 5126 || !natural(accessor.count) ||
        accessor.count < 3 || !natural(accessor.bufferView)) return false;
    const view = model.bufferViews[accessor.bufferView];
    const stride = view?.byteStride ?? 12;
    return view?.buffer === 0 && natural(view.byteLength) && natural(view.byteOffset ?? 0) &&
      (view.byteOffset ?? 0) + view.byteLength <= bytes && natural(accessor.byteOffset ?? 0) &&
      natural(stride) && stride >= 12 && (accessor.byteOffset ?? 0) + (accessor.count - 1) * stride + 12 <= view.byteLength;
  }));
  if (!hasGeometry) unavailable();
}

async function download(address, signal, fetchImpl) {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
      !/^(?:[a-z0-9-]+\.)*fal\.media$/u.test(url.hostname)) unavailable();
  const response = await fetchImpl(url, { signal, redirect: "error", credentials: "omit" });
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    unavailable();
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) unavailable();
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  checkGlb(data);
  return data;
}

// The fixed broker is part of the verified native pack. There is deliberately no fallback to
// an environment key, agent-supplied grant, project preference or automatic permission response.
const nativeApproval = async (...args) => (await import("../../../managed-mcp/approve-fal.mjs")).approveAsset(...args);

// Claim before showing the dialog, including across sessions and app restarts. The consent
// belongs to one request. No description, provider key or link is stored, even on success.
async function reserve(cache, requestId) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(requestId))
    throw new Error("THREE_D_INPUT_INVALID");
  await mkdir(cache, { recursive: true });
  await directory(cache);
  const claims = join(cache, "requests");
  await mkdir(claims).catch(error => { if (error.code !== "EEXIST") throw error; });
  await directory(claims);
  await writeFile(join(claims, requestId), "reserved", { flag: "wx", flush: true }).catch(error => {
    if (error.code === "EEXIST") throw new Error("THREE_D_REQUEST_USED");
    throw error;
  });
}

/** Prompt once for the exact text. Keep the credential, prompt and signed media URL out of receipts. */
export async function requestAsset({ outputRoot, scratch, cache }, request, controls, approve = nativeApproval, fetchImpl = fetch) {
  const { signal, progress } = controls;
  await directory(outputRoot);
  await directory(scratch);
  await directory(join(outputRoot, "three-d")).catch(error => { if (error.code !== "ENOENT") throw error; });
  const dir = await mkdtemp(join(scratch, "asset-"));
  try {
    signal.throwIfAborted();
    await reserve(cache, request.requestId);
    signal.throwIfAborted();
    const address = await approve(request, controls);
    signal.throwIfAborted();
    progress("retrieving_asset");
    const data = await download(address, signal, fetchImpl);
    await writeFile(join(dir, "asset.glb"), data, { signal, flag: "wx" });
    progress("saving");
    return { files: await saveFiles(outputRoot, dir, ["asset.glb"], signal) };
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
