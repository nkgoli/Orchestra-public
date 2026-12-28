/** FR-TOOL-001/004. Exercise local mesh construction and validation without a renderer or project. */
import assert from "node:assert/strict";
import test from "node:test";
import { buildGeometry } from "../../integrations/acp/browser-runtime/launchers/three-d/geometry.mjs";

const build = part => buildGeometry(part, (field, rule) => { throw new Error(field + " " + rule); });
const loft = { shape: "loft", sections: [[-1, 1, 2, 2, 0], [3, 2, 1, 4, 0]] };
const sweep = { shape: "sweep", path: [[0, 0, 0, 0.5], [0, 0, 4, 0.25], [4, 0, 4, 0.4], [4, 4, 4, 0.2]] };
const mesh = {
  shape: "mesh",
  vertices: [[1, 2, 3], [3, 2, 3], [1, 5, 3], [1, 2, 7]],
  triangles: [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
};

function centered({ vertices }, size) {
  for (const [i, extent] of size.entries()) {
    const values = vertices.map(v => v[i]);
    assert.equal(Math.min(...values), -extent / 2);
    assert.equal(Math.max(...values), extent / 2);
  }
}

// Opposite edge pairs check closure and consistent winding. Signed volume also
// distinguishes a wholly inside-out shell, which has the same edge pairs.
function outward({ vertices, faces }) {
  const edges = new Set();
  let volume = 0;
  for (const face of faces) {
    const [x, y, z] = vertices[face[0]];
    for (const [i, a] of face.entries()) {
      const b = face[(i + 1) % face.length];
      assert.ok(!edges.has(a + "," + b));
      edges.add(a + "," + b);
      if (i === 0 || i === face.length - 1) continue;
      const [u, v, w] = vertices[a], [r, s, t] = vertices[b];
      volume += x * (v * t - w * s) + y * (w * r - u * t) + z * (u * s - v * r);
    }
  }
  for (const edge of edges) assert.ok(edges.has(edge.split(",").reverse().join(",")));
  assert.ok(volume > 0);
}

test("loft preserves offsets and elliptical radii, connects the seam and closes both caps", () => {
  const result = build(loft);
  assert.equal(result.vertices.length, 32);
  assert.deepEqual(result.vertices[0], [-0.5, 0, -2]);
  assert.deepEqual(result.vertices[16], [2.5, 0, 2]);
  assert.deepEqual(result.faces.map(face => face.length), [...Array(16).fill(4), 16, 16]);
  centered(result, [5, 4, 4]);
  outward(result);
});

test("sweep transports circular sections through vertical and horizontal bends without twisting", () => {
  const result = build(sweep);
  const { vertices, faces } = result;
  assert.equal(vertices.length, 48);
  assert.deepEqual(faces.map(face => face.length), [...Array(36).fill(4), 12, 12]);
  const expected = [[1, 0, 0], [Math.SQRT1_2, 0, -Math.SQRT1_2], [0, 0, -1], [0, 0, -1]];
  for (const [i, [x, y, z, radius]] of sweep.path.entries()) {
    const center = [x, y, z].map((n, j) => n + (vertices[0][j] + vertices[6][j]) / 2);
    for (const point of vertices.slice(i * 12, i * 12 + 12)) {
      const length = Math.hypot(...point.map((n, j) => n - center[j]));
      assert.ok(Math.abs(length - radius) < 1e-12);
    }
    for (const [j, direction] of expected[i].entries())
      assert.ok(Math.abs(vertices[12 * i][j] - center[j] - radius * direction) < 1e-12);
  }
  outward(result);
});

test("maximum ring counts remain deterministic and closed", () => {
  const sections = Array.from({ length: 32 }, (_, z) => [z, 1, 2, 0, 0]);
  const path = Array.from({ length: 48 }, (_, x) => [x, Math.sin(x / 4), Math.cos(x / 4), 0.5]);
  for (const [part, count] of [[{ ...loft, sections }, 512], [{ ...sweep, path }, 576]]) {
    const result = build(part);
    assert.deepEqual(result, build(part));
    assert.equal(result.vertices.length, count);
    outward(result);
  }
});

test("mesh keeps authored topology, including open boundaries, and returns fresh arrays", () => {
  const result = build(mesh);
  outward(result);
  centered(result, [2, 3, 4]);
  assert.deepEqual(result.faces, mesh.triangles);
  assert.notEqual(result.faces[0], mesh.triangles[0]);
  const triangles = mesh.triangles.slice(0, 2);
  assert.deepEqual(build({ ...mesh, triangles }).faces, triangles);
});

test("every shape fits the full requested dimensions and local reflection preserves outward normals", () => {
  for (const part of [loft, sweep, mesh]) {
    const size = [0.01, 100, 2], original = structuredClone(part);
    const base = build({ ...part, size });
    centered(base, size);
    assert.deepEqual(build({ ...part, size, mirror: "none" }), base);
    for (const [axis, mirror] of ["x", "y", "z"].entries()) {
      const reflected = build({ ...part, size, mirror });
      centered(reflected, size);
      outward(reflected);
      assert.deepEqual(reflected.faces, base.faces.map(face => [...face].reverse()));
      assert.deepEqual(reflected.vertices, base.vertices.map(point => point.map((x, i) => i === axis && x ? -x : x)));
    }
    assert.deepEqual(part, original);
  }
});

test("missing arrays, zero radii, non-increasing sections, repeated points and reversals fail locally", () => {
  for (const [shape, field] of [["loft", "sections"], ["sweep", "path"], ["mesh", "vertices"]])
    assert.throws(() => build({ shape }), new RegExp(field));
  assert.throws(() => build({ ...mesh, triangles: undefined }), /triangles/u);
  for (const section of [[-1, 1, 1, 0, 0], [-2, 1, 1, 0, 0], [1, 0, 1, 0, 0], [1, 1, -1, 0, 0]])
    assert.throws(() => build({ ...loft, sections: [loft.sections[0], section] }), /sections/u);
  for (const last of [[0, 0, 0, 1], [0, 0, 4, 2], [0, 0, 3, 1], [1, 2, 3, 0]])
    assert.throws(() => build({ ...sweep, path: [...sweep.path.slice(0, 2), last] }), /path/u);
});

test("mesh rejects invalid indices, degenerate or duplicate triangles and conflicting shared edges", () => {
  for (const index of [-1, 4, 1.5])
    assert.throws(() => build({ ...mesh, triangles: [[0, 1, index]] }), /zero-based/u);
  assert.throws(() => build({ ...mesh, triangles: [[0, 0, 1]] }), /area/u);
  assert.throws(() => build({ ...mesh, triangles: [[0, 1, 2], [1, 0, 2]] }), /repeat/u);
  assert.throws(() => build({ ...mesh, triangles: [[0, 1, 2], [0, 1, 3]] }), /opposite/u);
  assert.throws(() => build({ ...mesh, vertices: [...mesh.vertices, [2, 3, 4]],
    triangles: [[0, 1, 2], [1, 0, 3], [0, 1, 4]] }), /opposite/u);
  assert.throws(() => build({ ...mesh, triangles: [[0, 1, 2]] }), /vertices/u);
  assert.throws(() => build({ ...mesh, vertices: [[0, 0, 0], [1, 1, 1], [2, 2, 2], [2, 0, 1]] }), /area/u);
  assert.throws(() => build({ ...mesh, vertices: [[0, 0, 0], [1e-10, 0, 0], [2, 2, 2], [2, 0, 1]] }), /precision/u);
});

test("zero spans cannot be resized and out-of-range authored dimensions need explicit size", () => {
  const flat = mesh.vertices.map(([x, y]) => [x, y, 0]);
  flat[3] = [4, 4, 0];
  assert.throws(() => build({ ...mesh, vertices: flat, size: [1, 1, 1] }), /span/u);
  centered(build({ ...loft, sections: [[10, 1, 1, 0, 0], [10.01, 1, 1, 0, 0]] }), [2, 2, 0.01]);
  for (const height of [0.005, 101]) {
    const sections = [[-1, 1, 1, 0, 0], [height - 1, 1, 1, 0, 0]];
    assert.throws(() => build({ ...loft, sections }), /dimensions/u);
    centered(build({ ...loft, sections, size: [2, 2, 2] }), [2, 2, 2]);
  }
});
