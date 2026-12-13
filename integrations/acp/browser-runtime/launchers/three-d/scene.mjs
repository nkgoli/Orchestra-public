/** Public scene vocabulary and deterministic Z-up render settings. Only data, never executable content. */
/** A constraint hint built from the public tool schema, never raw supplied values. */
export class SceneInputError extends Error {
  constructor(path, rule) {
    super("THREE_D_INPUT_INVALID");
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
const item = object({
  name: text(48),
  id: { ...text(64), pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$", description: "Stable part identifier for 3D review. Preserve this when editing or reordering objects." },
  shape: { type: "string", enum: ["box", "sphere", "cylinder", "cone", "torus", "icosphere"] },
  position,
  size: vector(0.01, 100, "Full XYZ dimensions before rotation. Defaults to a unit shape."),
  rotation: vector(-360, 360, "XYZ Euler angles in degrees."),
  color, metallic: bounded(0, 1), roughness: bounded(0, 1),
  bevel: { ...bounded(0, 25), description: "Edge width in world units, at most a quarter of the shortest dimension." },
}, ["shape", "position"]);
const properties = {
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
  tool("scene_create", "Draft a local Z-up scene with 1 to 64 solid objects. No install. Omit camera distance for automatic framing. Keep sceneId and revision for edits, preview and export in this session. Rendering needs a local Task with artifactPolicy projectOutput.", object(properties, ["title", "objects"])),
  tool("scene_get", "Omit sceneId to find drafts and recent jobs before resuming work. Supply sceneId to retrieve the current revision and editable scene recipe. Save the recipe in Task Output if it must survive the session.", object({ sceneId }, []), true),
  tool("scene_update", "Edit this draft using its current revision. Send only changed fields, replacing the entire objects list for geometry changes. Use the returned revision for subsequent calls. Older exports remain intact.",
    object({ sceneId, revision, changes: { ...object(properties, []), minProperties: 1 } })),
  tool("scene_preview", "Render a local PNG for visual inspection. Orchestra sets up verified Blender on demand for free. Wait with scene_status before exporting. Inspect framing and lighting, then refine with scene_update if needed.", object({ sceneId, revision }), false, true),
  tool("scene_export", "Choose formats for the requested result. Use web for an offline interactive Three.js HTML viewer with the model embedded. Add glb for a reviewable model with editable scene.json and stable part IDs, png for a still, blend for editing, godot for a project or mp4 for an orbit video via FFmpeg. Omitting formats builds all six. Free local engines are verified and cached on demand. Poll scene_status.",
    object({ sceneId, revision, formats: { type: "array", minItems: 1, maxItems: formats.length, uniqueItems: true, items: { type: "string", enum: formats } } }, ["sceneId", "revision"]), false, true),
  tool("scene_status", "Use the returned jobId to follow setup and rendering. Set waitSeconds to 10 while running. On completion inspect and cite the returned Task Output files. Check scene_get for recent jobs if the receipt was lost.",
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
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) {
      const count = schema.minItems === schema.maxItems ? "exactly " + schema.minItems : schema.minItems + " to " + schema.maxItems;
      invalid(path, "must be an array with " + count + " entries");
    }
    if (schema.uniqueItems && new Set(value).size !== value.length) invalid(path, "must contain distinct values");
    for (const [index, entry] of value.entries()) validateInput(schema.items, entry, path + "[" + index + "]");
  } else if (schema.type === "string") {
    if (schema.enum && !schema.enum.includes(value)) invalid(path, "must be one of " + schema.enum.join(", "));
    if (typeof value !== "string" || !value.trim() || [...value].length > schema.maxLength || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value))
      invalid(path, "must be a nonblank line of plain text up to " + schema.maxLength + " characters");
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) {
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

/** Normalize a complete recipe before replacing a draft. All renderers consume this same snapshot. */
export function normalizeScene(input) {
  const [width, height] = (input.resolution ?? "960x540").split("x").map(Number);
  const reserved = new Set();
  for (const part of input.objects) {
    if (!part.id) continue;
    if (reserved.has(part.id)) invalid("objects", "must use unique part IDs");
    reserved.add(part.id);
  }
  const objects = input.objects.map((part, index) => {
    // Keep unique named objects recognizable across reorders. Persist even automatically
    // assigned identifiers in the editable source so renames and duplicates stay stable.
    const slug = (part.name ?? part.shape).toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || part.shape;
    let id = part.id ?? slug;
    if (!part.id) {
      for (let n = 2; reserved.has(id); n++) id = slug + "-" + n;
      reserved.add(id);
    }
    const size = part.size ?? [1, 1, 1];
    if ((part.bevel ?? 0) > Math.min(...size) / 4)
      invalid("objects[" + index + "].bevel", "must not exceed a quarter of the shortest size dimension");
    return {
      id, shape: part.shape, name: part.name?.trim() ?? part.shape + " " + (index + 1),
      position: part.position, size, rotation: part.rotation ?? [0, 0, 0],
      color: part.color ?? palette[index % palette.length], metallic: part.metallic ?? 0.05,
      roughness: part.roughness ?? 0.38, bevel: part.bevel ?? 0,
    };
  });
  // A bounding sphere per primitive still encloses its corners after rotation.
  const bounds = objects.map(({ size, position }) => ({ position, radius: Math.hypot(...size) / 2 }));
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
    background: input.background ?? "#DDE7F2", ground: input.ground === "none" ? null : input.ground ?? "#CFDBE5",
    camera: { target, distance, fov, azimuth: camera.azimuth ?? 34, elevation: camera.elevation ?? 24 },
  };
}
