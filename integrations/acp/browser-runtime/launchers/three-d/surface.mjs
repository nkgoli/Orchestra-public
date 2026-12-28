/** Structured, local-only surface and modeling options. Only the renderer resolves authorized maps. */
const bounded = (minimum, maximum) => ({ type: "number", minimum, maximum });
const vector = (min, max) => ({ type: "array", minItems: 3, maxItems: 3, items: bounded(min, max) });
const choice = (...values) => ({ type: "string", enum: values });
const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const token = { type: "string", maxLength: 160, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]*$" };
export const inputImage = { ...object({ assetId: token, revision: { type: "integer", minimum: 1 } }, ["assetId", "revision"]),
  description: "Exact PNG or JPEG assetId and revision from this Task's scene_get sceneInputs. No paths or URLs." };
const unit = bounded(0, 1);

/** Per-object finish, negative volumes and editable Blender Geometry Nodes arrays. */
export const surfaceFields = {
  imageModel: { ...inputImage,
    description: "Only for shape imageModel. Explicitly requested local AI reconstruction of one isolated subject using TripoSR. Requires a Task image. Downloads 453 MB on first render. Omit size to preserve proportions within one unit. An explicit size sets exact XYZ dimensions. Inspect inferred colors and unseen areas." },
  relief: { ...object({ image: inputImage, depth: bounded(0.01, 20), invert: { type: "boolean" } }, ["image", "depth"]),
    description: "Box only. Turn the image luminance into raised geometry on the top of a plaque. Depth in scene units." },
  finish: object({
    coat: unit, transmission: unit, ior: bounded(1, 2.5), emission: bounded(0, 10),
    pattern: choice("scales", "wood", "stone", "weave"), accent: { type: "string", pattern: "^#[a-fA-F0-9]{6}$", maxLength: 7 },
    baseMap: inputImage, normalMap: inputImage, roughnessMap: inputImage,
    uv: choice("box", "planar", "cylindrical"), repeat: bounded(0.1, 32), bump: bounded(0, 2),
  }),
  cutouts: { type: "array", maxItems: 6, description: "Boolean subtraction. Offset, dimensions and XYZ rotation in degrees are local to this part.",
    items: object({ shape: choice("box", "cylinder", "sphere"), offset: vector(-100, 100), size: vector(0.01, 100),
      rotation: vector(-360, 360) }, ["shape", "offset", "size"]) },
  array: { ...object({ count: { type: "integer", minimum: 1, maximum: 128 }, step: vector(-100, 100) }, ["count", "step"]),
    description: "Geometry Nodes copies in a line along local XYZ, centered as a group at position. Count includes the original." },
};

/** Shared lighting and quality settings. A reference is used for model review only. */
export const studioFields = {
  environment: object({ preset: choice("studio", "sunset", "moonlight", "underwater"),
    fog: unit, intensity: bounded(0.1, 4), rotation: bounded(-360, 360) }),
  reference: inputImage,
  quality: { ...choice("auto", "mobile", "full"), description: "Auto simplifies dense scenes. Mobile also limits mesh detail and viewer resolution. Full keeps authored tessellation." },
};

const palettes = {
  studio: ["#DDE7F2", "#CFDBE5", "#FFF1DE", "#D4E5FF", "#E9F6FF"],
  sunset: ["#FBAF88", "#B77966", "#FFB064", "#9283DF", "#FFE39F"],
  moonlight: ["#101B38", "#273551", "#AEC7FF", "#665AC1", "#75F6F2"],
  underwater: ["#2F918F", "#5FACA4", "#A8FFEB", "#4191BE", "#9BF3FF"],
};

/** Bound the cost of replicated geometry before dispatch. Returns only safe scene data. */
export function normalizeStudio(input, objects, invalid) {
  let estimated = 0, copies = 0, cuts = 0, generated = 0;
  const maps = new Set();
  for (const [i, part] of input.objects.entries()) {
    const spec = objects[i], count = part.array?.count ?? 1;
    const at = "objects[" + i + "]";
    if (part.imageModel || part.shape === "imageModel") {
      if (part.shape !== "imageModel" || !part.imageModel || part.relief || part.bevel || part.cutouts?.length ||
          part.finish || part.array || part.color)
        invalid(at + ".imageModel", "needs shape imageModel and an assigned image, without modifiers, color or finish");
      if (++generated > 1) invalid(at + ".imageModel", "supports one reconstructed subject per scene");
      spec.imageModel = part.imageModel;
      if (!part.size) spec.preserveAspect = true;
      maps.add(JSON.stringify([part.imageModel.assetId, part.imageModel.revision]));
    }
    if (part.relief) {
      if (part.shape !== "box" || part.bevel || part.cutouts?.length || part.relief.depth > spec.size[2])
        invalid(at + ".relief", "needs an unbeveled box without cuts and depth no greater than its Z dimension");
      spec.relief = part.relief;
      maps.add(JSON.stringify([part.relief.image.assetId, part.relief.image.revision]));
    }
    if (part.finish) {
      const { pattern, baseMap, normalMap, roughnessMap } = part.finish;
      if (pattern && baseMap) invalid(at + ".finish", "must choose either a procedural pattern or baseMap");
      for (const value of [baseMap, normalMap, roughnessMap]) if (value) maps.add(JSON.stringify([value.assetId, value.revision]));
      spec.finish = part.finish;
    }
    if (part.array && count > 1) {
      if (!part.array.step.some(Boolean)) invalid(at + ".array.step", "must separate the copies");
      if (part.array.step.some((v, axis) => Math.abs(v) * (count - 1) + spec.size[axis] > 200))
        invalid(at + ".array", "must span at most 200 units per axis");
      spec.array = part.array;
    }
    const faces = spec.geometry?.faces;
    const cost = faces ? faces.reduce((sum, face) => sum + (spec.subdivision
      ? face.length * 2 * 4 ** (spec.subdivision - 1) : face.length - 2), 0)
      : ({ box: 12, cylinder: 252, cone: 126, sphere: 2208, torus: 3072, icosphere: 320, imageModel: 100000 })[part.shape];
    if (part.cutouts?.length) {
      if (spec.geometry || part.bevel) invalid(at + ".cutouts", "requires a primitive without bevel");
      spec.cutouts = part.cutouts;
      cuts += part.cutouts.length;
    }
    copies += count;
    estimated += (cost + (part.relief ? 9000 : 0) + (part.bevel ? 1536 : 0) + (part.cutouts?.length ?? 0) * 3072) * count;
  }
  if (maps.size > 12) invalid("objects", "can use up to 12 distinct image maps");
  if (copies > 1024 || cuts > 48 || estimated > 750000)
    invalid("objects", "must reduce copies, cutouts or geometry detail");
  const quality = input.quality ?? "auto";
  const { preset = "studio", fog = 0, intensity = 1, rotation = 0 } = input.environment ?? {};
  const [sky, floor, ...colors] = palettes[preset];
  return { quality, estimated, reference: input.reference,
    environment: { preset, colors, intensity, rotation, fog, sky, floor },
    simplify: quality === "mobile" || (quality === "auto" && estimated > 120000) };
}
