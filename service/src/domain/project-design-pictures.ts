/**
 * ADR-488: picture slots. In an HTML design, an element marked `data-picture="<id>"` stands for a picture: its `aria-label` (an
 * img's `alt`) says what the picture shows and `data-ratio` gives its shape, one of the ratios `generate_image` draws. Filling a
 * slot puts one of the project's own pictures first inside it as `<img data-picture-fill>`, or makes it an img slot's own `src`; the
 * served stylesheet then draws that picture over the slot's box. ADR-489: a slot may be drawn artwork. A drawing marked `role="img"`
 * keeps its box and hides its parts behind the picture; an svg drawing is replaced by an img of the picture that keeps its
 * classes. Pure functions over a screen's canonical markup, in which the
 * scanner writes every start tag as `<name attribute="value">` with `&`, `"`, `<` and `>` escaped in values and words.
 * Orchestra places the pictures an agent names; it never makes or picks one.
 */
import { ProjectDesignError, isProjectDesignPicture } from "./project-design.js";
import { projectDesignElementHoldsPicture } from "./project-design-html.js";

/** The shapes `generate_image` draws, which a slot's `data-ratio` names. */
export const PROJECT_DESIGN_PICTURE_RATIOS = ["1:1", "4:3", "3:4", "16:9", "9:16"] as const;
export type ProjectDesignPictureRatio = typeof PROJECT_DESIGN_PICTURE_RATIOS[number];

/** One picture slot of a screen: its id, what it shows, its shape and the picture filling it, when one does. */
export interface ProjectDesignPictureSlot {
  readonly slot: string;
  readonly label?: string;
  readonly ratio?: ProjectDesignPictureRatio;
  readonly picture?: string;
}

/** One picture an agent puts into a slot: the project picture and, when the slot's label does not say it, its alternative text. */
export interface ProjectDesignPictureFill {
  readonly slot: string;
  readonly picture: string;
  readonly alt?: string;
}

/** How many slots one call fills, how long a label or alternative text is, and how many slot ids a refusal names. */
export const PROJECT_DESIGN_PICTURE_LIMITS = { fills: 40, alt: 300, named: 40 } as const;

const SLOT = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const START_TAG = /<([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"'>/=]+(?:="[^"]*")?)*)\s*\/?>/gu;
const ATTRIBUTE = /\s+([^\s"'>/=]+)(?:="([^"]*)")?/gu;
// The tag that follows a slot's start tag, when it is the picture filling the slot.
const NEXT_IMG = /^(\s*)<img((?:\s+[^\s"'>/=]+(?:="[^"]*")?)*)\s*\/?>/u;

/** A canonical start tag's attributes by name, in order, their values decoded; a value-less attribute maps to undefined. */
function attributesOf(written: string): Map<string, string | undefined> {
  const attributes = new Map<string, string | undefined>();
  for (const match of written.matchAll(ATTRIBUTE)) attributes.set(match[1]!.toLowerCase(), match[2] === undefined ? undefined : decode(match[2]));
  return attributes;
}

/** A canonical attribute value as written, decoded. */
function decode(value: string): string {
  return value.replace(/&(quot|lt|gt|amp);/gu, (_written, name: string) => ({ quot: "\"", lt: "<", gt: ">", amp: "&" })[name]!);
}

/** A value as canonical markup writes it between double quotes. */
function encode(value: string): string {
  return value.replace(/[&"<>]/gu, (character) => ({ "&": "&amp;", "\"": "&quot;", "<": "&lt;", ">": "&gt;" })[character]!);
}

/** A slot's description: its aria-label, an img's alt, or its title; blank text describes nothing. */
function labelOf(element: string, attributes: ReadonlyMap<string, string | undefined>): string | undefined {
  const label = (attributes.get("aria-label") ?? (element === "img" ? attributes.get("alt") : undefined) ?? attributes.get("title") ?? "").trim();
  return label === "" ? undefined : label;
}

/** The start tags of a screen's slots, in the order the markup holds them. */
function slotTags(html: string): { readonly index: number; readonly written: string; readonly element: string; readonly slot: string;
  readonly attributes: Map<string, string | undefined> }[] {
  return [...html.matchAll(START_TAG)].flatMap((match) => {
    const attributes = attributesOf(match[2] ?? "");
    const slot = attributes.get("data-picture");
    return slot === undefined || !SLOT.test(slot) ? []
      : [{ index: match.index!, written: match[0], element: match[1]!.toLowerCase(), slot, attributes }];
  });
}

/** ADR-489: what an svg drawing filled by its picture keeps as an img: its id, classes, style, title and data attributes. */
const DRAWING_KEPT: ReadonlySet<string> = new Set(["id", "class", "style", "title", "lang", "dir", "hidden"]);

/** ADR-489: where an svg drawing that starts before `from` ends: just after its own `</svg>`, nested drawings counted. */
function drawingEnd(html: string, from: number): number | undefined {
  const tags = /<svg[\s>]|<\/svg>/gu;
  tags.lastIndex = from;
  let depth = 1;
  for (let match = tags.exec(html); match !== null; match = tags.exec(html)) {
    depth += match[0] === "</svg>" ? -1 : 1;
    if (depth === 0) return match.index + match[0].length;
  }
  return undefined;
}

/** ADR-489: the shape an svg drawing drew in, from its viewBox or else its width and height, which its picture keeps as an aspect ratio. */
function drawingShape(attributes: ReadonlyMap<string, string | undefined>): string | undefined {
  const box = (attributes.get("viewbox") ?? "").trim().split(/[\s,]+/u);
  const [width, height] = (box.length === 4 ? [box[2], box[3]] : [attributes.get("width"), attributes.get("height")])
    .map((value) => Number(Number(value).toFixed(3)));
  return width! >= 0.001 && height! >= 0.001 && width! < 100_000 && height! < 100_000 ? `aspect-ratio: ${width} / ${height}` : undefined;
}

/** A start tag written from its attributes, in canonical form. */
function startTag(element: string, attributes: Iterable<readonly [string, string | undefined]>): string {
  return `<${element}${[...attributes].map(([name, value]) => value === undefined ? ` ${name}` : ` ${name}="${encode(value)}"`).join("")}>`;
}

/** The picture filling a slot that holds it: the src of the `<img data-picture-fill>` right after the slot's start tag. */
function filledPicture(html: string, after: number): string | undefined {
  const next = NEXT_IMG.exec(html.slice(after, after + 8_192));
  if (next === null) return undefined;
  const attributes = attributesOf(next[2] ?? "");
  return attributes.has("data-picture-fill") ? attributes.get("src") : undefined;
}

/** A screen's picture slots, in order: each slot's id, what it shows, its shape and the picture filling it, if any. */
export function projectDesignPictureSlots(html: string): ProjectDesignPictureSlot[] {
  return slotTags(html).map(({ index, written, element, slot, attributes }) => {
    const label = labelOf(element, attributes);
    const ratio = attributes.get("data-ratio");
    const picture = element === "img" ? attributes.get("src") : filledPicture(html, index + written.length);
    return { slot, ...(label === undefined ? {} : { label }),
      ...((PROJECT_DESIGN_PICTURE_RATIOS as readonly string[]).includes(ratio ?? "") ? { ratio: ratio as ProjectDesignPictureRatio } : {}),
      ...(picture === undefined || picture === "" ? {} : { picture }) };
  });
}

/** Reads the pictures a call puts into slots: each slot once, with one of the project's own pictures. */
export function parseProjectDesignPictureFills(value: unknown, at = "pictures"): readonly ProjectDesignPictureFill[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROJECT_DESIGN_PICTURE_LIMITS.fills) {
    throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${at}: a list of 1 to ${PROJECT_DESIGN_PICTURE_LIMITS.fills} pictures, each { slot, picture }`);
  }
  const seen = new Set<string>();
  return value.map((entry: unknown, index): ProjectDesignPictureFill => {
    const place = `${at}[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)
      || Object.keys(entry).some((key) => !["slot", "picture", "alt"].includes(key))) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}: { slot, picture } and, if wanted, alt`);
    }
    const { slot, picture, alt } = entry as Record<string, unknown>;
    if (typeof slot !== "string" || !SLOT.test(slot)) throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.slot: a slot's id, as its data-picture names it`);
    if (seen.has(slot)) throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.slot: each slot once in a call`);
    seen.add(slot);
    if (typeof picture !== "string" || !isProjectDesignPicture(picture)) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID",
        `${place}.picture: one of the project's own pictures, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP`);
    }
    if (alt !== undefined && (typeof alt !== "string" || alt.length > PROJECT_DESIGN_PICTURE_LIMITS.alt || /[\u0000-\u001f\u007f]/u.test(alt))) {
      throw new ProjectDesignError("DESIGN_EDIT_INVALID", `${place}.alt: what the picture shows, in at most ${PROJECT_DESIGN_PICTURE_LIMITS.alt} characters`);
    }
    return { slot, picture, ...(alt === undefined ? {} : { alt }) };
  });
}

/**
 * Puts each picture into its slot of one screen's canonical markup, in order. A slot that holds content gets the picture first
 * inside it as `<img data-picture-fill>`, replacing one already there; an img slot takes it as its own src; ADR-489: an svg drawing
 * becomes an img slot of it. The alternative text is the one given, else the slot's label; one given also renames a slot that is
 * itself a picture (`role="img"`). The caller scans the result as it scans any screen.
 */
export function fillProjectDesignPictureSlots(html: string, fills: readonly ProjectDesignPictureFill[], screen: string): string {
  let markup = html;
  fills.forEach((fill, index) => {
    const at = `pictures[${index}].slot`;
    const tags = slotTags(markup);
    const found = tags.filter(({ slot }) => slot === fill.slot);
    if (found.length === 0) {
      const named = [...new Set(tags.map(({ slot }) => slot))];
      throw new ProjectDesignError("DESIGN_PICTURE_SLOT_NOT_FOUND", named.length === 0
        ? `${at}: screen ${screen} has no picture slots; mark one with data-picture="<id>" on the element the picture fills`
        : `${at}: screen ${screen} has no slot ${fill.slot}; its slots are ${named.slice(0, PROJECT_DESIGN_PICTURE_LIMITS.named).join(", ")}`
          + `${named.length > PROJECT_DESIGN_PICTURE_LIMITS.named ? " and more" : ""}`);
    }
    if (found.length > 1) {
      throw new ProjectDesignError("DESIGN_PICTURE_SLOT_AMBIGUOUS", `${at}: ${found.length} elements of screen ${screen} are slot ${fill.slot}; each slot's id is unique`);
    }
    const tag = found[0]!;
    const alt = fill.alt ?? labelOf(tag.element, tag.attributes) ?? "";
    if (tag.element === "img") {
      const kept = [...tag.attributes].filter(([name]) => name !== "src" && name !== "alt");
      markup = `${markup.slice(0, tag.index)}${startTag("img", [...kept, ["src", fill.picture], ["alt", alt]])}${markup.slice(tag.index + tag.written.length)}`;
      return;
    }
    if (tag.element === "svg") {
      // ADR-489: a drawing gives way to its picture. The svg becomes an img of it in the same place, with the drawing's classes, so the
      // rules that sized the drawing size the picture; nothing of the drawing stays, and the design's earlier revisions keep it.
      const end = drawingEnd(markup, tag.index + tag.written.length);
      if (end === undefined) throw new ProjectDesignError("DESIGN_PICTURE_SLOT_INVALID", `${at}: slot ${fill.slot} is an svg drawing that never ends`);
      const kept = [...tag.attributes].filter(([name, value]) => ((DRAWING_KEPT.has(name) || name.startsWith("data-")) && name !== "data-icon")
        || ((name === "width" || name === "height") && /^\d{1,5}$/u.test(value ?? "")));
      // The picture keeps the drawing's shape, so the screen lays out as it did whatever shape the picture is; a style that sets one wins.
      const shape = drawingShape(tag.attributes);
      const style = kept.find(([name]) => name === "style")?.[1] ?? "";
      const merged = [style.trim().replace(/;\s*$/u, ""), shape].filter((part) => part !== undefined && part !== "").join("; ");
      const styled: (readonly [string, string | undefined])[] = shape === undefined || /aspect-ratio/iu.test(style) ? kept
        : kept.some(([name]) => name === "style") ? kept.map(([name, value]) => [name, name === "style" ? merged : value] as const)
          : [...kept, ["style", merged] as const];
      markup = `${markup.slice(0, tag.index)}${startTag("img", [...styled, ["src", fill.picture], ["alt", alt]])}${markup.slice(end)}`;
      return;
    }
    if (!projectDesignElementHoldsPicture(tag.element)) {
      throw new ProjectDesignError("DESIGN_PICTURE_SLOT_INVALID",
        `${at}: slot ${fill.slot} is a <${tag.element}>, which cannot hold a picture; mark an element that holds content, an img or an svg drawing`);
    }
    // ADR-489: a slot that is itself a picture (role="img") is named by its aria-label, so a picture described anew renames it.
    const attributes = new Map(tag.attributes);
    const renamed = fill.alt !== undefined && attributes.get("role") === "img";
    if (renamed) attributes.set("aria-label", fill.alt);
    const opening = renamed ? startTag(tag.element, attributes) : tag.written;
    const after = tag.index + tag.written.length;
    const picture = `<img src="${encode(fill.picture)}" alt="${encode(alt)}" data-picture-fill>`;
    const next = NEXT_IMG.exec(markup.slice(after, after + 8_192));
    const replaces = next !== null && attributesOf(next[2] ?? "").has("data-picture-fill");
    const lead = replaces ? next[1]! : "";
    const end = replaces ? after + next[0].length : after;
    markup = `${markup.slice(0, tag.index)}${opening}${lead}${picture}${markup.slice(end)}`;
  });
  return markup;
}

/** The ratio among the slot shapes nearest a width and height, or undefined for a strip, such as a logo, that none draws well. */
export function nearestProjectDesignPictureRatio(width: number, height: number): ProjectDesignPictureRatio | undefined {
  if (!(width > 0) || !(height > 0)) return undefined;
  const ratio = width / height;
  if (ratio > 2.2 || ratio < 1 / 2.2) return undefined;
  const shapes: readonly (readonly [ProjectDesignPictureRatio, number])[] = [["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9], ["9:16", 9 / 16]];
  return shapes.reduce((best, shape) => Math.abs(Math.log(ratio / shape[1])) < Math.abs(Math.log(ratio / best[1])) ? shape : best)[0];
}
