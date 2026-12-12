/** Public scene vocabulary and deterministic Z-up render settings. Only data, never executable content. */
const invalid = () => { throw new Error("THREE_D_INPUT_INVALID"); };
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
  tool("scene_create", "Draft a local 3D scene, Z up. No installs. Use scene_preview, then scene_status in the same session. Rendering requires a local projectOutput Task.", object(properties, ["title", "objects"])),
  tool("scene_get", "Read a draft and revision, or omit sceneId to list drafts and recent jobs.", object({ sceneId }, []), true),
  tool("scene_update", "Replace the specified fields at the current revision. Supply the complete object list if changing geometry. Completed files stay intact.",
    object({ sceneId, revision, changes: { ...object(properties, []), minProperties: 1 } })),
  tool("scene_preview", "Render a local PNG for inspection. Downloads Blender on first use. Poll scene_status.", object({ sceneId, revision }), false, true),
  tool("scene_export", "Export locally. Default includes Blender, GLB, Godot project, interactive Three.js page, PNG and orbit MP4 via FFmpeg. Select formats to install only what's needed. Poll scene_status before citing Task Output.",
    object({ sceneId, revision, formats: { type: "array", minItems: 1, maxItems: formats.length, uniqueItems: true, items: { type: "string", enum: formats } } }, ["sceneId", "revision"]), false, true),
  tool("scene_status", "Check an active or completed job. Wait up to 10 seconds per call. Cite returned files only after completion.",
    object({ jobId, waitSeconds: { type: "integer", minimum: 0, maximum: 10 } }, ["jobId"]), true),
  tool("scene_cancel", "Cancel local work or dismiss a pending approval. A submitted paid request may still be charged.", object({ jobId })),
  tool("scene_request_asset", "Only if the human asks for paid cloud generation. Request one separate Tripo GLB from fal. Requires fresh native approval and key. No project files sent. Use a new UUID per request, reuse it on retries. Never send secrets or personal data. Never retry a potentially billed request.",
    object({ requestId: { ...text(36), pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" },
      prompt: { ...text(400), description: "Plain description of a single 3D asset for the human to review." } }), false, true),
];

/** Validate raw calls as well as clients which have already applied the discovery schema. */
export function validateInput(schema, value) {
  if (schema.type === "object") {
    if (!value || Array.isArray(value) || typeof value !== "object" ||
        !schema.required.every(key => Object.hasOwn(value, key)) ||
        Object.keys(value).length < (schema.minProperties ?? 0)) invalid();
    for (const [key, field] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) invalid();
      validateInput(schema.properties[key], field);
    }
  } else if (schema.type === "array") {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems ||
        (schema.uniqueItems && new Set(value).size !== value.length)) invalid();
    for (const entry of value) validateInput(schema.items, entry);
  } else if (schema.type === "string") {
    if (typeof value !== "string" || (schema.enum && !schema.enum.includes(value)) ||
        !value.trim() || [...value].length > schema.maxLength || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(value) ||
        (schema.pattern && !new RegExp(schema.pattern, "u").test(value))) invalid();
  } else if (!Number.isFinite(value) || (schema.type === "integer" && !Number.isSafeInteger(value)) ||
      value < schema.minimum || value > (schema.maximum ?? Number.MAX_SAFE_INTEGER)) invalid();
}

const palette = ["#319E99", "#F4A354", "#596BBB", "#DB5963", "#85B68B", "#EFE3C8"];

/** Normalize a complete recipe before replacing a draft. All renderers consume this same snapshot. */
export function normalizeScene(input) {
  const [width, height] = (input.resolution ?? "960x540").split("x").map(Number);
  const objects = input.objects.map((part, index) => {
    const size = part.size ?? [1, 1, 1];
    if ((part.bevel ?? 0) > Math.min(...size) / 4) invalid();
    return {
      shape: part.shape, name: part.name?.trim() ?? part.shape + " " + (index + 1),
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
