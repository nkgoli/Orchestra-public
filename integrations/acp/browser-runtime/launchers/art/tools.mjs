/** Public 2D recipe contract. The same closed schema protects edits and the saved editable source. */
import { createSession, sessionTools } from "../creation-session.mjs";
import { LocalAIError } from "./comfy.mjs";
import { normalizeArt } from "./svg.mjs";

const integer = (minimum, maximum) => ({ type: "integer", minimum, maximum });
const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const text = maxLength => ({ type: "string", minLength: 1, maxLength });
const list = (items, minItems, maxItems) => ({ type: "array", items, minItems, maxItems });
const record = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });
const color = { ...text(7), pattern: "^#[a-fA-F0-9]{6}$" };
const coord = number(-16384, 16384);
const dimension = number(0.01, 16384);
const layer = record({
  id: { ...text(48), pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$", description: "Unique layer identifier. Keep it across edits." },
  shape: { type: "string", enum: ["rect", "ellipse", "polygon", "path", "text", "pixels"] },
  frame: { ...integer(1, 64), description: "One-based sprite frame. Omit to draw on every frame." },
  x: coord, y: coord, width: dimension, height: dimension,
  radius: { ...number(0, 8192), description: "Corner radius for a rect." },
  fill: { ...text(7), description: "#RRGGBB, none, or a single hex digit indexing palette. Default black." },
  fillEnd: { ...color, description: "Optional lower color for a top-to-bottom gradient." },
  stroke: color, strokeWidth: number(0.01, 1024), opacity: number(0, 1),
  rotate: { ...number(-360, 360), description: "Clockwise degrees around x,y." },
  points: { ...list(list(coord, 2, 2), 3, 256), description: "Polygon vertices [[x,y],…], relative to x,y." },
  d: { ...text(4096), description: "SVG path data relative to x,y. Supports M L H V C S Q T Z (or lowercase), decimal coordinates." },
  text: text(200), fontSize: number(1, 1024),
  font: { type: "string", enum: ["serif", "sans-serif", "monospace"] },
  rows: { ...list(text(128), 1, 128), description: "Equal-width pixel rows. Hex digits 0–F index the palette. Dot is transparent." },
  pixelSize: { ...integer(1, 128), description: "Size of one pixel in rows. Default 1." },
}, ["shape"]);
const size = { width: integer(1, 4096), height: integer(1, 4096) };
const properties = {
  title: text(80),
  width: { ...integer(1, 4096), description: "Width in pixels per frame." },
  height: { ...integer(1, 4096), description: "Height in pixels per frame." },
  frames: { ...integer(1, 64), description: "Number of frames on a sprite sheet. Default 1." },
  columns: { ...integer(1, 64), description: "Frames per row. Defaults to frames. Sheet limit 4096 per axis, 8 megapixels." },
  crop: { ...record({ x: integer(0, 4095), y: integer(0, 4095), ...size }, ["width", "height"]),
    description: "Visible rectangle per frame in original pixels. Defaults to full frame. Origin defaults to 0,0." },
  resize: { ...record(size), description: "Final pixels per frame after cropping. Stretches to the exact dimensions. Defaults to crop size." },
  filters: { ...record({ brightness: number(0, 2), contrast: number(0, 2), saturation: number(0, 1) }, []),
    description: "Color adjustments. Each defaults to 1. Set saturation to 0 for grayscale or use {} to reset." },
  background: { ...text(7), description: "Canvas #RRGGBB or none for transparent (default)." },
  palette: { ...list(color, 1, 16), description: "Reusable swatches. Change palette to recolor all layers that index it." },
  ai: { ...record({ prompt: text(400), seed: integer(0, 4294967295) }),
    description: "Only if the person requested local AI art and enabled it separately. One 1024 × 1024 SDXL background. Plain visual words only. Prompt and seed stay in art.json and local ComfyUI history. Preview before export. No model downloads or paid fallback." },
  layers: { ...list(layer, 0, 256), description: "Back to front. At least one layer unless ai is present. Limit 112 KiB per saved recipe, 4096 layer instances and 131072 pixel cells across all frames. rect needs width,height at x,y. ellipse needs width,height centered on x,y. polygon needs points, path needs d, pixels needs rows and palette, text needs text at x,y baseline. Coordinates default to zero." },
};
const artId = text(36), revision = integer(1, Number.MAX_SAFE_INTEGER);
const ref = record({ artId, revision });
const tool = (operation, description, inputSchema) => ({
  name: "art_" + operation, description, inputSchema,
  annotations: { readOnlyHint: operation === "get", destructiveHint: false, openWorldHint: false },
});

export const artTools = [
  tool("create", "Draft a local layered icon, illustration, pixel art or game sprite sheet. Supply an original recipe or reopen the contents of art.json. Use the returned artId and revision with art_preview. Rendering needs a local Task with artifactPolicy projectOutput.",
    record(properties, ["title", "width", "height", "layers"])),
  tool("get", "Omit artId to list drafts and recent jobs. Supply it to retrieve the current revision and recipe, including palette and IDs. Sessions end with the Task runtime.", record({ artId }, [])),
  tool("update", "Change a draft at its current revision. Only include changed fields. Replace the full layers array for drawing edits. Keep layer IDs and unchanged details. Older exports remain intact.",
    record({ artId, revision, changes: { ...record(properties, []), minProperties: 1 } })),
  tool("preview", "Render a local preview on a checkerboard for transparency. Inspect the image returned by art_status before exporting. Preview writes nothing to Output. For ai it submits a local job. ComfyUI may finish after cancellation. Never retry uncertain generation.", ref),
  tool("export", "Export art.png for visual review, editable art.svg and reusable art.json using local tools only. Poll art_status and cite all three files together.", ref),
  ...sessionTools("art"),
];

const renderLocal = async (...args) => (await import("./render.mjs")).renderArt(...args);

/** Bind one editable session to this launcher's Task grant. The renderer loads at first use. */
export function createArtTools(options, render = renderLocal) {
  return createSession({ kind: "art", tools: artTools, options, normalize: normalizeArt, render,
    errorFor: error => error instanceof LocalAIError ? { code: error.code, message: error.hint } : undefined });
}
