/** Build local, centered polygon meshes from schema-checked tuples. Scene placement and shading belong to the renderer. */
const add = (a, b) => a.map((x, i) => x + b[i]);
const subtract = (a, b) => a.map((x, i) => x - b[i]);
const scale = (a, factor) => a.map(x => x * factor);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = ([x, y, z], [u, v, w]) => [y * w - z * v, z * u - x * w, x * v - y * u];
function unit(vector) {
  const length = Math.hypot(...vector);
  return vector.map(value => value / length);
}

function ring(center, u, v, count) {
  return Array.from({ length: count }, (_, i) => {
    const angle = 2 * Math.PI * i / count;
    return add(center, add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle))));
  });
}

// Rings wind toward the next section. Close the seam by reusing its first vertex,
// then cap the two ends in opposite directions so every edge has two opposing uses.
function joinRings(rings) {
  const count = rings[0].length;
  const faces = [];
  for (let start = 0; start < (rings.length - 1) * count; start += count) {
    for (let i = 0; i < count; i++) {
      const a = start + i, b = start + (i + 1) % count;
      faces.push([a, b, b + count, a + count]);
    }
  }
  faces.push(rings[0].map((_, i) => count - 1 - i), rings[0].map((_, i) => (rings.length - 1) * count + i));
  return { vertices: rings.flat(), faces };
}

function loft(sections, invalid) {
  if (!sections) invalid("sections", "must supply loft sections");
  return joinRings(sections.map(([z, rx, ry, x, y], i) => {
    if (rx <= 0 || ry <= 0) invalid("sections[" + i + "]", "must have positive X and Y radii");
    if (i > 0 && z <= sections[i - 1][0]) invalid("sections", "must be in strictly increasing Z order");
    return ring([x, y, z], [rx, 0, 0], [0, ry, 0], 16);
  }));
}

// Transport a perpendicular vector by the shortest rotation from one unit tangent
// to another. Passing through the shared segment direction keeps each rotation at
// most a quarter turn, even when neighboring bends nearly reverse the path.
function transport(axis, from, to) {
  const bisector = unit(add(from, to));
  return subtract(axis, scale(bisector, 2 * dot(axis, bisector)));
}

function sweep(path, invalid) {
  if (!path) invalid("path", "must supply a sweep path");
  const seen = new Set();
  const points = path.map(([x, y, z, radius], i) => {
    if (radius <= 0) invalid("path[" + i + "]", "must have a positive radius");
    const key = [x, y, z].join(",");
    if (seen.has(key)) invalid("path", "must have distinct XYZ points");
    seen.add(key);
    return [x, y, z];
  });
  const segments = points.slice(1).map((point, i) => unit(subtract(point, points[i])));
  const tangents = points.map((_, i) => {
    if (i === 0) return segments[0];
    if (i === segments.length) return segments[i - 1];
    const sum = add(segments[i - 1], segments[i]);
    if (Math.hypot(...sum) < 1e-12) invalid("path", "must not reverse direction at a point");
    return unit(sum);
  });

  const reference = Math.abs(tangents[0][2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
  let axis = unit(cross(reference, tangents[0]));
  return joinRings(points.map((point, i) => {
    const tangent = tangents[i], radius = path[i][3];
    if (i > 0) {
      axis = transport(axis, tangents[i - 1], segments[i - 1]);
      axis = transport(axis, segments[i - 1], tangent);
    }
    const second = unit(cross(tangent, axis));
    axis = cross(second, tangent);
    return ring(point, scale(axis, radius), scale(second, radius), 12);
  }));
}

function collapsed(a, b, c) {
  const ab = subtract(b, a), ac = subtract(c, a);
  return !(Math.hypot(...cross(ab, ac)) > 32 * Number.EPSILON * Math.hypot(...ab) * Math.hypot(...ac));
}

function mesh({ vertices, triangles }, invalid) {
  if (!vertices) invalid("vertices", "must supply mesh vertices");
  if (!triangles) invalid("triangles", "must supply mesh triangles");
  const used = new Set(), seen = new Set(), edges = new Set();
  for (const [i, face] of triangles.entries()) {
    const field = "triangles[" + i + "]";
    if (face.some(index => !Number.isInteger(index) || index < 0 || index >= vertices.length))
      invalid(field, "must reference existing vertices by zero-based index");
    if (collapsed(...face.map(index => vertices[index]))) invalid(field, "must have nonzero area");
    const key = [...face].sort((a, b) => a - b).join(",");
    if (seen.has(key)) invalid(field, "must not repeat a triangle");
    seen.add(key);
    // Open boundaries are valid. A repeated directed edge means conflicting
    // winding or more than two incident faces, both unsafe for subdivision.
    for (const [j, index] of face.entries()) {
      const edge = index + "," + face[(j + 1) % 3];
      if (edges.has(edge)) invalid(field, "must use each shared edge twice in opposite directions");
      edges.add(edge);
      used.add(index);
    }
  }
  if (used.size !== vertices.length) invalid("vertices", "must all belong to triangles");
  return { vertices, faces: triangles };
}

/**
 * Return fresh local XYZ vertices (world units) and zero-based faces for one loft,
 * sweep or triangle mesh. Center its bounds, optionally fit full XYZ size and then
 * reflect across the named local axis, preserving winding. Runs synchronously on
 * schema-bounded arrays. The caller's invalid(field, rule) throws on bad geometry.
 */
export function buildGeometry(part, invalid) {
  let source, field;
  switch (part.shape) {
    case "loft": source = loft(part.sections, invalid); field = "sections"; break;
    case "sweep": source = sweep(part.path, invalid); field = "path"; break;
    case "mesh": source = mesh(part, invalid); field = "vertices"; break;
    default: invalid("shape", "must be loft, sweep or mesh");
  }
  const mirror = ["x", "y", "z"].indexOf(part.mirror);
  const bounds = [0, 1, 2].map(i => {
    const values = source.vertices.map(point => point[i]);
    const min = Math.min(...values), max = Math.max(...values), extent = max - min;
    if (!(extent > 0)) invalid(field, "must span all three axes");
    // Allow subtraction roundoff at a size boundary (e.g. 10.01 minus 10).
    const tolerance = 2 * Number.EPSILON * Math.max(Math.abs(min), Math.abs(max));
    let size = part.size?.[i] ?? extent;
    if (!part.size && Math.abs(size - 0.01) <= tolerance) size = 0.01;
    if (!part.size && Math.abs(size - 100) <= tolerance) size = 100;
    if (!(size >= 0.01 && size <= 100)) invalid(part.size ? "size" : field, "must give dimensions from 0.01 to 100");
    return { min, extent, size };
  });
  const vertices = source.vertices.map(point => point.map((value, i) => {
    const { min, extent, size } = bounds[i];
    const result = size === extent ? value - min - extent / 2 : ((value - min) / extent - 0.5) * size;
    return i === mirror && result !== 0 ? -result : result;
  }));
  const faces = source.faces.map(face => mirror >= 0 ? [...face].reverse() : [...face]);

  // Blender stores single-precision positions. Reject corners that collapse on
  // import, including both possible diagonal splits of a generated quad.
  const positions = vertices.map(point => point.map(Math.fround));
  for (const face of faces) {
    const at = i => positions[face[i % face.length]];
    for (let i = 0; i < face.length; i++) {
      if (collapsed(at(i), at(i + 1), at(i + 2)))
        invalid(part.shape === "mesh" ? "triangles" : field, "must have nonzero face areas at render precision");
    }
  }
  return { vertices, faces };
}
