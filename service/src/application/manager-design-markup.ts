/**
 * Manager-only shorthand for literal, authored HTML and SVG. Expand each detail once, then the common
 * scene, then each independent screen. No code, expressions or recursive substitutions are evaluated.
 * Only a fully scanned document reaches the normal revision and review paths.
 */
import { PROJECT_DESIGN_HTML_LIMITS, PROJECT_DESIGN_LIMITS, ProjectDesignError, parseProjectDesignDocument } from "../domain/index.js";
import { managerToolObject } from "./manager-mcp-commands.js";

const VALUE = "{{value}}";
const PART_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
// Keep substitutions to labels, colors, coordinates and transforms. Quotes, tags and entities are excluded.
const PART_VALUE = /^[\p{L}\p{M}\p{N} .,+%()#_-]{1,256}$/u;

function invalid(detail: string): never {
  throw new ProjectDesignError("DESIGN_HTML_INVALID", detail);
}

function checkLength(length: number): void {
  if (length > PROJECT_DESIGN_HTML_LIMITS.html) invalid("The expanded markup exceeds 96 KiB for one screen.");
}

/** A row describes one copy of a fragment. Slots are positional literals, never expressions.
 * Check the size before appending each substitution, including repeated uses of a column. */
function expandRows(html: string, rows: unknown): string {
  if (!Array.isArray(rows) || !rows.length || rows.length > 128) invalid("htmlParts: supply 1 to 128 rows.");
  const pieces = html.split(/\{\{([0-7])\}\}/gu);
  const columns = new Set(pieces.filter((_, index) => index % 2 === 1).map(Number));
  if (!columns.size || Math.max(...columns) !== columns.size - 1 ||
      pieces.some(piece => piece.includes("{{") || piece.includes("}}"))) {
    invalid("htmlParts: use consecutive slots {{0}} through at most {{7}} with rows.");
  }
  let output = "";
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columns.size) invalid("htmlParts: supply one cell per numbered slot in each row.");
    const cells = row.map((cell: unknown) => {
      if (typeof cell === "number" && Number.isFinite(cell)) return String(cell);
      if (typeof cell !== "string" || !PART_VALUE.test(cell) || !cell.trim()) {
        invalid("htmlParts: each cell must be a number or a plain label, color, path or transform of 1 to 256 characters.");
      }
      return cell;
    });
    for (const [index, piece] of pieces.entries()) {
      const text = index % 2 ? cells[Number(piece)]! : piece;
      checkLength(output.length + text.length);
      output += text;
    }
  }
  return output;
}

/** A part is a literal fragment, one slot repeated for each value, or a fragment repeated for each row. */
function readParts(input: unknown): Map<string, string> {
  const parts = new Map<string, string>();
  if (input === undefined) return parts;
  if (!Array.isArray(input) || !input.length || input.length > PROJECT_DESIGN_LIMITS.components) {
    invalid(`htmlParts: supply 1 to ${PROJECT_DESIGN_LIMITS.components} parts.`);
  }
  for (const entry of input) {
    const part = managerToolObject(entry);
    const { id, html, values, rows } = part;
    if (Object.keys(part).some(key => !["id", "html", "values", "rows"].includes(key)) ||
        typeof id !== "string" || !PART_ID.test(id) || ["shared", "value"].includes(id) || parts.has(id)) {
      invalid("htmlParts: use {id, html, values? or rows?} with a unique lower-case id other than shared or value.");
    }
    if (typeof html !== "string" || !html.trim()) invalid("htmlParts: give each part nonempty markup.");
    checkLength(html.length);
    if (rows !== undefined) {
      if (values !== undefined) invalid("htmlParts: choose either rows or values per part.");
      parts.set(id, expandRows(html, rows));
      continue;
    }
    const chunks = html.split(VALUE);
    if (chunks.some(chunk => chunk.includes("{{") || chunk.includes("}}"))) invalid("htmlParts cannot contain other slots.");
    if (values === undefined) {
      if (chunks.length !== 1) invalid("htmlParts: provide values to fill {{value}}.");
      parts.set(id, html);
      continue;
    }
    if (chunks.length !== 2 || !Array.isArray(values) || !values.length || values.length > 128) {
      invalid("htmlParts: include exactly one {{value}} with 1 to 128 values.");
    }
    let length = 0;
    const repeated = values.map((value: unknown) => {
      if (typeof value !== "string" || !PART_VALUE.test(value) || !value.trim()) {
        invalid("htmlParts.values: use plain labels, colors, numbers or transforms of 1 to 256 characters.");
      }
      length += html.length - VALUE.length + value.length;
      checkLength(length);
      return chunks.join(value);
    });
    parts.set(id, repeated.join(""));
  }
  return parts;
}

/** Limit expansion before inserting each copy. The scanner separately bounds the canonical document. */
export function parseManagerDesign(input: unknown, sharedHtml: unknown, htmlParts: unknown) {
  if (sharedHtml === undefined && htmlParts === undefined) {
    const document = parseProjectDesignDocument(input);
    if (document.screens.some(screen => screen.html && /\{\{(?:part:|(?:shared|value|\d+)\}\})/u.test(screen.html))) {
      invalid("Provide htmlParts or sharedHtml to fill the design's markup slots.");
    }
    return document;
  }
  const design = managerToolObject(input);
  if (design.format !== "html" || !Array.isArray(design.screens) || design.screens.length > PROJECT_DESIGN_LIMITS.screens) {
    invalid("sharedHtml and htmlParts require an HTML design.");
  }
  const parts = readParts(htmlParts);
  const used = new Set<string>();
  let sharedUses = 0;
  function expand(html: string, scene?: string): string {
    let length = html.length;
    checkLength(length);
    let hasScene = false;
    const expanded = html.replace(/\{\{(?:shared|part:([a-z0-9-]+))\}\}/gu, (marker: string, id?: string) => {
      const replacement = id === undefined ? scene : parts.get(id);
      if (replacement === undefined) invalid("Unknown or nested slot. Supply each named part and use {{shared}} only in screens.");
      if (id === undefined) {
        if (hasScene) invalid("Use {{shared}} at most once per screen.");
        hasScene = true;
        sharedUses++;
      } else used.add(id);
      length += replacement.length - marker.length;
      checkLength(length);
      return replacement;
    });
    if (expanded.includes("{{") || expanded.includes("}}")) invalid("An HTML slot was left unfilled.");
    return expanded;
  }
  if (sharedHtml !== undefined && (typeof sharedHtml !== "string" || !sharedHtml.trim())) invalid("sharedHtml requires nonempty markup.");
  const scene = sharedHtml === undefined ? undefined : expand(sharedHtml);
  const encoder = new TextEncoder();
  let bytes = encoder.encode(JSON.stringify({ ...design, screens: [] })).length;
  const screens = design.screens.map((value, index) => {
    const screen = managerToolObject(value);
    const result = typeof screen.html === "string" ? { ...screen, html: expand(screen.html, scene) } : screen;
    bytes += encoder.encode(JSON.stringify(result)).length + (index ? 1 : 0);
    if (bytes > PROJECT_DESIGN_HTML_LIMITS.bytes) throw new ProjectDesignError("DESIGN_TOO_LARGE", "The expanded design exceeds 512 KiB.");
    return result;
  });
  if (scene !== undefined && sharedUses < 2) invalid("Use {{shared}} in at least two screens or omit sharedHtml.");
  if (used.size !== parts.size) invalid("Reference every supplied htmlParts entry with {{part:id}}.");
  return parseProjectDesignDocument({ ...design, screens });
}
