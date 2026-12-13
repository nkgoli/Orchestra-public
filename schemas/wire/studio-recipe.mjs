/** One closed, inert recipe per sealed Studio folder. Review uses only data, never the accompanying documents. */
import valid from "./studio-recipe.v1.validator.mjs";

// Exports contain indented JSON. The renderer separately limits compact input to 112 KiB.
export const STUDIO_RECIPE_BYTES = 256 * 1024;

/** Return the primary review path only for a known export filename in one Studio folder. */
export function studioRecipeForFile(path) {
  if (typeof path !== "string") return undefined;
  const match = /^(studio\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/)(?:recipe\.json|index\.html|drawing\.svg|model\.stl|(?:document|lesson|presentation|dashboard)\.pdf)$/u.exec(path);
  return match && match[0] === path ? match[1] + "recipe.json" : undefined;
}

/** Ordinary Task JSON and non-recipe files never become reviewable this way. */
export function isStudioRecipePath(path) {
  return typeof path === "string" && studioRecipeForFile(path) === path;
}

function invalid() {
  throw new Error("STUDIO_RECIPE_INVALID");
}

function distinct(values) {
  if (new Set(values.map(value => value.trim().normalize("NFC"))).size !== values.length) invalid();
}

// The MCP enforces nonblank plain text separately from its field schemas.
// Validate after structural checks bound the depth and number of values.
function checkText(value, forbidden) {
  if (typeof value === "string") {
    if (!value.trim() || forbidden.test(value)) invalid();
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) checkText(entry, forbidden);
  }
}

/** Validate the same schema advertised by each local creation tool plus its cross-field constraints. */
export function parseStudioRecipe(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > STUDIO_RECIPE_BYTES) invalid();
  let recipe;
  try {
    recipe = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { invalid(); }
  if (!valid(recipe)) invalid();
  const { tool, arguments: args } = recipe;
  if (new TextEncoder().encode(JSON.stringify(args)).length > 112 * 1024) invalid();

  checkText(args, tool === "workflow_create" || tool === "cad_create"
    ? /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u
    : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}\u202a-\u202e\u2066-\u2069]/u);
  if (tool === "lesson_create") {
    for (const q of args.questions) {
      distinct(q.options);
      if (q.answer >= q.options.length) invalid();
    }
  } else if (tool === "dashboard_create") {
    distinct(args.labels);
    distinct(args.series.map(s => s.name));
    if (args.series.some(s => s.values.length !== args.labels.length)) invalid();
  } else if (tool === "cad_create") {
    const { width, depth, shape, holes } = args;
    const columns = holes?.columns ?? 1, rows = holes?.rows ?? 1;
    if ((shape === "cylinder" && (width !== depth || rows * columns !== 1)) ||
        (holes && Math.min(width / columns, depth / rows) < holes.diameter + 2)) invalid();
  }
  return recipe;
}

/** Expected siblings in the same immutable manifest. They are never executed or implicitly approved. */
export function studioFiles(recipe) {
  if (recipe.tool === "cad_create") return ["model.stl", "drawing.svg"];
  return recipe.arguments.pdf ? ["index.html", recipe.tool.slice(0, -7) + ".pdf"] : ["index.html"];
}