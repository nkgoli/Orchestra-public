/** Data-only character recipes. Validate the complete rig and clips before replacing a 3D draft. */
const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const list = (minItems, maxItems, items, description) => ({ type: "array", minItems, maxItems, items, description });
const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const xyz = (description, min = -100, max = 100) => list(3, 3, number(min, max), description);
const name = { type: "string", minLength: 1, maxLength: 32, description: "Letters, digits and underscores, starting with a letter." };
const partId = { type: "string", minLength: 1, maxLength: 64, description: "Existing stable part ID." };
const keys = (width, description) => list(2, 289, list(width, width, number(-360, 360)), description);

const track = object({
  bone: name,
  rotations: keys(4, "Bone [frame, x, y, z] in local XYZ degrees. Local Y follows the bone, local Z points up where possible."),
  translations: keys(4, "Bone [frame, x, y, z] in local units, each from -100 to 100."),
  wave: object({
    amplitude: xyz("Sinusoidal local XYZ rotation amplitudes in degrees. Use instead of rotations.", -180, 180),
    cycles: { ...integer(1, 24), description: "Complete cycles. Allow at least 4 frames per cycle. Default 1." },
    phase: { ...number(-360, 360), description: "Starting phase in degrees. Delay successive joints with negative phase." },
  }, ["amplitude"]),
  shapeKey: name,
  weights: keys(2, "Shape key [frame, weight] with weights from 0 to 1."),
}, []);

/** Optional arrays for scene_create and scene_update. Empty arrays explicitly clear earlier settings. */
export const motionFields = {
  bones: list(0, 64, object({
    id: name, parent: name, head: xyz("Rest pivot in world XYZ."), tail: xyz("Rest endpoint in world XYZ."),
  }, ["id", "head", "tail"]), "Armature bones with unique IDs. Parent by bone ID. Bind at least one part."),
  bindings: list(0, 64, object({
    partId, bones: { ...list(1, 8, name, "One bone for a rigid part, several for smooth distance-based weights."), uniqueItems: true },
  }, ["partId", "bones"]), "One binding per animated part. Unbound parts stay independent. Omit cutouts and arrays on bound parts."),
  shapeKeys: list(0, 32, object({
    id: name, partId,
    scale: xyz("Scale around center, default [1,1,1].", 0.001, 4),
    offset: xyz("Displacement in local XYZ units."),
    center: xyz("Pivot after centering, sizing and mirroring. Default [0,0,0]."),
    radius: { ...number(0.001, 100), description: "Optional smooth falloff to zero this far from center." },
    deltas: list(1, 512, list(4, 4, number(-100, 511)), "Mesh only. [vertex index, dx, dy, dz] local offsets up to ±100, instead of scale or offset."),
  }, ["id", "partId"]), "Unique morph IDs, with scale, offset or mesh deltas. Omit bevels, cutouts and arrays on these parts."),
  clips: list(0, 8, object({
    id: name, frames: integer(2, 288),
    tracks: list(1, 96, track, "One track per target. Set bone and transforms, or shapeKey and weights. Keys increase from frame 0 through frames inclusive."),
  }, ["id", "frames", "tracks"]), "Named clips at 24 fps. First loops in the scene. Match endpoints for seamless playback."),
};

// Keep identifiers safe in Blender data paths, glTF channels and Godot's importer.
function identifiers(items, field, invalid) {
  const ids = new Set();
  for (const [i, { id }] of items.entries()) {
    const path = field + "[" + i + "].id";
    if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(id)) invalid(path, "must start with a letter and use letters, digits or underscores");
    if (ids.has(id)) invalid(path, "must be unique");
    ids.add(id);
  }
  return ids;
}

function validateShape(key, part, path, invalid) {
  if (key.id === "Basis") invalid(path + ".id", "must differ from the reserved Basis key");
  if (part.bevel) invalid(path, "needs a part without bevels for stable vertex order");
  if (key.deltas) {
    if (part.shape !== "mesh" || key.scale || key.offset || key.center || key.radius)
      invalid(path, "must use deltas alone on an indexed mesh");
    const seen = new Set();
    for (const [i, [vertex, ...delta]] of key.deltas.entries()) {
      const row = path + ".deltas[" + i + "]";
      if (!Number.isSafeInteger(vertex) || vertex < 0 || vertex >= part.geometry.vertices.length || seen.has(vertex))
        invalid(row, "must reference a distinct zero-based mesh vertex");
      if (delta.some(n => Math.abs(n) > 100)) invalid(row, "must keep each offset within -100 to 100");
      seen.add(vertex);
    }
    if (!key.deltas.some(row => row.slice(1).some(Boolean))) invalid(path, "needs a nonzero delta");
  } else if (!key.scale?.some(n => n !== 1) && !key.offset?.some(Boolean)) {
    invalid(path, "needs a scale change, offset or mesh deltas");
  }
}

function validateClip(clip, path, bones, shapes, invalid) {
  const used = new Set();
  for (const [i, item] of clip.tracks.entries()) {
    const target = path + ".tracks[" + i + "]";
    if (item.bone) {
      if (!bones.has(item.bone)) invalid(target + ".bone", "must name a bone");
      if (item.shapeKey || item.weights || !(item.rotations || item.translations || item.wave))
        invalid(target, "must give only bone motion");
      if (item.wave && (item.rotations || 4 * (item.wave.cycles ?? 1) > clip.frames))
        invalid(target + ".wave", "needs four frames per cycle and cannot combine with rotations");
    } else if (!shapes.has(item.shapeKey) || !item.weights || item.rotations || item.translations || item.wave) {
      invalid(target, "must target a bone or supply a known shapeKey and weights");
    }
    const id = item.bone ? "bone." + item.bone : "key." + item.shapeKey;
    if (used.has(id)) invalid(target, "must target each bone or shape key once per clip");
    used.add(id);
    for (const field of ["rotations", "translations", "weights"]) {
      const rows = item[field];
      if (!rows) continue;
      for (const [j, [frame, ...values]] of rows.entries()) {
        const row = target + "." + field + "[" + j + "]";
        if (!Number.isSafeInteger(frame) || (j === 0 ? frame !== 0 : frame <= rows[j - 1][0]) ||
            (j === rows.length - 1 && frame !== clip.frames))
          invalid(row, "needs increasing integer frames from 0 through the clip's final frame, including both ends");
        if (field === "weights" && (values[0] < 0 || values[0] > 1)) invalid(row, "needs a weight from 0 to 1");
        if (field === "translations" && values.some(n => Math.abs(n) > 100)) invalid(row, "needs offsets from -100 to 100");
      }
    }
  }
}

/**
 * Resolve motion references against the complete normalized part list. Schema-checked data only.
 * Reject broken hierarchies, incompatible modifiers and ambiguous animation channels synchronously
 * through invalid(path, rule). No supplied names enter error messages or executable content.
 */
export function normalizeMotion(input, objects, invalid) {
  const { bones = [], bindings = [], shapeKeys = [], clips = [] } = input;
  if (!(bones.length || bindings.length || shapeKeys.length || clips.length)) return {};
  const parts = new Map(objects.map(p => [p.id, p]));
  function partFor(id, path) {
    const part = parts.get(id);
    if (!part) invalid(path + ".partId", "must name a current part. Use scene_get with includePartIds");
    if (part.array || part.cutouts?.length) invalid(path, "needs a part without cutouts or array");
    return part;
  }
  const boneIds = identifiers(bones, "bones", invalid);
  const shapeIds = identifiers(shapeKeys, "shapeKeys", invalid);
  identifiers(clips, "clips", invalid);
  const parents = new Map(bones.map(b => [b.id, b.parent]));
  for (const [i, bone] of bones.entries()) {
    const path = "bones[" + i + "]";
    if (Math.hypot(...bone.head.map((x, axis) => x - bone.tail[axis])) < 0.001)
      invalid(path + ".tail", "must be at least 0.001 world units from the head");
    const seen = new Set([bone.id]);
    for (let parent = bone.parent; parent; parent = parents.get(parent)) {
      if (!boneIds.has(parent)) invalid(path + ".parent", "must name an existing bone");
      if (seen.has(parent)) invalid(path + ".parent", "must not form a cycle");
      seen.add(parent);
    }
  }
  if (bones.length && !bindings.length) invalid("bindings", "must attach at least one part to the armature");
  const bound = new Set();
  for (const [i, binding] of bindings.entries()) {
    const path = "bindings[" + i + "]";
    partFor(binding.partId, path);
    if (bound.has(binding.partId)) invalid(path + ".partId", "must bind a part only once");
    bound.add(binding.partId);
    if (binding.bones.some(id => !boneIds.has(id))) invalid(path + ".bones", "must name existing bones");
  }
  for (const [i, key] of shapeKeys.entries()) {
    const path = "shapeKeys[" + i + "]";
    validateShape(key, partFor(key.partId, path), path, invalid);
  }
  for (const [i, clip] of clips.entries()) validateClip(clip, "clips[" + i + "]", boneIds, shapeIds, invalid);
  return { bones, bindings, shapeKeys, clips };
}
