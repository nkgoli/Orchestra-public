/**
 * ADR-404: HTML designs. A screen's markup and a design's stylesheet are read by a strict scanner that admits a fixed set of
 * elements, attributes, addresses and style rules, and are written back in a canonical form the scanner serializes itself, so
 * what the design view listener serves is exactly what was checked. Scripts, frames, forms, comments, web addresses and remote
 * styles never pass. The scanner is defense in depth: the listener serves these documents under a policy with no scripts or
 * network, and the app shows them only in a view without its powers. Pure functions; callers name where a refusal is, and a
 * refusal names the place and what it allows, never the value written there.
 */
import type { ProjectDesignFont, ProjectDesignTokens } from "./project-design.js";
import { isProjectDesignIcon } from "./project-design-icons.js";

/** How large a design's stylesheet, a screen's markup, a whole HTML design and one attribute may be, and how much an outline names. */
export const PROJECT_DESIGN_HTML_LIMITS = { css: 131_072, html: 98_304, bytes: 524_288, value: 4_096, headings: 6, heading: 80 } as const;

/** A refused stylesheet or markup: the stable code and where it went wrong, with what that place allows. */
export class ProjectDesignHtmlError extends Error {
  override readonly name = "ProjectDesignHtmlError";

  /** Carries DESIGN_HTML_INVALID or DESIGN_CSS_INVALID and a content-free repair hint. */
  constructor(readonly code: "DESIGN_HTML_INVALID" | "DESIGN_CSS_INVALID", readonly detail: string) {
    super(code);
  }
}

/** Whether a value names one of the project's own pictures, as `input:<sha256>` or `deliverable:<task>/<path>`. */
export type ProjectDesignPictureTest = (value: string) => boolean;

/**
 * Serve-time addresses: where a link to a screen and a picture go once a grant serves the design; one it cannot serve is left out.
 * ADR-479: `icon` gives the drawing a served screen writes inside each <svg data-icon>.
 */
export interface ProjectDesignHtmlRewrite {
  readonly link: (screenId: string) => string | undefined;
  readonly picture: (reference: string) => string | undefined;
  readonly icon?: (name: string) => string | undefined;
}

/** What a screen's markup holds besides its canonical form: its pictures, the screens it links to and its first headings. */
export interface ProjectDesignHtmlScan {
  readonly html: string;
  readonly pictures: readonly string[];
  readonly links: readonly string[];
  readonly headings: readonly string[];
}

const VOID_ELEMENTS: ReadonlySet<string> = new Set(["br", "hr", "img", "input", "wbr", "col"]);

/** The HTML elements a design may use: layout, text, lists, tables, form controls outside forms, and images. */
const HTML_ELEMENTS: ReadonlySet<string> = new Set([
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote", "br", "button", "caption", "cite", "code", "col", "colgroup", "data",
  "dd", "del", "details", "dfn", "dialog", "div", "dl", "dt", "em", "fieldset", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
  "header", "hgroup", "hr", "i", "img", "input", "ins", "kbd", "label", "legend", "li", "main", "mark", "menu", "meter", "nav", "ol", "optgroup",
  "option", "output", "p", "pre", "progress", "q", "rp", "rt", "ruby", "s", "samp", "search", "section", "select", "small", "span", "strong", "sub",
  "summary", "sup", "table", "tbody", "td", "textarea", "tfoot", "th", "thead", "time", "tr", "u", "ul", "var", "wbr",
]);

/** ADR-488: elements a picture cannot sit first inside, beyond void elements: form controls, and table and list structure. */
const NO_PICTURE_INSIDE: ReadonlySet<string> = new Set(["select", "option", "optgroup", "textarea", "table", "thead", "tbody", "tfoot", "tr",
  "colgroup", "ul", "ol", "menu", "dl", "hgroup", "ruby", "rp", "rt"]);

/** ADR-488: whether a picture slot on this HTML element can hold its picture first inside it, as `<img data-picture-fill>`. */
export function projectDesignElementHoldsPicture(element: string): boolean {
  return HTML_ELEMENTS.has(element) && !VOID_ELEMENTS.has(element) && !NO_PICTURE_INSIDE.has(element);
}

/** The drawing elements of inline SVG, by lowercase name, each with its canonical case. */
const SVG_ELEMENTS: ReadonlyMap<string, string> = new Map(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs",
  "linearGradient", "radialGradient", "stop", "clipPath", "mask", "pattern", "symbol", "use", "title", "desc", "text", "tspan"]
  .map((name) => [name.toLowerCase(), name] as const));

/** Elements named so a refusal can say plainly why they never pass. */
const REFUSED_ELEMENTS: Readonly<Record<string, string>> = {
  script: "scripts do not run in designs", noscript: "scripts do not run in designs", style: "styles go in the design's css or a style attribute",
  link: "styles go in the design's css", meta: "a screen's markup is its body", base: "a screen's markup is its body",
  head: "a screen's markup is its body", body: "a screen's markup is its body", html: "a screen's markup is its body",
  title: "a screen's markup is its body; title is an SVG title only inside svg", iframe: "designs hold no frames", frame: "designs hold no frames",
  frameset: "designs hold no frames", object: "designs hold no embedded objects", embed: "designs hold no embedded objects",
  form: "use inputs and buttons without a form", template: "designs hold no templates", canvas: "a canvas needs a script",
  video: "designs hold no media", audio: "designs hold no media", source: "designs hold no media", track: "designs hold no media",
  picture: "use img with one of the project's pictures", image: "use img with one of the project's pictures", math: "write formulas as text",
  foreignobject: "SVG holds drawing elements only",
};

/** Attributes any HTML element takes, besides aria-* and data-*. */
const GLOBAL_ATTRIBUTES: ReadonlySet<string> = new Set(["id", "class", "style", "title", "lang", "dir", "role", "hidden", "tabindex", "popover", "translate",
  "inert"]);

/** The further attributes each HTML element takes. */
const ELEMENT_ATTRIBUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(["href"]),
  img: new Set(["src", "alt", "width", "height", "loading", "decoding"]),
  input: new Set(["type", "value", "placeholder", "checked", "disabled", "readonly", "required", "name", "min", "max", "step", "size", "maxlength",
    "minlength", "autocomplete", "pattern"]),
  button: new Set(["type", "disabled", "name", "value", "popovertarget", "popovertargetaction", "commandfor", "command"]),
  select: new Set(["multiple", "disabled", "size", "name", "required"]),
  option: new Set(["value", "selected", "disabled", "label"]),
  optgroup: new Set(["label", "disabled"]),
  textarea: new Set(["rows", "cols", "placeholder", "disabled", "readonly", "maxlength", "minlength", "name", "required", "wrap"]),
  label: new Set(["for"]),
  td: new Set(["colspan", "rowspan", "headers"]),
  th: new Set(["colspan", "rowspan", "headers", "scope", "abbr"]),
  col: new Set(["span"]),
  colgroup: new Set(["span"]),
  ol: new Set(["start", "reversed", "type"]),
  li: new Set(["value"]),
  time: new Set(["datetime"]),
  data: new Set(["value"]),
  progress: new Set(["value", "max"]),
  meter: new Set(["value", "min", "max", "low", "high", "optimum"]),
  details: new Set(["open", "name"]),
  dialog: new Set(["open"]),
  del: new Set(["datetime"]),
  ins: new Set(["datetime"]),
  fieldset: new Set(["disabled", "name"]),
  output: new Set(["for", "name"]),
};

/** The input types a design may draw; never a file chooser or an image button. */
const INPUT_TYPES: ReadonlySet<string> = new Set(["text", "email", "password", "search", "tel", "url", "number", "checkbox", "radio", "range", "date",
  "time", "month", "week", "datetime-local", "color", "button", "submit", "reset", "hidden"]);

/** The attributes SVG elements take, by lowercase name, each with its canonical case. */
const SVG_ATTRIBUTES: ReadonlyMap<string, string> = new Map(["viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx",
  "ry", "fx", "fy", "fr", "d", "points", "dx", "dy", "rotate", "textLength", "lengthAdjust", "pathLength", "fill", "fill-opacity", "fill-rule", "stroke",
  "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "stroke-miterlimit", "opacity",
  "transform", "offset", "stop-color", "stop-opacity", "gradientUnits", "gradientTransform", "spreadMethod", "clip-path", "clipPathUnits",
  "clip-rule", "mask", "maskUnits", "maskContentUnits", "patternUnits", "patternContentUnits", "patternTransform", "preserveAspectRatio",
  "vector-effect", "text-anchor", "dominant-baseline", "font-size", "font-weight", "font-family", "font-style", "letter-spacing", "overflow",
  "display", "visibility", "color", "paint-order", "shape-rendering", "pointer-events", "focusable", "href", "xlink:href", "id", "class", "style",
  "role", "lang", "tabindex"]
  .map((name) => [name.toLowerCase(), name] as const));

/** Namespace declarations inline SVG does not need; they are accepted and left out. */
const SVG_DROPPED: ReadonlySet<string> = new Set(["xmlns", "xmlns:xlink", "version"]);

/** SVG attributes that may name a gradient, pattern, clip path or mask of the same screen with url(#id). */
const SVG_REFERENCES: ReadonlySet<string> = new Set(["fill", "stroke", "clip-path", "mask"]);

/**
 * ADR-479: what an <svg data-icon> draws with unless its author says otherwise: Lucide's stroke style on its 24-pixel grid, which the
 * viewBox always keeps, and hidden from screen readers unless the author labels it.
 */
const ICON_DEFAULTS: readonly (readonly [string, string])[] = [["width", "24"], ["height", "24"], ["viewBox", "0 0 24 24"], ["fill", "none"],
  ["stroke", "currentColor"], ["stroke-width", "2"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"]];

const SCREEN_ID = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const FRAGMENT = /^#[A-Za-z][\w:.-]{0,79}$/u;
const SVG_REFERENCE = /^url\(\s*#[A-Za-z][\w.-]{0,79}\s*\)(?:\s+[^()]*)?$/u;
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/u;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

/** The named character references attribute values decode; any other is kept as written and shows as written. */
const NAMED_REFERENCES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™", mdash: "—",
  ndash: "–", hellip: "…", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  middot: "·", bull: "•", times: "×", euro: "€", pound: "£", deg: "°", rarr: "→", larr: "←",
};

/** Refuses at the current place, naming it and what it allows. */
type Refuse = (what: string) => never;

/**
 * Reads a screen's markup and returns it in canonical form with its pictures, links and headings, or refuses it at the first
 * place that is not allowed. With `rewrite`, links and pictures are written to the addresses a grant serves them at.
 */
export function scanProjectDesignHtml(markup: string, options: { readonly at: string; readonly picture: ProjectDesignPictureTest;
  readonly rewrite?: ProjectDesignHtmlRewrite }): ProjectDesignHtmlScan {
  let index = 0;
  const refuse: Refuse = (what) => {
    throw new ProjectDesignHtmlError("DESIGN_HTML_INVALID", `${options.at}, line ${lineAt(markup, index)}: ${what}`);
  };
  if (markup.length > PROJECT_DESIGN_HTML_LIMITS.html) {
    throw new ProjectDesignHtmlError("DESIGN_HTML_INVALID", `${options.at}: at most ${PROJECT_DESIGN_HTML_LIMITS.html / 1024} KiB of markup a screen`);
  }
  const out: string[] = [];
  const found = { pictures: [] as string[], links: [] as string[] };
  const headings: string[] = [];
  let heading: { readonly level: string; text: string } | undefined;
  let svgDepth = 0;
  // ADR-479: inside an <svg data-icon> its own children are read and left out; the icon's drawing is written when it closes.
  let iconDepth = 0;
  let iconShapes = "";
  const emit = (text: string): void => { if (iconDepth === 0) out.push(text); };
  while (index < markup.length) {
    if (markup[index] !== "<") {
      const next = markup.indexOf("<", index);
      const end = next < 0 ? markup.length : next;
      const words = markup.slice(index, end);
      if (CONTROL.test(words)) refuse("no control characters in the words");
      emit(words);
      if (heading !== undefined) heading.text += words;
      index = end;
      continue;
    }
    if (markup[index + 1] === "/") {
      const match = /^<\/([A-Za-z][A-Za-z0-9-]*)\s*>/u.exec(markup.slice(index, index + 64));
      if (match === null) return refuse("an end tag is written </name>");
      const name = match[1]!.toLowerCase();
      if (svgDepth > 0) {
        // Inside svg an end tag closes a drawing element, so the markup never leaves drawing where the browser would.
        const canonical = SVG_ELEMENTS.get(name);
        if (canonical === undefined) refuse(`</${match[1]!.slice(0, 40)}>: inside svg, end tags close its drawing elements`);
        if (name === "svg" && svgDepth === iconDepth) {
          iconDepth = 0;
          out.push(iconShapes, "</svg>");
        } else {
          emit(`</${canonical!}>`);
        }
        if (name === "svg") svgDepth -= 1;
      } else if (!VOID_ELEMENTS.has(name)) {
        // A void element has no end tag; one written anyway is left out.
        if (!HTML_ELEMENTS.has(name)) refuse(`</${match[1]!.slice(0, 40)}>: not an element of a design`);
        if (heading?.level === name) {
          const words = decodeReferences(heading.text).replace(/\s+/gu, " ").trim();
          if (words.length > 0 && headings.length < PROJECT_DESIGN_HTML_LIMITS.headings) headings.push(words.slice(0, PROJECT_DESIGN_HTML_LIMITS.heading));
          heading = undefined;
        }
        out.push(`</${name}>`);
      }
      index += match[0].length;
      continue;
    }
    if (!/[A-Za-z]/u.test(markup[index + 1] ?? "")) refuse("a < in words is written &lt;; comments, <!DOCTYPE> and <? ?> are not allowed");
    const tag = readTag(markup, index, refuse);
    const lower = tag.name.toLowerCase();
    const shown = tag.name.slice(0, 40);
    const svgElement = SVG_ELEMENTS.get(lower);
    if (svgDepth > 0) {
      if (svgElement === undefined) refuse(`<${shown}>: inside svg, only its drawing elements: ${[...SVG_ELEMENTS.values()].join(", ")}`);
    } else if (lower !== "svg" && !HTML_ELEMENTS.has(lower)) {
      const refused = REFUSED_ELEMENTS[lower];
      refuse(refused !== undefined ? `<${shown}>: ${refused}` : svgElement !== undefined ? `<${shown}>: only inside an svg element`
        : `<${shown}>: not an element of a design; use layout and text elements, lists, tables, inputs, buttons, img and inline svg`);
    }
    const inSvg = svgDepth > 0 || lower === "svg";
    const name = inSvg ? svgElement! : lower;
    const icon = name === "svg" ? iconName(tag.attributes, refuse) : undefined;
    if (icon !== undefined) {
      if (iconDepth > 0) refuse("<svg data-icon>: an icon draws itself and holds no other icon");
      out.push(`<svg${attributesOf("svg", true, withIconDefaults(tag.attributes), refuse, options, found)}>`);
      const shapes = options.rewrite?.icon?.(icon) ?? "";
      if (tag.selfClosing) {
        out.push(shapes, "</svg>");
      } else {
        svgDepth += 1;
        iconDepth = svgDepth;
        iconShapes = shapes;
      }
      index = tag.end;
      continue;
    }
    // Inside an icon its children are still checked, but what they name is not the screen's.
    emit(`<${name}${attributesOf(name, inSvg, tag.attributes, refuse, options, iconDepth > 0 ? { pictures: [], links: [] } : found)}>`);
    const isVoid = !inSvg && VOID_ELEMENTS.has(name);
    if (tag.selfClosing && !isVoid) {
      emit(`</${name}>`);
    } else if (!isVoid) {
      if (lower === "svg") svgDepth += 1;
      if (!inSvg && /^h[1-3]$/u.test(name)) heading = { level: name, text: "" };
    }
    index = tag.end;
  }
  // An icon left open at the end still draws, as the browser would close it there.
  if (iconDepth > 0) out.push(iconShapes, "</svg>");
  return { html: out.join(""), pictures: found.pictures, links: found.links, headings };
}

/** ADR-479: the Lucide icon an <svg> names with data-icon, or undefined for any other svg. */
function iconName(attributes: readonly { readonly name: string; readonly value?: string }[], refuse: Refuse): string | undefined {
  const written = attributes.find(({ name }) => name.toLowerCase() === "data-icon");
  if (written === undefined) return undefined;
  const value = (written.value ?? "").trim();
  if (!isProjectDesignIcon(value)) {
    refuse("<svg data-icon>: names a Lucide icon in lowercase kebab case, such as arrow-right, shopping-cart or circle-check");
  }
  return value;
}

/**
 * ADR-479: an icon's attributes as its author wrote them, its viewBox kept to the icon's grid, then each default it lacks, in a fixed
 * order, so scanning the canonical form again writes it unchanged.
 */
function withIconDefaults(attributes: readonly { readonly name: string; readonly value?: string }[]): readonly { readonly name: string; readonly value?: string }[] {
  const written = new Set(attributes.map(({ name }) => name.toLowerCase()));
  const own = attributes.map((attribute) => attribute.name.toLowerCase() === "viewbox" ? { name: attribute.name, value: "0 0 24 24" } : attribute);
  const defaults = ICON_DEFAULTS.filter(([name]) => !written.has(name.toLowerCase())).map(([name, value]) => ({ name, value }));
  const labelled = [...written].some((name) => name.startsWith("aria-") || name === "role");
  return [...own, ...defaults, ...(labelled ? [] : [{ name: "aria-hidden", value: "true" }])];
}

/** One start tag: its name, its attributes as written, whether it closes itself, and where it ends. */
function readTag(markup: string, start: number, refuse: Refuse): {
  readonly name: string; readonly attributes: readonly { readonly name: string; readonly value?: string }[]; readonly selfClosing: boolean; readonly end: number;
} {
  const nameMatch = /^<([A-Za-z][A-Za-z0-9-]*)/u.exec(markup.slice(start, start + 64));
  if (nameMatch === null) return refuse("a start tag is written <name ...>");
  const name = nameMatch[1]!;
  const shown = name.slice(0, 40);
  let index = start + nameMatch[0].length;
  const attributes: { name: string; value?: string }[] = [];
  for (;;) {
    const before = index;
    while (/\s/u.test(markup[index] ?? "")) index += 1;
    const character = markup[index];
    if (character === undefined) return refuse(`<${shown}>: the tag is closed with >`);
    if (character === ">") return { name, attributes, selfClosing: false, end: index + 1 };
    if (character === "/" && markup[index + 1] === ">") return { name, attributes, selfClosing: true, end: index + 2 };
    if (index === before) refuse(`<${shown}>: attributes are separated by spaces`);
    const attributeMatch = /^[^\s"'>/=<`]+/u.exec(markup.slice(index, index + 256));
    if (attributeMatch === null) return refuse(`<${shown}>: an attribute is written name="value"`);
    const attribute = attributeMatch[0];
    index += attribute.length;
    let lookahead = index;
    while (/\s/u.test(markup[lookahead] ?? "")) lookahead += 1;
    if (markup[lookahead] !== "=") {
      attributes.push({ name: attribute });
      continue;
    }
    index = lookahead + 1;
    while (/\s/u.test(markup[index] ?? "")) index += 1;
    const quote = markup[index];
    if (quote === "\"" || quote === "'") {
      const close = markup.indexOf(quote, index + 1);
      if (close < 0) return refuse(`<${shown}>: an attribute's quote is closed`);
      attributes.push({ name: attribute, value: markup.slice(index + 1, close) });
      index = close + 1;
    } else {
      const unquoted = /^[^\s"'=<>`]+/u.exec(markup.slice(index, index + PROJECT_DESIGN_HTML_LIMITS.value + 1));
      if (unquoted === null) return refuse(`<${shown}>: an attribute's value is written in quotes`);
      attributes.push({ name: attribute, value: unquoted[0] });
      index += unquoted[0].length;
    }
  }
}

/** One element's attributes in canonical form: allowed names only, each once, with checked addresses and styles. */
function attributesOf(element: string, inSvg: boolean, attributes: readonly { readonly name: string; readonly value?: string }[], refuse: Refuse,
  options: { readonly picture: ProjectDesignPictureTest; readonly rewrite?: ProjectDesignHtmlRewrite },
  found: { readonly pictures: string[]; readonly links: string[] }): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const attribute of attributes) {
    const shown = attribute.name.slice(0, 40);
    if (!ATTRIBUTE_NAME.test(attribute.name)) refuse(`<${element}>: ${shown} is not an attribute name`);
    const lower = attribute.name.toLowerCase();
    if (lower.startsWith("on")) refuse(`<${element} ${shown}>: scripts do not run in designs; leave out on… handlers`);
    if (seen.has(lower)) refuse(`<${element} ${shown}>: each attribute once`);
    seen.add(lower);
    if (inSvg && SVG_DROPPED.has(lower)) continue;
    const raw = attribute.value;
    if (raw !== undefined && raw.length > PROJECT_DESIGN_HTML_LIMITS.value) refuse(`<${element} ${shown}>: at most ${PROJECT_DESIGN_HTML_LIMITS.value} characters`);
    const value = raw === undefined ? undefined : decodeReferences(raw);
    if (value !== undefined && CONTROL.test(value)) refuse(`<${element} ${shown}>: no control characters`);
    let name: string;
    if (inSvg) {
      const canonical = SVG_ATTRIBUTES.get(lower);
      if (canonical === undefined && !/^(?:aria-[a-z]+|data-[a-z0-9_.-]+)$/u.test(lower)) refuse(`<${element} ${shown}>: not an attribute SVG takes in a design`);
      name = canonical ?? lower;
    } else {
      if (!GLOBAL_ATTRIBUTES.has(lower) && ELEMENT_ATTRIBUTES[element]?.has(lower) !== true && !/^(?:aria-[a-z]+|data-[a-z0-9_.-]+)$/u.test(lower)) {
        const own = [...(ELEMENT_ATTRIBUTES[element] ?? [])];
        refuse(`<${element} ${shown}>: ${element} takes ${own.length === 0 ? "" : `${own.join(", ")} and `}class, id, style, title, role, aria-* and data-*`);
      }
      name = lower;
    }
    if (value === undefined) {
      out.push(` ${name}`);
      continue;
    }
    const checked = checkedValue(element, inSvg, name, value, refuse, options, found);
    if (checked !== undefined) out.push(` ${name}="${escapeAttribute(checked)}"`);
  }
  return out.join("");
}

/** An attribute's value once its address, style or kind is checked, as the grant serves it when there is a rewrite; undefined leaves it out. */
function checkedValue(element: string, inSvg: boolean, name: string, value: string, refuse: Refuse,
  options: { readonly picture: ProjectDesignPictureTest; readonly rewrite?: ProjectDesignHtmlRewrite },
  found: { readonly pictures: string[]; readonly links: string[] }): string | undefined {
  if (name === "style") {
    let scanned: { readonly css: string; readonly pictures: readonly string[] };
    try {
      scanned = scanProjectDesignCss(value, { at: `<${element} style>`, picture: options.picture, declarations: true,
        ...(options.rewrite === undefined ? {} : { rewrite: options.rewrite.picture }) });
    } catch (error) {
      if (error instanceof ProjectDesignHtmlError) return refuse(error.detail);
      throw error;
    }
    for (const picture of scanned.pictures) if (!found.pictures.includes(picture)) found.pictures.push(picture);
    return scanned.css;
  }
  if (inSvg) {
    // Presentation attributes are read as styles, where an escape could spell an address.
    if (value.includes("\\")) refuse(`<${element} ${name}>: no backslashes`);
    if ((name === "href" || name === "xlink:href") && !FRAGMENT.test(value)) refuse(`<${element} ${name}>: names an element of the same screen as #<id>`);
    if (/url\(/iu.test(value) && !(SVG_REFERENCES.has(name) && SVG_REFERENCE.test(value.trim()))) {
      refuse(`<${element} ${name}>: url() names a gradient, pattern, clip path or mask of the same screen as url(#<id>)`);
    }
    return value;
  }
  if (element === "a" && name === "href") {
    if (value === "#" || FRAGMENT.test(value)) return value;
    const screen = value.startsWith("screen:") ? value.slice("screen:".length) : "";
    if (!SCREEN_ID.test(screen)) refuse("<a href>: a link goes to another screen of the design as screen:<id>, or within the screen as #<id>; never a web address");
    if (!found.links.includes(screen)) found.links.push(screen);
    return options.rewrite === undefined ? value : options.rewrite.link(screen);
  }
  if (element === "img" && name === "src") {
    if (!options.picture(value)) {
      refuse("<img src>: one of the project's own pictures, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP; never a web or data address");
    }
    if (!found.pictures.includes(value)) found.pictures.push(value);
    return options.rewrite === undefined ? value : options.rewrite.picture(value);
  }
  if (element === "input" && name === "type" && !INPUT_TYPES.has(value.toLowerCase())) refuse(`<input type>: one of ${[...INPUT_TYPES].join(", ")}`);
  return value;
}

/** Numeric references and the few named ones attribute values use, decoded; any other named reference stays as written. */
function decodeReferences(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));?/gu, (written, decimal: string | undefined,
    hex: string | undefined, named: string | undefined) => {
    if (named !== undefined) return NAMED_REFERENCES[named] ?? written;
    const code = decimal !== undefined ? Number.parseInt(decimal, 10) : Number.parseInt(hex!, 16);
    return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code);
  });
}

/** An attribute value as canonical markup writes it, always between double quotes, so the browser reads exactly what was checked. */
function escapeAttribute(value: string): string {
  return value.replace(/[&"<>]/gu, (character) => ({ "&": "&amp;", "\"": "&quot;", "<": "&lt;", ">": "&gt;" })[character]!);
}

/** Words as markup writes them between tags. */
function escapeText(value: string): string {
  return value.replace(/[&<>]/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]!);
}

/** The line of a place in some text, counted from 1. */
function lineAt(text: string, index: number): number {
  let line = 1;
  for (let at = text.indexOf("\n"); at >= 0 && at < index; at = text.indexOf("\n", at + 1)) line += 1;
  return line;
}

/** The at-rules a design's stylesheet may use; never @import, @font-face, @namespace or @charset. */
const CSS_AT_RULES: ReadonlySet<string> = new Set(["media", "supports", "keyframes", "-webkit-keyframes", "container", "layer", "property", "scope",
  "starting-style"]);

/** Functions that load images or run code by other means than a checked url(); any image-set() too. */
const CSS_REFUSED_FUNCTIONS: ReadonlySet<string> = new Set(["expression", "image", "src", "element", "-moz-element", "paint", "cross-fade",
  "-webkit-cross-fade", "-webkit-canvas"]);

/** Properties that bind behaviour to elements in old engines. */
const CSS_REFUSED_IDENTIFIERS: ReadonlySet<string> = new Set(["behavior", "-moz-binding", "-ms-behavior"]);

/**
 * Reads a design's stylesheet, or a style attribute's declarations, and returns it in canonical form with the pictures it
 * names, or refuses it at the first place that is not allowed. Comments are left out. With `rewrite`, each picture's url()
 * names the address a grant serves it at, and a picture it cannot serve becomes `none`.
 */
export function scanProjectDesignCss(text: string, options: { readonly at: string; readonly picture: ProjectDesignPictureTest;
  readonly declarations?: boolean; readonly rewrite?: (reference: string) => string | undefined }): { readonly css: string; readonly pictures: readonly string[] } {
  const declarations = options.declarations === true;
  let index = 0;
  const refuse: Refuse = (what) => {
    throw new ProjectDesignHtmlError(declarations ? "DESIGN_HTML_INVALID" : "DESIGN_CSS_INVALID",
      `${options.at}${declarations ? "" : `, line ${lineAt(text, index)}`}: ${what}`);
  };
  if (text.length > PROJECT_DESIGN_HTML_LIMITS.css) refuse(`at most ${PROJECT_DESIGN_HTML_LIMITS.css / 1024} KiB of styles`);
  const out: string[] = [];
  const pictures: string[] = [];
  let depth = 0;
  while (index < text.length) {
    const character = text[index]!;
    if (character === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end < 0) refuse("a comment closes with */");
      out.push(" ");
      index = end + 2;
      continue;
    }
    if (character === "\"" || character === "'") {
      const [value, next] = cssString(text, index, refuse);
      out.push(cssQuote(value));
      index = next;
      continue;
    }
    if (character === "\\") refuse("a backslash escape belongs inside a quoted string");
    if (character === "@") {
      const [name, next] = cssIdentifier(text, index + 1);
      if (declarations) refuse("a style attribute holds declarations only");
      if (!CSS_AT_RULES.has(name.toLowerCase())) {
        refuse(`@${name.slice(0, 40)}: not allowed; a design's stylesheet may use @media, @supports, @keyframes, @container and @layer, and names only the bundled fonts`);
      }
      out.push(`@${name}`);
      index = next;
      continue;
    }
    if (isIdentifierStart(character)) {
      const [name, next] = cssIdentifier(text, index);
      const lower = name.toLowerCase();
      if (CSS_REFUSED_IDENTIFIERS.has(lower)) refuse(`${name}: not allowed`);
      if (text[next] === "(" && lower === "url") {
        const [value, after] = cssUrl(text, next + 1, refuse);
        if (FRAGMENT.test(value)) {
          out.push(`url(${cssQuote(value)})`);
        } else if (options.picture(value)) {
          if (!pictures.includes(value)) pictures.push(value);
          const served = options.rewrite === undefined ? value : options.rewrite(value);
          out.push(served === undefined ? "none" : `url(${cssQuote(served)})`);
        } else {
          refuse("url(): one of the project's own pictures, as url(\"input:<sha256>\") or url(\"deliverable:<task>/<path>\"), or #<id>; never a web or data address");
        }
        index = after;
        continue;
      }
      if (text[next] === "(" && (CSS_REFUSED_FUNCTIONS.has(lower) || lower.endsWith("image-set"))) {
        refuse(`${name.slice(0, 40)}(): not allowed; name a picture with url("input:<sha256>") or url("deliverable:<task>/<path>")`);
      }
      out.push(name);
      index = next;
      continue;
    }
    if (character === "{" || character === "}") {
      if (declarations) refuse("a style attribute holds declarations only");
      depth += character === "{" ? 1 : -1;
      if (depth < 0) refuse("braces are balanced");
      out.push(character);
      index += 1;
      continue;
    }
    if (character === "<" && text.startsWith("<!--", index)) refuse("<!-- is not part of a stylesheet");
    if (CONTROL.test(character)) refuse("no control characters");
    out.push(character);
    index += 1;
  }
  if (depth !== 0) refuse("braces are balanced");
  return { css: out.join("").trim(), pictures };
}

/** Whether a character starts a CSS name: a letter, underscore, dash or any character beyond ASCII. */
function isIdentifierStart(character: string): boolean {
  return /[A-Za-z_-]/u.test(character) || character.charCodeAt(0) > 0x7f;
}

/** A CSS name from `start`, without escapes, and where it ends. */
function cssIdentifier(text: string, start: number): [string, number] {
  let index = start;
  while (index < text.length && (/[A-Za-z0-9_-]/u.test(text[index]!) || text.charCodeAt(index) > 0x7f)) index += 1;
  return [text.slice(start, index), index];
}

/** A quoted CSS string from its opening quote: its value with escapes decoded, and where it ends. */
function cssString(text: string, start: number, refuse: Refuse): [string, number] {
  const quote = text[start]!;
  let value = "";
  let index = start + 1;
  while (index < text.length) {
    const character = text[index]!;
    if (character === quote) return [value, index + 1];
    if (character === "\n" || character === "\r" || character === "\f") refuse("a quoted string ends on its own line");
    if (character === "\\") {
      const next = text[index + 1];
      if (next === undefined) break;
      if (next === "\n") {
        index += 2;
        continue;
      }
      const hex = /^[0-9a-fA-F]{1,6}/u.exec(text.slice(index + 1, index + 7));
      if (hex !== null) {
        const code = Number.parseInt(hex[0], 16);
        value += code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "�" : String.fromCodePoint(code);
        index += 1 + hex[0].length;
        if (/[ \t\n]/u.test(text[index] ?? "")) index += 1;
        continue;
      }
      value += next;
      index += 2;
      continue;
    }
    value += character;
    index += 1;
  }
  return refuse("a quoted string is closed");
}

/** A url() argument from just after its parenthesis, quoted or not, and where the url() ends. */
function cssUrl(text: string, start: number, refuse: Refuse): [string, number] {
  let index = start;
  while (/\s/u.test(text[index] ?? "")) index += 1;
  let value: string;
  if (text[index] === "\"" || text[index] === "'") {
    [value, index] = cssString(text, index, refuse);
  } else {
    const close = text.indexOf(")", index);
    if (close < 0) return refuse("url( closes with )");
    value = text.slice(index, close).trim();
    if (/["'(\\\s]/u.test(value) || CONTROL.test(value)) refuse("url() holds one address, in quotes");
    index = close;
  }
  while (/\s/u.test(text[index] ?? "")) index += 1;
  if (text[index] !== ")") refuse("url( closes with )");
  return [value, index + 1];
}

/** A CSS string as canonical styles write it: double quotes, with quotes, backslashes and control characters escaped. */
function cssQuote(value: string): string {
  return `"${[...value].map((character) => character === "\"" || character === "\\" ? `\\${character}`
    : /[\u0000-\u001f\u007f]/u.test(character) ? `\\${character.codePointAt(0)!.toString(16)} ` : character).join("")}"`;
}

/** ADR-404: the tokens an HTML design's stylesheet offers as custom properties; the type scale is the stylesheet's own. */
export type ProjectDesignHtmlTokens = Pick<ProjectDesignTokens, "colors" | "font" | "headingFont" | "radius" | "spacing">;

/** The families each design font draws with: the bundled faces first, as Design mode's look names them, then system fallbacks. */
export const PROJECT_DESIGN_FONT_FAMILIES: Readonly<Record<ProjectDesignFont, string>> = {
  sans: "ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  serif: "ui-serif, Georgia, \"Times New Roman\", serif",
  mono: "ui-monospace, \"Cascadia Code\", Consolas, monospace",
  rounded: "\"Nunito Variable\", ui-rounded, \"Segoe UI Variable Display\", \"Segoe UI\", system-ui, sans-serif",
  inter: "\"Inter Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  outfit: "\"Outfit Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "space-grotesk": "\"Space Grotesk Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "playfair-display": "\"Playfair Display Variable\", ui-serif, Georgia, serif",
  "bebas-neue": "\"Bebas Neue\", \"Arial Narrow\", Impact, sans-serif",
  caveat: "\"Caveat Variable\", \"Segoe Print\", \"Comic Sans MS\", cursive",
  // ADR-479: the ten families the app bundles beside them.
  "instrument-serif": "\"Instrument Serif\", ui-serif, Georgia, serif",
  "instrument-sans": "\"Instrument Sans Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "newsreader": "\"Newsreader Variable\", ui-serif, Georgia, serif",
  "bitter": "\"Bitter Variable\", ui-serif, Georgia, serif",
  "bricolage-grotesque": "\"Bricolage Grotesque Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "manrope": "\"Manrope Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "dm-sans": "\"DM Sans Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "sora": "\"Sora Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "ibm-plex-sans": "\"IBM Plex Sans Variable\", ui-sans-serif, system-ui, \"Segoe UI\", sans-serif",
  "jetbrains-mono": "\"JetBrains Mono Variable\", ui-monospace, \"Cascadia Code\", Consolas, monospace",
};

/** WCAG 2 relative luminance of a #rrggbb colour, as a design's tokens hold colours. */
function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast between two #rrggbb colours, from 1 to 21. ADR-490 measures a design's words with it too. */
export function projectDesignContrastRatio(first: string, second: string): number {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((x, y) => y - x) as [number, number];
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * ADR-485: the ink words take on each of a design's colours, as Design mode picks it for block screens (ADR-403): the text colour
 * where it reaches 4.5:1, else the design's lighter or darker colour (white or near-black when neither is light or dark enough),
 * whichever reads more.
 */
export function projectDesignInks(colors: ProjectDesignHtmlTokens["colors"]): Readonly<Record<string, string>> {
  const { text, background } = colors;
  const [lighter, darker] = luminance(text) >= luminance(background) ? [text, background] : [background, text];
  const light = luminance(lighter) >= 0.5 ? lighter : "#ffffff";
  const dark = luminance(darker) <= 0.2 ? darker : "#111827";
  return Object.fromEntries(Object.entries(colors).map(([name, fill]) => {
    if (projectDesignContrastRatio(text, fill) >= 4.5) return [name, text];
    const themed = projectDesignContrastRatio(light, fill) >= projectDesignContrastRatio(dark, fill) ? light : dark;
    if (projectDesignContrastRatio(themed, fill) >= 4.5) return [name, themed];
    // Mid-tone fills can defeat both theme inks. Either pure black or white always meets 4.5:1.
    return [name, projectDesignContrastRatio("#000000", fill) >= projectDesignContrastRatio("#ffffff", fill) ? "#000000" : "#ffffff"];
  }));
}

/**
 * ADR-488: how a filled picture slot draws. The slot becomes a positioned, isolated box unless its own styles place it; its picture
 * covers that box behind the slot's own content, above any placeholder colour it had, and the placeholder icon beside it hides.
 * The picture's rule outweighs element rules such as a reset's `img { height: auto }`, which would stop it covering the slot.
 * ADR-489: a slot that is a drawing (`role="img"`) hides its parts, and an img slot covers its box.
 */
const PICTURE_SLOT_RULES: readonly string[] = [
  ":where([data-picture]:has(> img[data-picture-fill])) { position: relative; isolation: isolate; }",
  "[data-picture] > img[data-picture-fill] { position: absolute; inset: 0; z-index: -1; display: block; width: 100%; height: 100%; max-width: none; "
    + "object-fit: cover; border-radius: inherit; }",
  "[data-picture] > img[data-picture-fill] ~ svg[data-icon] { display: none; }",
  // ADR-489: a slot that is itself a drawing (role="img") shows only its picture once filled; hidden, its parts still hold its size.
  "[data-picture][role='img'] > img[data-picture-fill] ~ * { visibility: hidden; }",
  "[data-picture][role='img']:has(> img[data-picture-fill])::before, [data-picture][role='img']:has(> img[data-picture-fill])::after { visibility: hidden; }",
  // ADR-489: an img slot, such as an svg drawing its picture replaced, covers the box its classes give it.
  ":where(img[data-picture]) { object-fit: cover; }",
];

/**
 * The stylesheet a grant serves for an HTML design: the tokens as custom properties (`--design-primary`, `--design-font`,
 * `--design-radius` and the rest), a small base on them, then the design's own canonical styles, which may override it all.
 * ADR-485: `--design-on-<colour>` names the ink that reads on each colour, so words on a primary button read in every theme.
 * ADR-488: filled picture slots cover their box.
 */
export function projectDesignHtmlStylesheet(tokens: ProjectDesignHtmlTokens, css: string): string {
  const colors = Object.entries(tokens.colors).map(([name, value]) => `  --design-${name}: ${value};`);
  const inks = Object.entries(projectDesignInks(tokens.colors)).map(([name, value]) => `  --design-on-${name}: ${value};`);
  return [
    ":root {", ...colors, ...inks,
    `  --design-font: ${PROJECT_DESIGN_FONT_FAMILIES[tokens.font]};`,
    `  --design-heading-font: ${PROJECT_DESIGN_FONT_FAMILIES[tokens.headingFont ?? tokens.font]};`,
    `  --design-radius: ${tokens.radius}px;`, `  --design-spacing: ${tokens.spacing}px;`, "}",
    "html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }",
    "body { margin: 0; background: var(--design-background); color: var(--design-text); font-family: var(--design-font); }",
    "h1, h2, h3, h4, h5, h6 { font-family: var(--design-heading-font); }",
    ...PICTURE_SLOT_RULES,
    css, "",
  ].join("\n");
}

/**
 * The page a grant serves for one screen of an HTML design: its markup as the body, the bundled fonts and the design's
 * stylesheet from the same grant. It holds no script and is drawn as soon as it loads, which `data-design-ready` says.
 */
export function projectDesignHtmlPage(input: { readonly title: string; readonly screenId: string; readonly body: string }): string {
  return ["<!doctype html>", `<html data-design-format="html" data-design-ready="true" data-design-screen="${escapeAttribute(input.screenId)}">`,
    "<head>", "<meta charset=\"utf-8\">", "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">", `<title>${escapeText(input.title)}</title>`,
    "<link rel=\"stylesheet\" href=\"assets/design-fonts.css\">", "<link rel=\"stylesheet\" href=\"design.css\">", "</head>",
    `<body>${input.body}</body>`, "</html>", ""].join("\n");
}

/** A page that says only why a screen could not be shown, by code, for the render worker to report. */
export function projectDesignHtmlErrorPage(code: "DESIGN_RENDER_MARKUP_INVALID" | "DESIGN_RENDER_SCREEN_MISSING"): string {
  return `<!doctype html>\n<html data-design-format="html" data-design-error="${code}"><head><meta charset="utf-8"><title>Design</title></head><body></body></html>\n`;
}
