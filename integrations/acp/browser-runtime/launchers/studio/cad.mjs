/** Millimetre solids with a watertight mesh and a dimensioned plan. No CAD scripting or external conversion. */
import { validateInput } from "../three-d/scene.mjs";

const length = { type: "number", minimum: 1, maximum: 500 };
const count = { type: "integer", minimum: 1, maximum: 12 };
export const cadTool = {
  name: "cad_create",
  description: "Make a printable plate or round spacer in mm. Set equal width and depth for a cylinder. Optional centered through-bores in a regular grid. Returns STL, SVG drawing and editable recipe.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["title", "shape", "width", "depth", "height"],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 100 },
      shape: { type: "string", enum: ["plate", "cylinder"], maxLength: 8 },
      width: length, depth: length, height: length,
      holes: { type: "object", additionalProperties: false, required: ["diameter"], properties: {
        diameter: length, columns: count, rows: count,
      }, description: "One bore per cell. Leave at least 1 mm of wall on each side. Cylinders allow a single central bore." },
    },
  },
  annotations: { destructiveHint: false, openWorldHint: false },
};

// Split the outline into quadrants. Shared cell edges use identical integer indices in reverse order.
// This keeps the two caps stitched across the grid without internal walls or coincident triangles.
function mesh({ shape, width, depth, height, holes }) {
  const columns = holes?.columns ?? 1, rows = holes?.rows ?? 1;
  const w = width / columns, d = depth / rows;
  if ((shape === "cylinder" && (width !== depth || columns * rows !== 1)) ||
    (holes && Math.min(w, d) < holes.diameter + 2)) throw new Error("CAD_DIMENSIONS_INVALID");
  const faces = [], centers = [], n = 16;
  const top = p => [p[0], p[1], height];
  function cap(a, b, c) {
    faces.push([top(a), top(b), top(c)], [a, c, b]);
  }
  function side(a, b) {
    faces.push([a, b, top(b)], [a, top(b), top(a)]);
  }
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const center = [(x + 0.5) * w, (y + 0.5) * d, 0];
    centers.push(center);
    const ring = (radius, i) => {
      const angle = Math.PI * (i / (2 * n) - 0.75);
      return [center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle), 0];
    };
    const outer = [], inner = [];
    for (let i = 0; i < 4 * n; i++) {
      const k = i % n, quadrant = Math.floor(i / n);
      const [ix, iy] = [[k, 0], [n, k], [n - k, n], [0, n - k]][quadrant];
      outer.push(shape === "cylinder" ? ring(w / 2, i) : [(x * n + ix) * w / n, (y * n + iy) * d / n, 0]);
      if (holes) inner.push(ring(holes.diameter / 2, i));
    }
    for (let i = 0; i < outer.length; i++) {
      const j = (i + 1) % outer.length, a = outer[i], b = outer[j];
      if ([y === 0, x === columns - 1, y === rows - 1, x === 0][Math.floor(i / n)]) side(a, b);
      if (!holes) cap(center, a, b);
      else {
        cap(a, b, inner[j]);
        cap(a, inner[j], inner[i]);
        side(inner[j], inner[i]);
      }
    }
  }
  return { faces, centers };
}

/** Binary STL coordinates use the same rounding as the face orientation check. Reject folded caps. */
function encode(faces) {
  const data = Buffer.alloc(84 + faces.length * 50);
  data.write("Orchestra Studio | dimensions in mm");
  data.writeUInt32LE(faces.length, 80);
  let cursor = 84;
  for (const face of faces) {
    const [a, b, c] = face.map(p => p.map(Math.fround));
    const [x, y, z] = b.map((v, i) => v - a[i]), [u, v, w] = c.map((value, i) => value - a[i]);
    const normal = [y * w - z * v, z * u - x * w, x * v - y * u], area = Math.hypot(...normal);
    if (!area || (a[2] === b[2] && a[2] === c[2] && (a[2] > 0 ? normal[2] <= 0 : normal[2] >= 0)))
      throw new Error("CAD_DIMENSIONS_INVALID");
    for (const number of [...normal.map(component => component / area), ...a, ...b, ...c]) {
      data.writeFloatLE(number, cursor);
      cursor += 4;
    }
    cursor += 2;
  }
  return data;
}

function drawing({ title, width, depth, height, shape, holes }, centers) {
  const scale = Math.min(600 / width, 320 / depth), w = width * scale, d = depth * scale;
  const escape = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const plan = shape === "plate" ? '<rect width="' + w + '" height="' + d + '"/>' :
    '<circle cx="' + w / 2 + '" cy="' + d / 2 + '" r="' + w / 2 + '"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 600" font-family="system-ui, sans-serif" fill="#183858">
  <title>${escape(title)} — dimensioned plan</title><rect width="820" height="600" fill="#f5f9fd"/>
  <text x="42" y="46" font-size="14" letter-spacing="2">STUDIO  /  TOP VIEW  +  DIMENSIONS IN MM</text>
  <text x="42" y="87" font-size="26" font-weight="bold" ${title.length > 36 ? 'textLength="725" lengthAdjust="spacingAndGlyphs"' : ""}>${escape(title)}</text>
  <g transform="translate(${410 - w / 2} ${302 - d / 2})" fill="#d6ebe8" stroke="#185859" stroke-width="1.7">
  ${plan}
  ${holes ? centers.map(([x, y]) => `<circle cx="${x * scale}" cy="${y * scale}" r="${holes.diameter * scale / 2}" fill="#fff"/>`).join("") : ""}
  </g>
  <path d="M42 501H778" stroke="#a5bfce"/>
  <text x="42" y="539" font-size="21">${width} × ${depth} × ${height} mm</text>
  <text x="42" y="570" font-size="16">${holes ? centers.length + " × Ø" + holes.diameter + " mm through · " + (holes.columns ?? 1) + " columns × " + (holes.rows ?? 1) + " rows" : "Solid"} · Check slicer units and fit before printing.</text></svg>`;
}

export function renderCad(args) {
  validateInput(cadTool.inputSchema, args);
  const { faces, centers } = mesh(args);
  return { title: args.title, files: { "model.stl": encode(faces), "drawing.svg": drawing(args, centers) },
    summary: faces.length + " triangles, " + args.width + " × " + args.depth + " × " + args.height + " mm" };
}
