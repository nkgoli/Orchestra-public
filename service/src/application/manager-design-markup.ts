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

/** A part is either a literal fragment or one literal slot filled once per supplied value, in order. */
function readParts(input: unknown): Map<string, string> {
  const parts = new Map<string, string>();
  if (input === undefined) return parts;
  if (!Array.isArray(input) || !input.length || input.length > PROJECT_DESIGN_LIMITS.components) {
    invalid(`htmlParts: supply 1 to ${PROJECT_DESIGN_LIMITS.components} parts.`);
  }
  for (const entry of input) {
    const part = managerToolObject(entry);
    const { id, html, values } = part;
    if (Object.keys(part).some(key => !["id", "html", "values"].includes(key)) ||
        typeof id !== "string" || !PART_ID.test(id) || ["shared", "value"].includes(id) || parts.has(id)) {
      invalid("htmlParts: use {id, html, values?} with a unique lower-case id other than shared or value.");
    }
    if (typeof html !== "string" || !html.trim()) invalid("htmlParts: give each part nonempty markup.");
    checkLength(html.length);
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
    if (document.screens.some(screen => screen.html && /\{\{(?:part:|shared\}\}|value\}\})/u.test(screen.html))) {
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
