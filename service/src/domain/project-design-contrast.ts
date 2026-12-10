/**
 * ADR-490 (P10DESIGNCONTRAST-01; NFR-UX-001, UI-175): words in a design that will not read. A save reports them beside its links to
 * screens not designed yet (ADR-389) and keeps the design as written: WCAG 2.2 asks 4.5:1 for words, and 3:1 for large words. The
 * check is static and names only what it can be sure of: colours a design gives as tokens, inks, #hex, white or black,
 * on a fill it can resolve. Pictures, gradients, tints and colours a stylesheet mixes or computes are left to design_screenshot.
 * Pure functions over a parsed design.
 */
import { PROJECT_DESIGN_CATALOG, projectDesignLinkWarnings, projectDesignScreenAreas, type ProjectDesignBlock, type ProjectDesignColor,
  type ProjectDesignDocument, type ProjectDesignTokens } from "./project-design.js";
import { projectDesignContrastRatio, projectDesignInks } from "./project-design-html.js";

/** WCAG 2.2 1.4.3: words, and large words (24px, or 18.66px bold). */
export const PROJECT_DESIGN_CONTRAST = { words: 4.5, large: 3 } as const;

/** A reply names this many contrast warnings and counts the rest. */
const MOST = 12;

/** The colours Design mode draws as they are; `text` and `muted` take the ink that reads on their fill (ADR-403). */
const AS_IS: ReadonlySet<string> = new Set(["primary", "background", "surface", "accent", "danger"]);

/** A screen's base size and its headings' sizes in each type scale (design-canvas.css), for telling large words. */
const TYPE = {
  compact: { base: 14, factor: 0.9, headings: [1.7, 1.35, 1.15, 1] },
  regular: { base: 15, factor: 1, headings: [2, 1.5, 1.25, 1.05] },
  expressive: { base: 16, factor: 1.15, headings: [2.75, 2, 1.45, 1.15] },
} as const;
/** The smallest a display heading draws, before the screen's width grows it. */
const DISPLAY: Readonly<Record<string, number>> = { large: 1.75, display: 2.25, hero: 2.75 };
const TEXT_SIZES: Readonly<Record<string, number>> = { small: 0.85, body: 1, large: 1.2 };

/** A design's warnings: links to screens it does not have yet (ADR-389), then words that will not read. */
export function projectDesignWarnings(document: ProjectDesignDocument): string[] {
  return [...projectDesignLinkWarnings(document), ...projectDesignContrastWarnings(document)];
}

/**
 * Words that will not read where the design puts them, each saying where it is, the two colours and the ratio. A wireframe
 * draws in greys, so it has none.
 */
export function projectDesignContrastWarnings(document: ProjectDesignDocument): string[] {
  if (document.wireframe === true) return [];
  const found = document.format === "html" ? htmlWarnings(document) : blockWarnings(document);
  return found.length <= MOST ? found : [...found.slice(0, MOST), `…and ${found.length - MOST} more words that may not read`];
}

/** A ratio as a reply shows it: rounded down to one decimal, so it never overstates. */
function ratio(value: number): string {
  return `${Math.floor(value * 10) / 10}:1`;
}

/** Whether words this size and weight are large in WCAG's terms. */
function large(pixels: number, bold: boolean): boolean {
  return pixels >= 24 || (bold && pixels >= 18.66);
}

/** Block designs: a Heading or Text whose colour is drawn as it is, on the fill of the block it sits in. */
function blockWarnings(document: ProjectDesignDocument): string[] {
  const { colors } = document.tokens;
  const type = TYPE[document.tokens.scale ?? "regular"];
  const warnings: string[] = [];
  const visit = (blocks: readonly ProjectDesignBlock[], at: string, fill: ProjectDesignColor | undefined): void => blocks.forEach((block, index) => {
    const path = `${at}[${index}]`;
    const spec = PROJECT_DESIGN_CATALOG[block.type].props as Readonly<Record<string, { readonly fallback?: unknown }>>;
    const value = (name: string): unknown => block.props[name] ?? spec[name]?.fallback;
    const color = value("color");
    if (fill !== undefined && typeof color === "string" && AS_IS.has(color) && (block.type === "Heading" || block.type === "Text")) {
      const need = wordsNeed(block.type, value, type);
      const measured = projectDesignContrastRatio(colors[color as ProjectDesignColor], colors[fill]);
      if (measured < need) {
        const what = need === PROJECT_DESIGN_CONTRAST.large ? "large words need" : "words need";
        warnings.push(`${path}.props.color (${block.type} ${block.props.id}): ${color} ${colors[color as ProjectDesignColor]} on ${fill} `
          + `${colors[fill]} is ${ratio(measured)}; ${what} ${need}:1. Words in text or muted take an ink that reads on every fill.`);
      }
    }
    if (block.props.content !== undefined) visit(block.props.content, `${path}.props.content`, innerFill(block, value, fill));
  });
  document.screens.forEach((screen, index) => projectDesignScreenAreas(screen)
    .forEach(({ area, blocks }) => visit(blocks, `screens[${index}].${area}`, "background")));
  (document.components ?? []).forEach((component, index) => visit(component.content, `components[${index}].content`, "background"));
  return warnings;
}

/** What a Heading's or Text's words need: 3:1 when they draw large, else 4.5:1. */
function wordsNeed(kind: string, value: (name: string) => unknown, type: typeof TYPE[keyof typeof TYPE]): number {
  if (kind === "Heading") {
    const display = DISPLAY[String(value("size"))];
    const level = Math.min(Math.max(Number(value("level")), 1), 4);
    const pixels = type.base * (display === undefined ? type.headings[level - 1]! : display * type.factor);
    return large(pixels, ["bold", "black"].includes(String(value("weight")))) ? PROJECT_DESIGN_CONTRAST.large : PROJECT_DESIGN_CONTRAST.words;
  }
  const pixels = type.base * (String(value("variant")) === "eyebrow" ? 0.75 : TEXT_SIZES[String(value("size"))] ?? 1);
  return large(pixels, String(value("weight")) === "bold") ? PROJECT_DESIGN_CONTRAST.large : PROJECT_DESIGN_CONTRAST.words;
}

/** The fill a container's blocks sit on: its own colour, or none it can name under a picture or a gradient. */
function innerFill(block: ProjectDesignBlock, value: (name: string) => unknown, fill: ProjectDesignColor | undefined): ProjectDesignColor | undefined {
  if (block.type === "Modal") return "background";
  if (!["Stack", "Card", "Sidebar"].includes(block.type)) return fill;
  if (block.props["image"] !== undefined || (typeof block.props["gradient"] === "string" && block.props["gradient"] !== "none")) return undefined;
  const background = value("background");
  return typeof background === "string" && background !== "none" ? background as ProjectDesignColor : fill;
}

/** One style rule's selector and its own declarations, by property. */
interface StyleRule {
  readonly selector: string;
  readonly declarations: ReadonlyMap<string, string>;
}

/** HTML designs: the base words on the design's fills, each style rule's words and each element's own style. */
function htmlWarnings(document: ProjectDesignDocument): string[] {
  const { colors } = document.tokens;
  const inks = projectDesignInks(colors);
  const warnings: string[] = [];
  // The served stylesheet's base draws words in the text colour (projectDesignHtmlStylesheet), on the background and on surfaces.
  for (const fill of ["background", "surface"] as const) {
    const base = projectDesignContrastRatio(colors.text, colors[fill]);
    if (base < PROJECT_DESIGN_CONTRAST.words) {
      warnings.push(`tokens.colors.text: text ${colors.text} on ${fill} ${colors[fill]} is ${ratio(base)}; words need ${PROJECT_DESIGN_CONTRAST.words}:1.`);
    }
  }
  const used = usedNames(document.screens.map(({ html }) => html ?? ""));
  const rules = styleRules(document.css ?? "");
  const fills = fillsByCompound(rules, colors, inks);
  for (const rule of rules) {
    // A rule for an element the screens do not have, for a state such as :hover, or for icons shows no words to measure now.
    const selectors = rule.selector.split(",").map((selector) => selector.trim())
      .filter((selector) => { const target = lastCompound(selector); return !STATES.test(target) && !ICONS.test(target) && usedBy(target, used); });
    if (selectors.length === 0) continue;
    const found = declarationsWarning(rule.declarations, colors, inks, selectors.every((selector) => /^h[12]\b/u.test(lastCompound(selector))),
      enclosingFill(selectors, fills));
    if (found !== undefined) warnings.push(`css: ${short(rule.selector)}: ${found}`);
  }
  document.screens.forEach((screen, index) => {
    for (const [, element, style] of (screen.html ?? "").matchAll(/<([a-z][a-z0-9]*)\b[^>]*?\sstyle="([^"]*)"/gu)) {
      const found = declarationsWarning(declarationsOf(decodeAttribute(style!)), colors, inks, element === "h1" || element === "h2", undefined);
      if (found !== undefined) warnings.push(`screens[${index}].html: <${element} style>: ${found}`);
    }
  });
  return warnings;
}

/** Interaction states and pseudo-elements: what they style shows only now and then. */
const STATES = /:(?:hover|focus|focus-visible|focus-within|active|visited|disabled|checked|invalid|placeholder-shown)\b|::/u;

/** The element names, classes and ids the screens' markup uses. */
function usedNames(screens: readonly string[]): { readonly elements: ReadonlySet<string>; readonly classes: ReadonlySet<string>; readonly ids: ReadonlySet<string> } {
  const elements = new Set<string>(), classes = new Set<string>(), ids = new Set<string>();
  for (const html of screens) {
    for (const [, element] of html.matchAll(/<([a-z][a-z0-9]*)\b/gu)) elements.add(element!);
    for (const [, names] of html.matchAll(/\sclass="([^"]*)"/gu)) for (const name of names!.split(/\s+/u)) if (name !== "") classes.add(name);
    for (const [, id] of html.matchAll(/\sid="([^"]*)"/gu)) ids.add(id!);
  }
  return { elements, classes, ids };
}

/** Whether the screens have an element a compound selector can match: its element name, classes and id are all used. */
function usedBy(compound: string, used: ReturnType<typeof usedNames>): boolean {
  const element = /^[a-z][a-z0-9]*/u.exec(compound)?.[0];
  if (element !== undefined && !used.elements.has(element)) return false;
  for (const [, name] of compound.matchAll(/\.(-?[A-Za-z_][\w-]*)/gu)) if (!used.classes.has(name!)) return false;
  for (const [, id] of compound.matchAll(/#(-?[A-Za-z_][\w-]*)/gu)) if (!used.ids.has(id!)) return false;
  return true;
}

/** Icons, which mostly sit beside their words or decorate them; this check is about words. */
const ICONS = /^svg\b|\[data-icon\]/u;

/**
 * The fills rules give the elements a class or id names, by that compound selector, such as `#mainNav` or `.card.featured`: one
 * colour, or `unknown` when a rule gives a picture, a gradient or a computed colour, or when rules give it different fills, as
 * @media rules often do.
 */
function fillsByCompound(rules: readonly StyleRule[], colors: ProjectDesignTokens["colors"], inks: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  const fills = new Map<string, string>();
  for (const rule of rules) {
    const written = rule.declarations.get("background-color") ?? rule.declarations.get("background");
    if (written === undefined && !rule.declarations.has("background-image")) continue;
    // A rule that clears a fill, often in @media, leaves the element on whatever is behind it.
    const background = fillOf(rule.declarations);
    const fill = rule.declarations.has("background-image") || background === undefined ? undefined : resolveColor(background, colors, inks)?.color;
    for (const selector of rule.selector.split(",")) {
      const compound = lastCompound(selector);
      if (!/[.#]/u.test(compound)) continue;
      const known = fills.get(compound);
      fills.set(compound, fill === undefined || (known !== undefined && known !== fill) ? "unknown" : fill);
    }
  }
  return fills;
}

/**
 * The fill around a rule's words, from the nearest compound of its selector that another rule fills, as `.card .title` takes
 * `.card`'s: a colour, `unknown`, or undefined when nothing around them is filled and they sit on the background or a surface.
 * Selectors that disagree make it `unknown`.
 */
function enclosingFill(selectors: readonly string[], fills: ReadonlyMap<string, string>): string | undefined {
  const found = selectors.map((selector) => selector.split(/\s*[\s>+~]\s*/u).reverse().map((compound) => fills.get(compound)).find((fill) => fill !== undefined));
  return found.every((fill) => fill === found[0]) ? found[0] : "unknown";
}

/** A declared fill as written: `background-color`, or a `background` that is one colour; none when transparent or unset. */
function fillOf(declarations: ReadonlyMap<string, string>): string | undefined {
  const background = declarations.get("background-color") ?? declarations.get("background");
  return background === undefined || /^(?:none|transparent|inherit|initial|unset)$/iu.test(background.trim()) ? undefined : background;
}

/** A selector short enough to name in a reply. */
function short(selector: string): string {
  const flat = selector.replace(/\s+/gu, " ").trim();
  return flat.length <= 60 ? flat : `${flat.slice(0, 57)}…`;
}

/** The last compound of one selector: what it styles, such as `a.nav-link` in `nav > a.nav-link`. */
function lastCompound(selector: string): string {
  return selector.trim().split(/\s*[\s>+~]\s*/u).at(-1) ?? "";
}

/**
 * What one rule's or element's words would show: their colour on the fill the same declarations give, or, with none, on both the
 * background and the surface, warned only when neither reads. Undefined when they read or cannot be measured.
 */
function declarationsWarning(declarations: ReadonlyMap<string, string>, colors: ProjectDesignTokens["colors"],
  inks: Readonly<Record<string, string>>, heading: boolean, around: string | undefined): string | undefined {
  const written = declarations.get("color");
  // Words the same declarations hide, such as a form's error until it shows, are not on the screen.
  if (written === undefined || declarations.has("background-image") || /^none\b/u.test(declarations.get("display") ?? "")
    || /^hidden\b/u.test(declarations.get("visibility") ?? "")) return undefined;
  const resolved = resolveColor(written, colors, inks);
  if (resolved === undefined) return undefined;
  const { color, ink } = resolved;
  const need = heading || isLarge(declarations) ? PROJECT_DESIGN_CONTRAST.large : PROJECT_DESIGN_CONTRAST.words;
  const what = need === PROJECT_DESIGN_CONTRAST.large ? "large words need" : "words need";
  const background = fillOf(declarations);
  if (background !== undefined) {
    const fill = resolveColor(background, colors, inks)?.color;
    if (fill === undefined) return undefined;
    const measured = projectDesignContrastRatio(color, fill);
    return measured < need ? `color ${written.trim()} ${color} on its background ${background.trim()} ${fill} is ${ratio(measured)}; ${what} ${need}:1.` : undefined;
  }
  if (around === "unknown") return undefined;
  if (around !== undefined) {
    const measured = projectDesignContrastRatio(color, around);
    return measured < need ? `color ${written.trim()} ${color} on the fill around it ${around} is ${ratio(measured)}; ${what} ${need}:1.` : undefined;
  }
  // ADR-485: an ink names the fill it reads on, which an enclosing element gives; so do words in a fill's own colour, or white or
  // black, written for a darker or lighter fill around them.
  if (ink || [colors.background, colors.surface, "#ffffff", "#000000"].includes(color)) return undefined;
  const onBackground = projectDesignContrastRatio(color, colors.background);
  const onSurface = projectDesignContrastRatio(color, colors.surface);
  if (Math.max(onBackground, onSurface) >= need) return undefined;
  return `color ${written.trim()} ${color} is ${ratio(onBackground)} on the background and ${ratio(onSurface)} on a surface; ${what} ${need}:1.`;
}

/** Whether declarations make their words large: a font size of 24px, or 18.66px bold, at a 16px root. */
function isLarge(declarations: ReadonlyMap<string, string>): boolean {
  const size = declarations.get("font-size");
  if (size === undefined) return false;
  const first = /(?:clamp\(\s*)?(\d+(?:\.\d+)?)(px|rem|em)\b/u.exec(size);
  if (first === null) return false;
  const pixels = Number(first[1]) * (first[2] === "px" ? 1 : 16);
  const weight = declarations.get("font-weight")?.trim() ?? "";
  return large(pixels, weight === "bold" || weight === "bolder" || Number(weight) >= 700);
}

/**
 * A colour the design names as a token, an ink (`--design-on-<fill>`), #hex, white or black, as #rrggbb, and whether it is an ink;
 * anything else cannot be measured.
 */
function resolveColor(written: string, colors: ProjectDesignTokens["colors"], inks: Readonly<Record<string, string>>):
  { readonly color: string; readonly ink: boolean } | undefined {
  const value = written.trim().toLowerCase().replace(/\s*!important$/u, "");
  const token = /^var\(\s*--design-(on-)?([a-z]+)\s*(?:,[^()]*)?\)$/u.exec(value);
  if (token !== null) {
    const name = token[2]!;
    if (!Object.hasOwn(colors, name)) return undefined;
    return token[1] === undefined ? { color: colors[name as ProjectDesignColor], ink: false } : { color: inks[name]!, ink: true };
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/u.exec(value);
  if (hex !== null) return { color: hex[1]!.length === 6 ? `#${hex[1]}` : `#${[...hex[1]!].map((digit) => digit + digit).join("")}`, ink: false };
  return value === "white" ? { color: "#ffffff", ink: false } : value === "black" ? { color: "#000000", ink: false } : undefined;
}

/** A canonical attribute value as written: its five escapes undone. */
function decodeAttribute(value: string): string {
  return value.replace(/&(?:quot|#39|lt|gt|amp);/gu, (entity) => ({ "&quot;": "\"", "&#39;": "'", "&lt;": "<", "&gt;": ">", "&amp;": "&" })[entity]!);
}

/** The style rules of a canonical stylesheet, nested and inside @media, @supports, @container, @layer and @scope; keyframes are not words. */
export function styleRules(css: string): StyleRule[] {
  const rules: StyleRule[] = [];
  const walk = (text: string): void => {
    for (const { prelude, body } of blocksOf(text)) {
      if (prelude.startsWith("@")) {
        if (/^@(?:media|supports|container|layer|scope|starting-style)\b/iu.test(prelude)) walk(body);
        continue;
      }
      rules.push({ selector: prelude, declarations: declarationsOf(body) });
      walk(body);
    }
  };
  walk(css);
  return rules;
}

/** The `prelude { body }` blocks at the top of a stylesheet or a block's body; the declarations between them are skipped. */
function blocksOf(text: string): { readonly prelude: string; readonly body: string }[] {
  const blocks: { prelude: string; body: string }[] = [];
  let depth = 0, start = 0, open = 0, parens = 0;
  let quote: string | undefined;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]!;
    if (quote !== undefined) { if (character === quote) quote = undefined; continue; }
    if (character === "\"" || character === "'") { quote = character; continue; }
    if (character === "(") parens += 1;
    else if (character === ")") parens = Math.max(0, parens - 1);
    if (parens > 0) continue;
    if (character === "{") {
      if (depth === 0) open = index;
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        blocks.push({ prelude: text.slice(start, open).trim(), body: text.slice(open + 1, index) });
        start = index + 1;
      }
    } else if (character === ";" && depth === 0) start = index + 1;
  }
  return blocks;
}

/** A block body's own declarations by property, lower-cased; a nested block and its selector are not declarations. */
function declarationsOf(body: string): ReadonlyMap<string, string> {
  const declarations = new Map<string, string>();
  let depth = 0, start = 0, parens = 0;
  let quote: string | undefined;
  const take = (end: number): void => {
    const text = body.slice(start, end);
    const colon = text.indexOf(":");
    if (colon > 0) declarations.set(text.slice(0, colon).trim().toLowerCase(), text.slice(colon + 1).trim());
  };
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (quote !== undefined) { if (character === quote) quote = undefined; continue; }
    if (character === "\"" || character === "'") { quote = character; continue; }
    if (character === "(") parens += 1;
    else if (character === ")") parens = Math.max(0, parens - 1);
    if (parens > 0) continue;
    if (character === "{") depth += 1;
    else if (character === "}") { depth -= 1; if (depth === 0) start = index + 1; }
    else if (character === ";" && depth === 0) { take(index); start = index + 1; }
  }
  if (depth === 0) take(body.length);
  return declarations;
}
