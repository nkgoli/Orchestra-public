/** Public scene vocabulary and deterministic Z-up render settings. Only data, never executable content. */
import { motionFields, normalizeMotion } from "./motion.mjs";
import { physicsFields, normalizePhysics } from "./physics.mjs";
import { surfaceFields, studioFields, normalizeStudio } from "./surface.mjs";
import { buildGeometry } from "./geometry.mjs";

/** A constraint hint built from the public tool schema, never raw supplied values. */
export class SceneInputError extends Error {
  constructor(path, rule) {
    super("THREE_D_INPUT_INVALID");
    this.path = path;
    this.rule = rule;
    this.hint = path + " " + rule + ".";
  }
}
const invalid = (path, rule) => { throw new SceneInputError(path, rule); };
const bounded = (minimum, maximum) => ({ type: "number", minimum, maximum });
const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const color = { type: "string", pattern: "^#[a-fA-F0-9]{6}$", maxLength: 7 };
const vector = (minimum, maximum, description) => ({
  type: "array", minItems: 3, maxItems: 3, items: bounded(minimum, maximum), description,
});
const position = vector(-100, 100, "XYZ world units. Z is up. Ground is at Z=0.");
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
// Keep tuples homogeneous for MCP clients with restricted JSON Schema support.
// Geometry-specific checks (positive radii, connectivity, winding) run on the complete part.
const tuples = (minItems, maxItems, width, description, items = bounded(-100, 100)) => ({
  type: "array", minItems, maxItems, description,
  items: { type: "array", minItems: width, maxItems: width, items },
});
const modelingFields = {
  sections: tuples(2, 32, 5, "Loft only. Ascending [z, xRadius, yRadius, xOffset, yOffset] rings. Both radii must be positive. The profile is recentered. A Z range of 0 to 2 at position Z=1 spans world Z=0 to 2."),
  path: tuples(2, 48, 4, "Sweep only. Ordered [x, y, z, radius] points with positive radius, no repeated points or reversals."),
  vertices: tuples(3, 512, 3, "Mesh only. Local XYZ points with extent on all axes. All vertices must be used."),
  triangles: tuples(1, 1024, 3, "Mesh only. Consistently wound zero-based vertex index triples.", { type: "integer", minimum: 0, maximum: 511 }),
  mirror: { type: "string", enum: ["x", "y", "z", "none"], description: "Reflect a loft, sweep or mesh across a local axis, preserving outward faces." },
  subdivision: { type: "integer", minimum: 0, maximum: 2, description: "Catmull-Clark levels on a loft, sweep or mesh. Default 0." },
  smooth: { type: "boolean", description: "Smooth shading. Defaults to true for loft and sweep, false for a triangle mesh." },
};
const item = object({
  name: text(48),
  id: { ...text(64), pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$", description: "Stable part identifier for 3D review. Preserve this when editing or reordering objects." },
  shape: { type: "string", enum: ["box", "sphere", "cylinder", "cone", "torus", "icosphere", "loft", "sweep", "mesh", "imageModel"] },
  ...modelingFields,
  ...surfaceFields,
  position,
  size: vector(0.01, 100, "Full XYZ dimensions before subdivision and rotation. For an upright cylinder or horizontal torus, X and Y are diameters and Z is height. Primitives default to unit size. Other shapes keep their dimensions and are centered at position."),
  rotation: vector(-360, 360, "XYZ Euler angles in degrees."),
  color, metallic: bounded(0, 1), roughness: bounded(0, 1),
  bevel: { ...bounded(0, 25), description: "Edge width in world units, at most a quarter of the shortest dimension." },
}, ["shape", "position"]);
const partEdits = {
  type: "array", minItems: 1, maxItems: 64,
  description: "Patch existing parts by ID without changing their shape type or order. Omit unchanged fields. Do not combine with objects.",
  items: { ...object(Object.fromEntries(Object.entries(item.properties).filter(([key]) => key !== "shape")), ["id"]), minProperties: 2 },
};
const properties = {
  ...studioFields,
  ...motionFields,
  ...physicsFields,
  title: text(80),
  objects: { type: "array", minItems: 1, maxItems: 64, items: item },
  background: color,
  ground: { ...color, pattern: "^(#[a-fA-F0-9]{6}|none)$", description: "Ground color or none for a floating composition." },
  camera: object({
    target: position, distance: bounded(0.25, 500),
    azimuth: { ...bounded(-360, 360), description: "Degrees from negative Y toward X." },
    elevation: bounded(-89, 89), fov: { ...bounded(12, 95), description: "Vertical field of view in degrees." },
  }, []),
  resolution: { type: "string", enum: ["640x360", "960x540", "720x720", "720x1280", "1280x720", "1920x1080"] },
  duration: { type: "integer", minimum: 1, maximum: 12, description: "Orbit duration in seconds at 24 fps. Default 5." },
};
const sceneId = text(36), revision = { type: "integer", minimum: 1 }, jobId = text(36);
const formats = ["blend", "glb", "godot", "web", "mp4", "png"];
const tool = (name, description, inputSchema, readOnlyHint = false, openWorldHint = false) => ({
  name, description, inputSchema, annotations: { readOnlyHint, destructiveHint: false, openWorldHint },
});

/** Describe every field consumed by the implementation, including billing and output boundaries. */
export const sceneTools = [
  tool("scene_create", "Draft 1 to 64 Z-up parts. Position is the center, including lofts. Stack using center Z plus or minus half the height. Use finish for UV maps and surfaces, environment for lighting, bones and clips for movement, physics for gravity and rigid collisions. Use loft for ring profiles, sweep for curved tubes or mesh for indexed faces. Save partIds for targeted edits. No install. Omit camera distance for automatic framing. Keep sceneId and revision for edits, preview and export in this session. Rendering needs a local Task with artifactPolicy projectOutput.", object(properties, ["title", "objects"])),
  tool("scene_get", "Omit sceneId to check managed Blender cache status and Task export access, find Task image IDs (sceneInputs), drafts and recent jobs before resuming work. Supply sceneId to retrieve the current revision and editable recipe, with includePartIds:true for stable edit IDs. Save in Task Output to keep it across sessions.", object({ sceneId, includePartIds: { type: "boolean" } }, []), true),
  tool("scene_update", "Edit this draft using its current revision. Use changes.partEdits with IDs for individual edits. Replace objects to add, remove or change shape types. Use the returned revision for subsequent calls. Older exports remain intact.",
    object({ sceneId, revision, changes: { ...object({ ...properties, partEdits }, []), minProperties: 1 } })),
  tool("scene_preview", "Render a local PNG for visual inspection. Orchestra sets up verified Blender on demand for free. Set review:true for a 2x2 review. Set inspection:true for nine views including rear, wireframe, silhouette, close-up and supplied reference if present. Both modes report advisory reviewMetrics.quality for composition, lighting, materials and proportions. With an assigned reference, inspection:true also reports reviewMetrics.referenceMatch comparing silhouette, aspect and color to the Camera pose independent of framing. Use a clear foreground. Check reviewMetrics.partGaps (empty intervals per axis at frame one) and groundGap. Fix unintended separation with scene_update before exporting. For automatic framing and floor fixes use refine:true only when the full model should be visible above ground. Runs one extra check if needed. Use the completed scene_status revision for further edits and export.", object({ sceneId, revision, review: { type: "boolean" }, inspection: { type: "boolean" }, refine: { type: "boolean" } }, ["sceneId", "revision"]), false, true),
  tool("scene_export", "Choose formats for the requested result. Use web for an offline interactive Three.js HTML viewer with the model embedded. Add glb for a reviewable model with editable scene.json and stable part IDs, png for a still, blend for editing, godot for a project or mp4 for an orbit video via FFmpeg. Omitting formats builds all six. Free local engines are verified and cached on demand. Poll scene_status.",
    object({ sceneId, revision, formats: { type: "array", minItems: 1, maxItems: formats.length, uniqueItems: true, items: { type: "string", enum: formats } } }, ["sceneId", "revision"]), false, true),
  tool("scene_status", "Use the returned jobId to follow setup and rendering. Set waitSeconds to 10 while running. Inspect review scores and advice against the brief. If contact is intended, placementSuggestion is a complete scene_update request. Recheck after edits. On completion inspect and cite the returned Task Output files. Check scene_get for recent jobs if the receipt was lost.",
    object({ jobId, waitSeconds: { type: "integer", minimum: 0, maximum: 10 } }, ["jobId"]), true),
  tool("scene_cancel", "Cancel local work or dismiss a pending approval. A submitted paid request may still be charged.", object({ jobId })),
  tool("scene_request_asset", "Only for a paid cloud asset explicitly requested by the human. Each Tripo GLB from fal requires fresh native approval and a key in the native prompt. No paid fallback. Use a unique UUID per request. Never send secrets or personal data. Check status instead of repeating a potentially billed request.",
    object({ requestId: { ...text(36), pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" },
      prompt: { ...text(400), description: "Plain description of a single 3D asset for the human to review." } }), false, true),
];

/** Validate raw calls using only schema names and numeric indices to locate invalid fields. */
export function validateInput(schema, value, path = "arguments") {
  if (schema.type === "object") {
    if (!value || Array.isArray(value) || typeof value !== "object") invalid(path, "must be an object");
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) invalid(path + "." + key, "is required");
    }
    if (Object.keys(value).length < (schema.minProperties ?? 0)) invalid(path, "must include a field to change");
    for (const [key, field] of Object.entries(value)) {
      // An unrecognized key might contain sensitive text. Only identify its validated parent.
      if (!Object.hasOwn(schema.properties, key)) invalid(path, "allows only " + Object.keys(schema.properties).join(", "));
      validateInput(schema.properties[key], field, path + "." + key);
    }
  } else if (schema.type === "array") {
    const minimum = schema.minItems ?? 0;
    if (!Array.isArray(value) || value.length < minimum || value.length > schema.maxItems) {
      const count = minimum === schema.maxItems ? "exactly " + minimum : minimum + " to " + schema.maxItems;
      invalid(path, "must be an array with " + count + " entries");
    }
    if (schema.uniqueItems && new Set(value).size !== value.length) invalid(path, "must contain distinct values");
    for (const [index, entry] of value.entries()) validateInput(schema.items, entry, path + "[" + index + "]");
  } else if (schema.type === "boolean") {
    if (typeof value !== "boolean") invalid(path, "must be a boolean");
  } else if (schema.type === "string") {
    if (schema.enum && !schema.enum.includes(value)) invalid(path, "must be one of " + schema.enum.join(", "));
    if (typeof value !== "string" || !value.trim() || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value))
      invalid(path, "must be a nonblank line of plain text");
    // JSON Schema counts Unicode code points, including astral characters, once each.
    const length = [...value].length;
    if (length < (schema.minLength ?? 0)) invalid(path, "must contain at least " + schema.minLength + " characters");
    if (length > schema.maxLength) invalid(path, "must contain at most " + schema.maxLength + " characters");
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) {
      if (path.endsWith(".assetId")) invalid(path, "must identify an assigned image from sceneInputs");
      if (path.endsWith(".id")) invalid(path, "must be a stable part ID using letters, digits, dashes, underscores or dots");
      if (path.endsWith(".requestId")) invalid(path, "must be a lowercase version 4 UUID");
      invalid(path, "must be a #RRGGBB color" + (path.endsWith(".ground") ? " or none" : ""));
    }
  } else if (!Number.isFinite(value) || (schema.type === "integer" && !Number.isSafeInteger(value)) ||
      value < schema.minimum || value > (schema.maximum ?? Number.MAX_SAFE_INTEGER)) {
    const type = schema.type === "integer" ? "an integer" : "a number";
    invalid(path, "must be " + type + " from " + schema.minimum + " to " + (schema.maximum ?? Number.MAX_SAFE_INTEGER));
  }
}

const palette = ["#319E99", "#F4A354", "#596BBB", "#DB5963", "#85B68B", "#EFE3C8"];

/** Patch the authored data only. A failed joint validation must leave the previous draft and its running jobs intact. */
export function reviseRecipe(draft, changes) {
  const { partEdits: edits, ...fields } = structuredClone(changes);
  const recipe = { ...draft.recipe, ...fields };
  if (!edits) return recipe;
  if (fields.objects) invalid("changes", "must choose either objects or partEdits");
  const remaining = new Map(edits.map(edit => [edit.id, edit]));
  if (remaining.size !== edits.length) invalid("changes.partEdits", "must name each ID at most once");
  recipe.objects = draft.recipe.objects.map((part, index) => {
    const id = draft.scene.objects[index].id;
    const edit = remaining.get(id);
    remaining.delete(id);
    // Pin inferred IDs before renaming so a change cannot shift another part's generated ID.
    return { ...part, ...edit, id };
  });
  if (remaining.size) invalid("changes.partEdits", "must name current parts. Use scene_get with includePartIds");
  return recipe;
}

/** Reject mismatched fields before building a sealed mesh. Blender receives data, never model-supplied code. */
function customGeometry(part, index) {
  const allowed = part.shape === "loft" ? ["sections"] : part.shape === "sweep" ? ["path"]
    : part.shape === "mesh" ? ["vertices", "triangles"] : [];
  const fieldError = (field, rule) => invalid("objects[" + index + "]." + field, rule);
  for (const key of Object.keys(modelingFields)) {
    if (!Object.hasOwn(part, key)) continue;
    if (!allowed.length || (!allowed.includes(key) && !["smooth", "subdivision", "mirror"].includes(key)))
      fieldError(key, "is not supported for this shape");
  }
  if (!allowed.length) return undefined;
  for (const key of allowed) if (!Object.hasOwn(part, key)) fieldError(key, "is required for this shape");
  if (part.bevel) fieldError("bevel", "is unavailable for custom geometry. Use subdivision for a rounded surface");
  return buildGeometry(part, fieldError);
}

/** Normalize a complete recipe before replacing a draft. All renderers consume this same snapshot. */
export function normalizeScene(input) {
  const [width, height] = (input.resolution ?? "960x540").split("x").map(Number);
  const reserved = new Set();
  for (const part of input.objects) {
    if (!part.id) continue;
    if (reserved.has(part.id)) invalid("objects", "must use unique part IDs");
    reserved.add(part.id);
  }
  let customTriangles = 0;
  const objects = input.objects.map((part, index) => {
    // Keep unique named objects recognizable across reorders. Persist even automatically
    // assigned identifiers in the editable source so renames and duplicates stay stable.
    const slug = (part.name ?? part.shape).toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || part.shape;
    let id = part.id ?? slug;
    if (!part.id) {
      for (let n = 2; reserved.has(id); n++) id = slug + "-" + n;
      reserved.add(id);
    }
    const geometry = customGeometry(part, index);
    const subdivision = part.subdivision ?? 0;
    if (geometry) {
      // Each corner becomes a quad on the first subdivision. Further levels quadruple the face count.
      for (const face of geometry.faces)
        customTriangles += subdivision === 0 ? face.length - 2 : face.length * 2 * 4 ** (subdivision - 1);
      if (customTriangles > 250_000) invalid("objects", "must stay within 250000 custom triangles. Reduce subdivision or use fewer sections");
    }
    const size = part.size ?? (geometry ? [0, 1, 2].map(axis => {
      const values = geometry.vertices.map(v => v[axis]);
      return Math.max(...values) - Math.min(...values);
    }) : [1, 1, 1]);
    if ((part.bevel ?? 0) > Math.min(...size) / 4)
      invalid("objects[" + index + "].bevel", "must not exceed a quarter of the shortest size dimension");
    return {
      ...(geometry ? { geometry, smooth: part.smooth ?? (part.shape !== "mesh"), subdivision } : {}),
      id, shape: part.shape, name: part.name?.trim() ?? part.shape + " " + (index + 1),
      position: part.position, size, rotation: part.rotation ?? [0, 0, 0],
      color: part.color ?? palette[index % palette.length], metallic: part.metallic ?? 0.05,
      roughness: part.roughness ?? 0.38, bevel: part.bevel ?? 0,
    };
  });
  // An edited draft can grow beyond the original request. Leave room for its envelope and IDs
  // when loading the exported recipe through the 128 KiB creation server.
  const authored = input.objects.map((part, i) => ({ ...part, id: objects[i].id }));
  if (Buffer.byteLength(JSON.stringify({ ...input, objects: authored })) > 112 * 1024)
    invalid("objects", "must keep the editable scene within 112 KiB for a later scene_create");
  // A bounding sphere per part still encloses its corners after rotation.
  const studio = normalizeStudio(input, objects, invalid);
  const motion = normalizeMotion(input, objects, invalid);
  const simulation = normalizePhysics(input, objects, invalid);
  const bounds = objects.map(({ size, position, array, relief }) => ({
    position, radius: (Math.hypot(...size) + (array ? (array.count - 1) * Math.hypot(...array.step) : 0)) / 2 + (relief?.depth ?? 0),
  }));
  // Include the expected drop in the initial framing. Animation review measures the actual path after collisions.
  if (simulation.physics) {
    // A hinge or chain connected to a static support cannot free-fall for the entire clip.
    const { bodies, constraints } = simulation.physics;
    const anchored = new Set(bodies.filter(b => b.type === "static").map(b => b.partId));
    for (let previous = -1; previous !== anchored.size;) {
      previous = anchored.size;
      for (const { a, b } of constraints) {
        if (anchored.has(a)) anchored.add(b);
        if (anchored.has(b)) anchored.add(a);
      }
    }
    const moving = new Set(bodies.filter(b => !anchored.has(b.partId)).map(b => b.partId));
    const fall = simulation.physics.gravity * (input.duration ?? 5) ** 2 / 2;
    objects.forEach((part, i) => {
      if (!moving.has(part.id)) return;
      const [x, y, z] = part.position;
      const bottom = input.ground === "none" ? z - fall : Math.max(0, z - fall);
      if (bottom < z) bounds.push({ position: [x, y, bottom], radius: bounds[i].radius });
    });
  }
  const center = [0, 1, 2].map(i => (Math.min(...bounds.map(b => b.position[i] - b.radius)) +
    Math.max(...bounds.map(b => b.position[i] + b.radius))) / 2);
  const camera = input.camera ?? {};
  const target = camera.target ?? center;
  const radius = Math.max(...bounds.map(b => b.radius + Math.hypot(...b.position.map((n, i) => n - target[i]))));
  const fov = camera.fov ?? 40;
  const halfAngle = Math.atan(Math.tan(fov * Math.PI / 360) * Math.min(1, width / height));
  const distance = camera.distance ?? Math.max(0.25, 1.1 * radius / Math.sin(halfAngle));
  return {
    title: input.title.trim(), objects, width, height, fps: 24, duration: input.duration ?? 5,
    ...studio, ...motion, ...simulation,
    background: input.background ?? studio.environment.sky,
    ground: input.ground === "none" ? null : input.ground ?? studio.environment.floor,
    camera: { target, distance, fov, azimuth: camera.azimuth ?? 34, elevation: camera.elevation ?? 24 },
  };
}
