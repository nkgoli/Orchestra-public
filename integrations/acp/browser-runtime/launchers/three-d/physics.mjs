/** Opt-in, bounded rigid-body recipes. Bind simulation to stable IDs before invoking the local Blender job. */
const bounded = (minimum, maximum) => ({ type: "number", minimum, maximum });
const choice = (...values) => ({ type: "string", enum: values });
const record = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const partId = { type: "string", maxLength: 64, description: "Stable ID of a part in this scene." };
const unit = bounded(0, 1);

/** Extend both draft commands with the same closed schema. Never accept paths, scripts or arbitrary solver settings. */
export const physicsFields = {
  physics: {
    ...record({
      gravity: { ...bounded(0, 30), description: "Downward Z acceleration in m/s². Default 9.81. Use 0 for weightlessness." },
      bodies: { type: "array", minItems: 0, maxItems: 32,
        description: "One body per participating part. Include at least one dynamic body, or use [] to clear physics.",
        items: record({
          partId, type: choice("dynamic", "static"),
          collider: { ...choice("box", "sphere", "cylinder", "convexHull"),
            description: "Defaults to the matching primitive for boxes, round spheres and round cylinders, otherwise convex hull." },
          mass: { ...bounded(0.01, 1000), description: "Dynamic mass in kilograms. Default 1." },
          friction: { ...unit, description: "Friction coefficient. Default 0.5." },
          restitution: { ...unit, description: "Bounciness from 0 to 1. Default 0.25." },
        }, ["partId", "type"]) },
      constraints: { type: "array", minItems: 0, maxItems: 16,
        description: "Connect two different bodies. A joint disables collisions between that pair.",
        items: record({
          type: choice("fixed", "point", "hinge"), a: partId, b: partId,
          pivot: { type: "array", minItems: 3, maxItems: 3, items: bounded(-100, 100),
            description: "World XYZ anchor in metres." },
          axis: { ...choice("x", "y", "z"), description: "Hinge only. World rotation axis. Default z." },
        }, ["type", "a", "b", "pivot"]) },
    }, ["bodies"]),
    description: "Opt in to a baked Physics clip at 24 fps for the scene duration. Visible ground collides at Z=0. Only listed parts participate.",
  },
};

/** Normalize schema-checked bodies and joints across edits. Return no generated clip when physics is off. */
export function normalizePhysics(input, objects, invalid) {
  const physics = input.physics;
  if (!physics) return {};
  const { gravity = 9.81, constraints = [] } = physics;
  if (!physics.bodies.length && !constraints.length) return {};
  if (input.clips?.some(clip => clip.id === "Physics")) invalid("clips", "must leave the Physics name for the simulation");
  const parts = new Map(objects.map(part => [part.id, part]));
  const deformed = new Set([...(input.bindings ?? []), ...(input.shapeKeys ?? [])].map(entry => entry.partId));
  const types = new Map();
  const bodies = physics.bodies.map(({ partId, type, collider, mass, friction = 0.5, restitution = 0.25 }, i) => {
    const path = "physics.bodies[" + i + "]";
    const part = parts.get(partId);
    if (!part || types.has(partId)) invalid(path + ".partId", "must reference a distinct current part");
    if (part.array || part.cutouts || part.relief || part.imageModel || deformed.has(partId))
      invalid(path + ".partId", "requires one rigid mesh without an array, cuts, relief, image geometry, skinning or morphs");
    if (type === "static" && mass !== undefined) invalid(path + ".mass", "applies only to dynamic bodies");
    const [x, y, z] = part.size;
    if (Math.min(x, y, z) < 0.05) invalid(path, "requires at least 0.05 m on every axis for stable collisions");
    const round = x === y, ball = round && y === z;
    collider ??= part.shape === "box" ? "box" : part.shape === "cylinder" && round ? "cylinder" :
      (part.shape === "sphere" || part.shape === "icosphere") && ball ? "sphere" : "convexHull";
    if (collider === "sphere" && !ball) invalid(path + ".collider", "needs equal XYZ dimensions for a sphere");
    if (collider === "cylinder" && !round) invalid(path + ".collider", "needs equal XY dimensions for a cylinder");
    types.set(partId, type);
    return { partId, type, collider, friction, restitution, ...(type === "dynamic" && { mass: mass ?? 1 }) };
  });
  if (!bodies.some(body => body.type === "dynamic")) invalid("physics.bodies", "must include a dynamic body");
  const pairs = new Set();
  for (const [i, { a, b, type, axis }] of constraints.entries()) {
    const path = "physics.constraints[" + i + "]";
    const pair = JSON.stringify([a, b].sort());
    if (!types.has(a) || !types.has(b) || a === b || pairs.has(pair))
      invalid(path, "must connect two distinct bodies with at most one joint per pair");
    if (types.get(a) === "static" && types.get(b) === "static") invalid(path, "must connect at least one dynamic body");
    if (axis !== undefined && type !== "hinge") invalid(path + ".axis", "applies only to a hinge");
    pairs.add(pair);
  }
  const frames = (input.duration ?? 5) * 24;
  // Preserve the review envelope for a body in uninterrupted free fall without a floor.
  if (input.ground === "none" && gravity * (frames / 24) ** 2 / 2 > 700)
    invalid("physics.gravity", "requires a shorter duration, less gravity or a visible floor to keep the fall within 700 m");
  return { physics: { gravity, bodies, constraints },
    clips: [{ id: "Physics", frames, tracks: [] }, ...(input.clips ?? [])] };
}
