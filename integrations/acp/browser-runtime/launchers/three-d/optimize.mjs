/** Validate Blender's fresh, standalone GLB in private scratch and compact identical resources losslessly.
 * This runs only on local scene exports. It never processes imported or purchased assets. */
import { createHash } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";

const invalid = () => { throw new Error("THREE_D_OUTPUT_INVALID"); };
const natural = n => Number.isSafeInteger(n) && n >= 0;
const aligned = size => 4 * Math.ceil(size / 4);
const componentBytes = new Map([[5120, 1], [5121, 1], [5122, 2], [5123, 2], [5125, 4], [5126, 4]]);
const widths = new Map([["SCALAR", 1], ["VEC2", 2], ["VEC3", 3], ["VEC4", 4], ["MAT4", 16]]);
const indexSizes = new Map([[5121, 1], [5123, 2], [5125, 4]]);

function at(entries, index) {
  if (!Array.isArray(entries) || !natural(index) || index >= entries.length) invalid();
  return entries[index];
}

function decode(bytes) {
  if (bytes.length < 28 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) invalid();
  const end = 20 + bytes.readUInt32LE(12);
  if (end % 4 || end + 8 > bytes.length || bytes.readUInt32LE(end + 4) !== 0x004e4942 ||
      bytes.readUInt32LE(end) !== bytes.length - end - 8) invalid();
  const model = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, end)), (key, value) => {
    if (key === "uri" || (typeof value === "number" && !Number.isFinite(value))) invalid();
    return value;
  });
  const binary = bytes.subarray(end + 8);
  const size = at(model.buffers, 0).byteLength;
  if (model.asset?.version !== "2.0" || model.buffers.length !== 1 || !natural(size) || aligned(size) !== binary.length ||
      !model.meshes?.length || !model.nodes?.length) invalid();
  return { model, binary: binary.subarray(0, size) };
}

function validateStorage(model, binary) {
  for (const view of model.bufferViews) {
    const offset = view.byteOffset ?? 0;
    if (view.buffer !== 0 || !natural(offset) || !natural(view.byteLength) || !view.byteLength ||
        offset + view.byteLength > binary.length) invalid();
  }
  function range(ref, count, unit, width) {
    const view = at(model.bufferViews, ref.bufferView);
    const offset = ref.byteOffset ?? 0, bytes = unit * width, step = view.byteStride ?? bytes;
    if (!unit || !width || !natural(offset) || ((view.byteOffset ?? 0) + offset) % unit ||
        !natural(step) || step < bytes || step > 252 || step % unit ||
        offset + (count - 1) * step + bytes > view.byteLength) invalid();
    return { offset: (view.byteOffset ?? 0) + offset, step };
  }
  for (const a of model.accessors) {
    const unit = componentBytes.get(a.componentType), width = widths.get(a.type);
    if (!natural(a.count) || a.count === 0 || (a.bufferView === undefined && !a.sparse)) invalid();
    if (a.bufferView !== undefined) range(a, a.count, unit, width);
    if (a.sparse) {
      const { count, indices, values } = a.sparse;
      if (!natural(count) || !count || count > a.count) invalid();
      const size = indexSizes.get(indices.componentType);
      const { offset, step } = range(indices, count, size, 1);
      range(values, count, unit, width);
      let previous = -1;
      for (let i = 0; i < count; i++) {
        const index = binary.readUIntLE(offset + i * step, size);
        if (index <= previous || index >= a.count) invalid();
        previous = index;
      }
    }
  }
  for (const image of model.images ?? []) at(model.bufferViews, image.bufferView);
  for (const texture of model.textures ?? []) {
    at(model.images, texture.source);
    if (texture.sampler !== undefined) at(model.samplers, texture.sampler);
  }
}

// Count instances, not just unique meshes. A shared mesh still contributes triangles for each
// node. Check actual index values rather than relying on the optional accessor extrema.
function geometry(model, binary) {
  const counts = model.meshes.map(mesh => {
    let triangles = 0;
    for (const p of mesh.primitives) {
      const positions = at(model.accessors, p.attributes.POSITION);
      if ((p.mode ?? 4) !== 4 || positions.type !== "VEC3" || positions.componentType !== 5126 || positions.count < 3) invalid();
      if (p.material !== undefined) at(model.materials, p.material);
      for (const group of [p.attributes, ...p.targets ?? []])
        for (const index of Object.values(group))
          if (at(model.accessors, index).count !== positions.count) invalid();
      let count = positions.count;
      if (p.indices !== undefined) {
        const indices = at(model.accessors, p.indices);
        const size = indexSizes.get(indices.componentType);
        const view = at(model.bufferViews, indices.bufferView);
        if (!size || indices.type !== "SCALAR" || indices.sparse || view.byteStride !== undefined) invalid();
        const start = (view.byteOffset ?? 0) + (indices.byteOffset ?? 0);
        count = indices.count;
        for (let i = 0; i < count; i++) if (binary.readUIntLE(start + i * size, size) >= positions.count) invalid();
      }
      if (count % 3) invalid();
      triangles += count / 3;
    }
    if (!triangles) invalid();
    return triangles;
  });
  let triangles = 0;
  for (const node of model.nodes) {
    if (node.mesh !== undefined) triangles += at(counts, node.mesh);
    if (node.skin !== undefined) at(model.skins, node.skin);
    for (const child of node.children ?? []) at(model.nodes, child);
  }
  if (!triangles || !Number.isSafeInteger(triangles)) invalid();
  for (const scene of model.scenes ?? []) for (const node of scene.nodes ?? []) at(model.nodes, node);
  if (model.scene !== undefined) at(model.scenes, model.scene);
  for (const skin of model.skins ?? []) {
    if (!skin.joints.length) invalid();
    for (const joint of skin.joints) at(model.nodes, joint);
    if (skin.skeleton !== undefined) at(model.nodes, skin.skeleton);
    if (skin.inverseBindMatrices !== undefined) {
      const bind = at(model.accessors, skin.inverseBindMatrices);
      if (bind.type !== "MAT4" || bind.componentType !== 5126 || bind.count < skin.joints.length) invalid();
    }
  }
  for (const clip of model.animations ?? []) {
    if (!clip.channels.length) invalid();
    for (const sampler of clip.samplers) {
      const time = at(model.accessors, sampler.input);
      if (time.type !== "SCALAR" || time.componentType !== 5126) invalid();
      at(model.accessors, sampler.output);
    }
    for (const channel of clip.channels) {
      at(clip.samplers, channel.sampler);
      at(model.nodes, channel.target.node);
    }
  }
  return triangles;
}

// Blender gives each finish and mesh a generated label. The stable IDs live on nodes, which
// are never deduplicated. Retain all structural fields, extras, attributes and morph target names.
function share(model, field) {
  const shared = [], lookup = new Map();
  const indices = (model[field] ?? []).map(entry => {
    const { name, ...data } = entry;
    const key = JSON.stringify(data);
    if (!lookup.has(key)) lookup.set(key, shared.push(entry) - 1);
    return lookup.get(key);
  });
  if (indices.length) model[field] = shared;
  return indices;
}

function compact(model, binary, before) {
  // Extensions with their own buffer/accessor/material indices need explicit remapping rules.
  // Keep the original byte stream when the exporter introduces an unfamiliar extension.
  if (model.extensionsUsed?.some(name => !/^KHR_materials_[a-z0-9_]+$|^KHR_texture_transform$/u.test(name) ||
      name === "KHR_materials_variants")) return;
  const views = [], chunks = [], seen = new Map();
  let size = 0;
  const viewIndices = model.bufferViews.map(({ byteOffset = 0, ...metadata }) => {
    const bytes = binary.subarray(byteOffset, byteOffset + metadata.byteLength);
    const key = JSON.stringify(metadata) + createHash("sha256").update(bytes).digest("hex");
    const match = seen.get(key);
    if (match !== undefined && chunks[match].equals(bytes)) return match;
    const index = views.push({ ...metadata, byteOffset: size }) - 1;
    chunks.push(bytes);
    seen.set(key, index);
    size += aligned(bytes.length);
    return index;
  });
  model.bufferViews = views;
  model.buffers[0].byteLength = size;
  for (const image of model.images ?? []) image.bufferView = viewIndices[image.bufferView];
  for (const a of model.accessors) {
    if (a.bufferView !== undefined) a.bufferView = viewIndices[a.bufferView];
    if (a.sparse) for (const ref of [a.sparse.indices, a.sparse.values]) ref.bufferView = viewIndices[ref.bufferView];
  }
  const accessors = share(model, "accessors"), materials = share(model, "materials");
  for (const mesh of model.meshes) for (const p of mesh.primitives) {
    if (p.material !== undefined) p.material = materials[p.material];
    if (p.indices !== undefined) p.indices = accessors[p.indices];
    for (const group of [p.attributes, ...p.targets ?? []])
      for (const key of Object.keys(group)) group[key] = accessors[group[key]];
  }
  for (const skin of model.skins ?? [])
    if (skin.inverseBindMatrices !== undefined) skin.inverseBindMatrices = accessors[skin.inverseBindMatrices];
  for (const clip of model.animations ?? []) for (const sampler of clip.samplers) {
    sampler.input = accessors[sampler.input];
    sampler.output = accessors[sampler.output];
  }
  const meshes = share(model, "meshes");
  for (const node of model.nodes) if (node.mesh !== undefined) node.mesh = meshes[node.mesh];

  const json = Buffer.from(JSON.stringify(model));
  const end = 20 + aligned(json.length);
  if (end + 8 + size >= before) return;
  const bytes = Buffer.alloc(end + 8 + size);
  bytes.writeUInt32LE(0x46546c67, 0);
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  bytes.writeUInt32LE(end - 20, 12);
  bytes.writeUInt32LE(0x4e4f534a, 16);
  json.copy(bytes, 20);
  bytes.fill(0x20, 20 + json.length, end);
  bytes.writeUInt32LE(size, end);
  bytes.writeUInt32LE(0x004e4942, end + 4);
  chunks.forEach((chunk, i) => chunk.copy(bytes, end + 8 + views[i].byteOffset));
  return bytes;
}

function analyze(bytes) {
  const { model, binary } = decode(bytes);
  validateStorage(model, binary);
  const stats = { triangles: geometry(model, binary), materials: model.materials?.length ?? 0,
    meshes: model.meshes.length, clips: model.animations?.length ?? 0 };
  return { model, binary, stats };
}

/**
 * Check a newly exported GLB in private scratch. In auto/mobile mode replace it atomically only
 * when a revalidated equivalent is smaller. Full mode is read-only. Abort before replacement keeps
 * the original. Return numeric counts only. Reject malformed structures with a content-free code.
 */
export async function optimizeModel(path, quality, signal) {
  signal.throwIfAborted();
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1) invalid();
  const bytes = await readFile(path, { signal });
  let packed, stats;
  try {
    const original = analyze(bytes);
    stats = original.stats;
    if (quality === "auto" || quality === "mobile") packed = compact(original.model, original.binary, bytes.length);
    if (packed) {
      const checked = analyze(packed).stats;
      if (checked.triangles !== stats.triangles || checked.clips !== stats.clips) invalid();
      stats = checked;
    }
  } catch {
    invalid();
  }
  signal.throwIfAborted();
  if (packed) {
    const stage = path + ".packed";
    const file = await open(stage, "wx");
    try {
      try { await file.writeFile(packed, { signal }); } finally { await file.close(); }
      signal.throwIfAborted();
      await rename(stage, path);
    } catch (error) {
      await unlink(stage).catch(() => {});
      signal.throwIfAborted();
      throw error;
    }
  }
  return { beforeBytes: bytes.length, afterBytes: packed?.length ?? bytes.length, ...stats };
}
