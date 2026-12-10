/**
 * ADR-486: imports design templates from open-source HTML templates into service/design-templates. Each template in
 * service/design-templates/imports.json names its source (an upstream repository at a pinned commit, under a licence that lets
 * Orchestra ship and adapt it), the pages that become its screens and how their links join them. The importer reads a local
 * checkout of each source as data, with jsdom and PostCSS; nothing from the checkout runs and nothing is fetched.
 *
 * - The stylesheet keeps only the rules some page of the template uses; @import, @font-face, other engines' fallbacks and
 *   unused custom properties, keyframes and @property rules go.
 * - Every colour becomes a mix of the design's tokens, measured against the template's own palette (its background, text,
 *   primary and accent colours): neutrals mix the text into the background, other colours mix their role's token towards the
 *   background or the text. The original look survives on a theme like it, and any theme restyles it. Words on a filled colour
 *   take that colour's ink (--design-on-<colour>).
 * - Placeholder words the manifest's `text` names, such as lorem ipsum, become its words, one for each place in page order.
 * - Fonts become the design's body and heading fonts; pictures, videos and maps become placeholders and charts a row of bars;
 *   scripts, forms, frames and attributes a design does not take go; links named in the manifest go to screens; class names lose
 *   the characters a design's stylesheet cannot escape.
 * - ADR-488: each placeholder of a shape generate_image draws is a picture slot, data-picture="picture-<n>" with a label saying what
 *   it shows and data-ratio, which a design Task fills with a generated picture; the manifest's `slots` may say both where the page
 *   does not. Strips, such as logos and store badges, stay decorative. ADR-489: so is a licensed illustration that says what it
 *   shows, its shape from its drawing's box; a design Task's picture replaces the drawing.
 *
 * The domain tests check every result with the design scanner. Usage, from the repository root:
 *   node scripts/import-design-templates.mjs --checkout <source>=<path> [--checkout ...] [--only <id>,<id>]
 * then run node scripts/generate-design-templates.mjs.
 */
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import postcss from "postcss";
import { parseColor, toOklab, toOklch } from "./lib/design-theme-colors.mjs";
import { expandTemplateScreen, readTemplateText } from "./lib/design-template-partials.mjs";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const ROOT = "service/design-templates";
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;

/** The HTML elements, input types and attributes a design takes (service/src/domain/project-design-html.ts). */
const HTML_ELEMENTS = new Set(["a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "blockquote", "br", "button", "caption", "cite", "code",
  "col", "colgroup", "data", "dd", "del", "details", "dfn", "dialog", "div", "dl", "dt", "em", "fieldset", "figcaption", "figure", "footer", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hgroup", "hr", "i", "img", "input", "ins", "kbd", "label", "legend", "li", "main", "mark", "menu", "meter", "nav", "ol",
  "optgroup", "option", "output", "p", "pre", "progress", "q", "rp", "rt", "ruby", "s", "samp", "search", "section", "select", "small", "span", "strong",
  "sub", "summary", "sup", "table", "tbody", "td", "textarea", "tfoot", "th", "thead", "time", "tr", "u", "ul", "var", "wbr"]);
const SVG_ELEMENTS = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs", "lineargradient", "radialgradient",
  "stop", "clippath", "mask", "pattern", "symbol", "use", "title", "desc", "text", "tspan"]);
const GLOBAL_ATTRIBUTES = new Set(["id", "class", "style", "title", "lang", "dir", "role", "hidden", "tabindex", "translate", "inert"]);
const ELEMENT_ATTRIBUTES = {
  a: ["href"], img: ["alt", "width", "height"], input: ["type", "value", "placeholder", "checked", "disabled", "readonly", "required", "name", "min", "max",
    "step", "size", "maxlength", "minlength", "autocomplete", "pattern"], button: ["type", "disabled", "name", "value"], select: ["multiple", "disabled", "size",
    "name", "required"], option: ["value", "selected", "disabled", "label"], optgroup: ["label", "disabled"], textarea: ["rows", "cols", "placeholder", "disabled",
    "readonly", "maxlength", "minlength", "name", "required", "wrap"], label: ["for"], td: ["colspan", "rowspan", "headers"], th: ["colspan", "rowspan",
    "headers", "scope", "abbr"], col: ["span"], colgroup: ["span"], ol: ["start", "reversed", "type"], li: ["value"], time: ["datetime"], data: ["value"],
  progress: ["value", "max"], meter: ["value", "min", "max", "low", "high", "optimum"], details: ["open", "name"], del: ["datetime"], ins: ["datetime"],
  fieldset: ["disabled", "name"], output: ["for", "name"],
};
const INPUT_TYPES = new Set(["text", "email", "password", "search", "tel", "url", "number", "checkbox", "radio", "range", "date", "time", "month", "week",
  "datetime-local", "color", "button", "submit", "reset", "hidden"]);
const SVG_ATTRIBUTES = new Set(["viewbox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr", "d", "points",
  "dx", "dy", "rotate", "textlength", "lengthadjust", "pathlength", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap",
  "stroke-linejoin", "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "stroke-miterlimit", "opacity", "transform", "offset", "stop-color",
  "stop-opacity", "gradientunits", "gradienttransform", "spreadmethod", "clip-path", "clippathunits", "clip-rule", "mask", "maskunits", "maskcontentunits",
  "patternunits", "patterncontentunits", "patterntransform", "preserveaspectratio", "vector-effect", "text-anchor", "dominant-baseline", "font-size",
  "font-weight", "font-style", "letter-spacing", "overflow", "display", "visibility", "color", "paint-order", "shape-rendering", "focusable", "href", "id",
  "class", "style", "role", "lang", "tabindex"]);
/** SVG attributes that hold a colour, which becomes a declaration of the element's style. */
const SVG_COLOUR_ATTRIBUTES = new Set(["fill", "stroke", "stop-color", "color"]);
/** Elements that are never drawn or need what a design does not run. */
const DROPPED_ELEMENTS = "script, noscript, style, link, meta, base, template, object, embed, source, track, audio, head";

/** CSS colour keywords that compiled stylesheets use, as sRGB. */
const NAMED_COLOURS = { white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", blue: "#0000ff", gray: "#808080", grey: "#808080",
  silver: "#c0c0c0", orange: "#ffa500", yellow: "#ffff00", purple: "#800080", pink: "#ffc0cb", navy: "#000080", teal: "#008080", maroon: "#800000",
  olive: "#808000", lime: "#00ff00", aqua: "#00ffff", fuchsia: "#ff00ff" };
const COLOUR = /#[0-9a-f]{3,8}(?![\w-])|(?<![\w-])(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch|color)\((?:[^()]|\([^()]*\))*\)|(?<![\w-])(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple|pink|navy|teal|maroon|olive|lime|aqua|fuchsia)(?![\w-])/giu;
/** How little chroma makes a colour a neutral, mixed from the text into the background. */
const NEUTRAL_CHROMA = 0.045;
/** Placeholders and inks the imported markup uses, after the template's own rules. */
const IMPORT_CSS = `/* Orchestra (ADR-486): picture and chart placeholders, which the template's own classes size and hide, and the ink for words on a
   filled colour. A placeholder takes its picture's own width and shape when the template held the picture. */
:where(.tpl-art) {
  display: block;
  width: var(--tpl-width, 100%);
  min-width: 2rem;
  max-width: 100%;
  aspect-ratio: var(--tpl-ratio, 4 / 3);
  background: linear-gradient(135deg, color-mix(in oklab, var(--design-primary) 45%, var(--design-background)), color-mix(in oklab, var(--design-accent) 40%, var(--design-background)));
}
:where(.tpl-chart) {
  display: flex;
  align-items: flex-end;
  gap: 3%;
  height: 100%;
  min-height: 2.5rem;
}
:where(.tpl-chart) > span {
  flex: 1;
  border-radius: 4px 4px 0 0;
  background: color-mix(in oklab, var(--design-primary) 75%, var(--design-background));
}
:where(.tpl-art.tpl-round) {
  aspect-ratio: 1 / 1;
}
.tpl-on-primary.tpl-on-primary { color: var(--design-on-primary); }
.tpl-on-accent.tpl-on-accent { color: var(--design-on-accent); }
.tpl-on-danger.tpl-on-danger { color: var(--design-on-danger); }`;
const CHART_BARS = [38, 52, 45, 61, 55, 68, 63, 74, 70, 83, 77, 91];
/** Font Awesome icons, which a remote script draws, as the Lucide icons a design places by name; brands become generic marks. */
const FONT_AWESOME = { bars: "menu", xmark: "x", times: "x", plus: "plus", minus: "minus", check: "check", circle: "circle", trophy: "trophy",
  "shopping-cart": "shopping-cart", "cart-shopping": "shopping-cart", "paper-plane": "send", "mobile-alt": "smartphone", "mobile-screen-button": "smartphone",
  "map-marked-alt": "map", "map-marker-alt": "map-pin", lock: "lock", laptop: "laptop", envelope: "mail", phone: "phone", "arrow-right": "arrow-right",
  "arrow-left": "arrow-left", "chevron-down": "chevron-down", "chevron-right": "chevron-right", heart: "heart", star: "star", download: "download",
  "external-link-alt": "external-link", user: "user", users: "users", search: "search", camera: "camera", calendar: "calendar", clock: "clock",
  twitter: "at-sign", "x-twitter": "at-sign", "facebook-f": "thumbs-up", facebook: "thumbs-up", "linkedin-in": "briefcase", linkedin: "briefcase",
  instagram: "camera", github: "code", "github-alt": "code", dribbble: "palette", youtube: "play", };
const ICON_CSS = `svg[data-icon] {
  width: 1em;
  height: 1em;
  vertical-align: -0.125em;
}
.tpl-icon-badge {
  display: inline-grid;
  place-items: center;
  width: 2em;
  height: 2em;
  border-radius: 999px;
  background: var(--design-primary);
  color: var(--design-on-primary);
}
.tpl-icon-badge > svg[data-icon] {
  width: 0.9em;
  height: 0.9em;
}`;
const PICTURE = "linear-gradient(135deg, color-mix(in oklab, var(--design-primary) 45%, var(--design-background)), color-mix(in oklab, var(--design-accent) 40%, var(--design-background)))";
const SCRIM = "linear-gradient(color-mix(in oklab, var(--design-text) 60%, transparent), color-mix(in oklab, var(--design-text) 60%, transparent))";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

const args = process.argv.slice(2);
const checkouts = new Map();
let only;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--checkout") {
    const [key, path] = (args[++index] ?? "").split(/=(.*)/su);
    checkouts.set(key, resolve(path ?? ""));
  } else if (args[index] === "--only") {
    only = new Set((args[++index] ?? "").split(","));
  } else {
    throw new Error(`IMPORT_ARGUMENT_UNKNOWN: ${args[index]}`);
  }
}

/** Imports one template into its folder, replacing what an earlier import wrote there. */
async function importTemplate(template, source, checkout, licence) {
  if (!NAME.test(template.id)) throw new Error(`IMPORT_ID_INVALID: ${template.id}`);
  // Words replace placeholder words only on a page the importer converts, with something to say in each place.
  for (const entry of template.text ?? []) {
    const screen = template.screens.find(({ id }) => id === entry.screen);
    if (screen === undefined || screen.adaptedScreen === true || typeof entry.from !== "string" || entry.from.trim() === "" || !Array.isArray(entry.to)
      || entry.to.length === 0 || entry.to.some((words) => typeof words !== "string" || words.trim() === "")) {
      throw new Error(`IMPORT_TEXT_INVALID: ${template.id} ${JSON.stringify(entry).slice(0, 80)}`);
    }
  }
  const pages = [];
  const authored = new Map();
  const adaptationFolder = `${ROOT}/adaptations/${template.id}`;
  for (const screen of template.screens) {
    if (!NAME.test(screen.id)) throw new Error(`IMPORT_SCREEN_ID_INVALID: ${template.id}`);
    if (screen.adaptedScreen === true) {
      // Source-backed editions retain their upstream page credit. Additional screens have no upstream page.
      if (screen.page !== undefined) await access(inside(checkout, screen.page));
      const markup = await readTemplateText(`${adaptationFolder}/${screen.id}.html`);
      authored.set(screen.id, { ...screen, html: await expandTemplateScreen(adaptationFolder, markup) });
      continue;
    }
    const file = inside(checkout, screen.page);
    const dom = new JSDOM(await readFile(file, "utf8"));
    if (template.illustrations !== undefined) inlineIllustrations(dom.window.document, template.illustrations, checkout, screen.page);
    pages.push({ screen, file, dom });
  }
  const converted = await convertUpstreamPages(pages, template, checkout);
  const byId = new Map([...authored, ...converted.screens.map((screen) => [screen.id, screen])]);
  const screens = template.screens.map(({ id }) => byId.get(id));
  const adaptation = template.staticStyles ? (await readTemplateText(`${adaptationFolder}.css`)).trim() : "";
  const stylesheet = `${noticeRule(source, licence)}\n\n${converted.css}${screens.some(({ html }) => html.includes("data-icon=")) ? `${ICON_CSS}\n` : ""}${adaptation ? `\n${adaptation}\n` : ""}`;
  const folder = `${ROOT}/${template.id}`;
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const meta = {
    id: template.id, name: template.name, summary: template.summary, fits: template.fits, device: template.device, theme: template.theme,
    screens: screens.map(({ id, title }) => ({ id, title })),
    ...(template.look === undefined ? {} : { look: template.look }),
    source: { key: template.source, name: source.name, url: source.url, licence: source.licence, commit: source.commit,
      pages: template.screens.flatMap(({ page }) => page === undefined ? [] : [page]) },
  };
  await writeFile(`${folder}/template.json`, `${JSON.stringify(meta, null, 2)}\n`);
  await writeFile(`${folder}/style.css`, stylesheet);
  for (const screen of screens) await writeFile(`${folder}/${screen.id}.html`, `${screen.html}\n`);
  return { screens: screens.length, css: Buffer.byteLength(stylesheet), html: screens.reduce((sum, { html }) => sum + Buffer.byteLength(html), 0) };
}

/** Convert the pages still drawn from upstream HTML and keep only the CSS that serves those pages. */
async function convertUpstreamPages(pages, template, checkout) {
  if (pages.length === 0) return { screens: [], css: "" };
  const sheets = new Map();
  for (const { file, dom } of pages) {
    for (const node of dom.window.document.querySelectorAll('link[rel~="stylesheet"][href], style')) {
      if (node.localName === "style") {
        sheets.set(`${file}#${sheets.size}`, node.textContent);
        continue;
      }
      const href = node.getAttribute("href");
      // Remote stylesheets, such as web fonts and CDN copies, are never fetched.
      if (/^(?:[a-z]+:)?\/\//iu.test(href)) continue;
      const path = href.startsWith("/") ? inside(checkout, `${template.root ?? "."}${href}`) : inside(dirname(file), href);
      if (!sheets.has(path)) sheets.set(path, await readFile(path, "utf8"));
    }
  }
  const css = postcss.parse([...sheets.values()].join("\n"));
  const documents = pages.map(({ dom }) => dom.window.document);
  const variables = customProperties(css);
  const palette = Object.fromEntries(Object.entries(template.palette).map(([role, value]) => [role, colourOf(resolveVariables(value, variables))]));
  for (const role of ["background", "text", "primary"]) if (palette[role] === undefined) throw new Error(`IMPORT_PALETTE_INVALID: ${template.id} names no ${role}`);
  purge(css, documents);
  const tokens = new Tokenizer(palette, template.fonts ?? {}, variables);
  const pairs = tokens.stylesheet(css);
  pairs.dataAttributes = new Set();
  css.walkRules((rule) => { for (const match of rule.selector.matchAll(/\[(data-[\w-]+)/gu)) pairs.dataAttributes.add(match[1].toLowerCase()); });
  const classNames = new ClassNames();
  const screens = await Promise.all(pages.map(async ({ screen, file, dom }) => ({ ...screen,
    html: convertPage(dom.window.document, template, tokens, pairs, classNames, await pictureSizes(dom.window.document, file, checkout), screen.id) })));
  // ADR-488: every slot the manifest describes is one the pages hold, so a mistyped override fails here rather than doing nothing.
  const marked = new Set(screens.flatMap(({ id, html }) => [...html.matchAll(/data-picture="([a-z0-9-]+)"/gu)].map((match) => `${id}:${match[1]}`)));
  const unknown = Object.keys(template.slots ?? {}).filter((key) => !marked.has(key));
  if (unknown.length > 0) throw new Error(`IMPORT_SLOT_UNKNOWN: ${template.id} describes ${unknown.join(", ")}, which its pages do not hold`);
  renameSelectors(css, classNames);
  return { screens, css: `${pretty(css)}\n\n${IMPORT_CSS}\n` };
}

/**
 * The source's copyright and permission notice, which its licence asks to travel with every copy, as a custom property the
 * design scanner keeps (it leaves comments out): a design started from the template carries it in its stylesheet.
 */
function noticeRule(source, licence) {
  const where = source.url.replace(/^https:\/\//u, "");
  const text = `Adapted from ${source.name} (${where}, commit ${source.commit.slice(0, 12)}) under the ${source.licence} licence. ${licence}`
    .replace(/\s+/gu, " ").trim();
  return `:root {\n  --template-notice: "${text.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}";\n}`;
}

/** ADR-488: the slot shape nearest a picture's width and height, or undefined for a strip, such as a logo, that none draws well. */
function nearestRatio(width, height) {
  const ratio = width / height;
  if (ratio > 2.2 || ratio < 1 / 2.2) return undefined;
  const shapes = [["1:1", 1], ["4:3", 4 / 3], ["3:4", 3 / 4], ["16:9", 16 / 9], ["9:16", 9 / 16]];
  return shapes.reduce((best, shape) => Math.abs(Math.log(ratio / shape[1])) < Math.abs(Math.log(ratio / best[1])) ? shape : best)[0];
}

/** ADR-488: a picture's shape from its layout classes when its size is unknown: square, video and fractional aspect classes, maps and videos. */
function layoutRatio(classes, element) {
  if (/(?:^|\s)(?:aspect-square|size-\d+)(?:\s|$)/u.test(classes)) return "1:1";
  if (/(?:^|\s)aspect-video(?:\s|$)/u.test(classes) || element === "iframe" || element === "video") return "16:9";
  const fraction = /(?:^|\s)aspect-\[?(\d+)\/(\d+)\]?(?:\s|$)/u.exec(classes);
  return fraction === null ? undefined : nearestRatio(Number(fraction[1]), Number(fraction[2]));
}

/**
 * ADR-488: what a picture shows: its own alternative text when that says something, else the nearest heading in its card, then the
 * nearest name or line, leaving out hidden words and button labels, else what kind of picture it is. A strip is a logo.
 */
function pictureLabel(node, round, strip) {
  const own = (node.getAttribute("alt") ?? node.getAttribute("title") ?? "").replace(/\s+/gu, " ").trim();
  if (/[A-Za-z]{2}/u.test(own) && own.toLowerCase() !== "picture") return own;
  if (strip) return "Logo";
  const words = (element) => (element.textContent ?? "").replace(/\s+/gu, " ").trim();
  const hidden = (element) => element.closest("button, [aria-hidden='true'], .sr-only, .visually-hidden, .d-none") !== null;
  // Badges such as "New" or "3 left" name no picture, so a line tells only with five letters or more.
  const telling = (element) => !element.contains(node) && !hidden(element)
    && element.querySelector("img, video, iframe, h1, h2, h3, h4, h5, h6, p, div") === null
    && (words(element).match(/[A-Za-z]/gu) ?? []).length >= 5 && words(element).length <= 60;
  for (let ancestor = node.parentElement, depth = 0; ancestor !== null && depth < 4; ancestor = ancestor.parentElement, depth += 1) {
    const named = [...ancestor.querySelectorAll("h1, h2, h3, h4, h5, h6, figcaption, strong, b")].find(telling)
      ?? [...ancestor.querySelectorAll("p, span, a, div")].find(telling);
    if (named !== undefined) return words(named);
  }
  return node.localName === "iframe" ? "Map" : round ? "Portrait" : "Picture";
}

/** The width and height of each picture a page holds in its own folder, read from the file's header; others are left out. */
async function pictureSizes(document, file, checkout) {
  const sizes = new Map();
  for (const node of document.querySelectorAll("img[src]")) {
    const src = node.getAttribute("src");
    if (/^(?:[a-z]+:)?\/\//iu.test(src) || src.startsWith("data:")) continue;
    try {
      const size = pictureSize(await readFile(src.startsWith("/") ? inside(checkout, `.${src}`) : inside(dirname(file), src.split(/[?#]/u)[0])));
      if (size !== undefined) sizes.set(node, size);
    } catch {
      // A picture the checkout does not hold keeps the placeholder's own shape.
    }
  }
  return sizes;
}

/** A PNG, GIF, JPEG or SVG picture's width and height in pixels, from its header. */
function pictureSize(bytes) {
  if (bytes.length > 24 && bytes.readUInt32BE(0) === 0x89504e47) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (bytes.length > 10 && bytes.toString("latin1", 0, 3) === "GIF") return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 9 < bytes.length;) {
      if (bytes[at] !== 0xff) return undefined;
      const marker = bytes[at + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) };
      at += 2 + bytes.readUInt16BE(at + 2);
    }
    return undefined;
  }
  const text = bytes.toString("utf8", 0, Math.min(bytes.length, 4096));
  const svg = /<svg\b[^>]*>/u.exec(text)?.[0];
  if (svg === undefined) return undefined;
  const box = /viewBox="[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)"/u.exec(svg);
  const width = Number(/\swidth="([\d.]+)(?:px)?"/u.exec(svg)?.[1] ?? box?.[1]);
  const height = Number(/\sheight="([\d.]+)(?:px)?"/u.exec(svg)?.[1] ?? box?.[2]);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Embed only the small, licensed vector drawings named in the manifest. Read their pinned Git blobs as inert data;
 * the normal element, paint and attribute conversion and design scanner apply to each drawing. */
function inlineIllustrations(document, names, checkout, page) {
  let index = 0;
  for (const image of document.querySelectorAll("img[src]")) {
    const name = image.getAttribute("src");
    if (!names.includes(name)) continue;
    if (!/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.svg$/u.test(name)) throw new Error("IMPORT_SVG_PATH_INVALID");
    const blob = page.slice(0, page.lastIndexOf("/") + 1) + name;
    const xml = execFileSync("git", ["-C", checkout, "show", `HEAD:${blob}`], { encoding: "utf8", maxBuffer: 64 * 1024 });
    const svg = new JSDOM(xml, { contentType: "image/svg+xml" }).window.document.documentElement;
    if (svg.namespaceURI !== "http://www.w3.org/2000/svg" || svg.localName !== "svg") throw new Error(`IMPORT_SVG_INVALID: ${blob}`);
    const draw = document.importNode(svg, true);
    const prefix = `illustration-${++index}-`;
    for (const node of [draw, ...draw.querySelectorAll("*")]) {
      if (!SVG_ELEMENTS.has(node.localName.toLowerCase())) throw new Error(`IMPORT_SVG_ELEMENT_INVALID: ${blob}`);
      if (node.id) node.id = prefix + node.id;
      for (const attribute of [...node.attributes]) {
        if (attribute.value.includes("url(#")) node.setAttribute(attribute.name,
          attribute.value.replace(/url\(#([\w:.-]+)\)/gu, (_whole, id) => `url(#${prefix}${id})`));
        if (["href", "xlink:href"].includes(attribute.name) && attribute.value.startsWith("#")) {
          node.setAttribute(attribute.name, "#" + prefix + attribute.value.slice(1));
        }
      }
    }
    draw.setAttribute("class", [image.className, "tpl-illustration"].filter(Boolean).join(" "));
    if (image.alt) { draw.setAttribute("role", "img"); draw.setAttribute("aria-label", image.alt); }
    else { draw.removeAttribute("role"); draw.removeAttribute("aria-label"); draw.setAttribute("aria-hidden", "true"); }
    image.replaceWith(draw);
  }
}

/** A path inside a folder; anything that leaves it is refused. */
function inside(folder, path) {
  const target = resolve(folder, path);
  if (target !== folder && !target.startsWith(folder + sep)) throw new Error(`IMPORT_PATH_OUTSIDE: ${path}`);
  return target;
}

/** The custom properties the stylesheet declares, by name, with the first value each takes. */
function customProperties(root) {
  const found = new Map();
  root.walkDecls((declaration) => { if (declaration.prop.startsWith("--") && !found.has(declaration.prop)) found.set(declaration.prop, declaration.value); });
  return found;
}

/** A palette entry as a colour: a CSS colour or var(--name) of one the stylesheet declares. */
function resolveVariables(value, variables, depth = 0) {
  const match = /^var\((--[\w-]+)\)$/u.exec(value.trim());
  if (match === null) return value;
  if (depth > 8 || !variables.has(match[1])) throw new Error(`IMPORT_PALETTE_INVALID: ${value}`);
  return resolveVariables(variables.get(match[1]), variables, depth + 1);
}

/** Parses any CSS colour the importer meets into sRGB with alpha; undefined for currentcolor and the like. */
function colourOf(text) {
  const value = text.trim().toLowerCase();
  if (value === "transparent") return { r: 0, g: 0, b: 0, alpha: 0 };
  if (NAMED_COLOURS[value] !== undefined) return parseColor(NAMED_COLOURS[value]);
  if (value.startsWith("oklab(")) {
    const [main, alphaText] = value.slice(6, -1).split("/").map((part) => part.trim());
    const [L, a, b] = main.split(/[\s,]+/u).map((part, index) => part.endsWith("%") ? Number(part.slice(0, -1)) / (index === 0 ? 100 : 250) : Number(part));
    const alpha = alphaText === undefined ? 1 : alphaText.endsWith("%") ? Number(alphaText.slice(0, -1)) / 100 : Number(alphaText);
    return { ...fromOklabColour(L, a, b), alpha };
  }
  // The legacy rgba(r, g, b, a) and hsla() forms take their alpha after a slash.
  const legacy = /^(rgba?|hsla?)\(([^,()]+),([^,()]+),([^,()]+),([^,()]+)\)$/u.exec(value);
  try {
    return parseColor(legacy === null ? value : `${legacy[1]}(${legacy[2].trim()} ${legacy[3].trim()} ${legacy[4].trim()} / ${legacy[5].trim()})`);
  } catch {
    throw new Error(`IMPORT_COLOUR_UNREAD: ${text}`);
  }
}

/** An OKLab colour in sRGB through the shared helpers' OKLCH path. */
function fromOklabColour(L, a, b) {
  const C = Math.hypot(a, b);
  const h = (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
  return parseColor(`oklch(${L} ${C} ${h})`);
}

/** Drops the rules no page uses, the at-rules a design never takes, and what that leaves empty or unused. */
function purge(root, documents) {
  const matches = (selector) => {
    const test = matchable(selector);
    if (test === "") return true;
    try {
      return documents.some((document) => document.querySelector(test) !== null);
    } catch {
      return true;
    }
  };
  const drop = [];
  root.walkAtRules((rule) => {
    const name = rule.name.toLowerCase();
    if (["import", "font-face", "charset", "namespace", "page", "-ms-viewport", "viewport"].includes(name)) drop.push(rule);
  });
  drop.forEach((rule) => rule.remove());
  // Chromium, which draws designs, has every feature these conditions test for; fallbacks for other engines go.
  const supports = [];
  root.walkAtRules("supports", (rule) => { supports.push(rule); });
  for (const rule of supports.reverse()) {
    if (/color-mix\(|gradient\(in |-webkit-hyphens|-moz-orient|margin-trim/iu.test(rule.params)) {
      if (/-webkit-hyphens|-moz-orient|margin-trim/iu.test(rule.params)) rule.remove();
      else rule.replaceWith(rule.nodes ?? []);
    }
  }
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/iu.test(rule.parent.name)) return;
    const kept = rule.selectors.filter(matches);
    if (kept.length === 0) rule.remove();
    else rule.selectors = kept;
  });
  // Custom properties, @property rules and keyframes stay only while something that stays uses them.
  const references = new Set();
  const read = (value) => { for (const match of value.matchAll(/var\(\s*(--[\w-]+)/gu)) references.add(match[1]); };
  root.walkDecls((declaration) => { if (!declaration.prop.startsWith("--")) read(declaration.value); });
  for (const document of documents) for (const node of document.querySelectorAll("[style]")) read(node.getAttribute("style"));
  for (let size = -1; size !== references.size;) {
    size = references.size;
    root.walkDecls((declaration) => { if (declaration.prop.startsWith("--") && references.has(declaration.prop)) read(declaration.value); });
  }
  root.walkDecls((declaration) => { if (declaration.prop.startsWith("--") && !references.has(declaration.prop)) declaration.remove(); });
  root.walkAtRules("property", (rule) => { if (!references.has(rule.params.trim())) rule.remove(); });
  const animations = new Set();
  root.walkDecls(/^(?:-webkit-)?animation(?:-name)?$/iu, (declaration) => {
    for (const word of declaration.value.split(/[\s,]+/u)) animations.add(word);
  });
  root.walkAtRules(/keyframes$/iu, (rule) => { if (!animations.has(rule.params.trim())) rule.remove(); });
  // Rules and blocks left with nothing in them go, innermost first.
  for (let removed = true; removed;) {
    removed = false;
    root.walk((node) => {
      if ((node.type === "rule" || (node.type === "atrule" && node.nodes !== undefined)) && node.nodes.length === 0) {
        node.remove();
        removed = true;
      }
    });
  }
}

/** A selector as the page can test it: without pseudo-elements and the states a page has only when someone uses it. */
function matchable(selector) {
  return selector
    .replace(/::[\w-]+(?:\([^)]*\))?/gu, "")
    .replace(/:(?:before|after|first-line|first-letter)(?![\w-])/gu, "")
    .replace(/:(?:hover|focus|focus-visible|focus-within|active|visited|link|any-link|checked|disabled|enabled|invalid|valid|required|optional|placeholder-shown|read-only|read-write|target|default|indeterminate|autofill|popover-open|open|modal|fullscreen|user-invalid|user-valid|in-range|out-of-range|defined|playing|paused|host|-[a-z]+-[\w-]+)(?![\w-])/gu, "")
    .trim();
}

/** Turns colours into token mixes and fonts into the design's fonts, measured against the template's palette. */
class Tokenizer {
  constructor(palette, fonts, variables) {
    this.palette = palette;
    this.fonts = fonts;
    this.variables = variables;
    this.lab = Object.fromEntries(Object.entries(palette).map(([role, colour]) => [role, toOklab(colour)]));
    this.lch = Object.fromEntries(Object.entries(palette).map(([role, colour]) => [role, toOklch(colour)]));
    // The lighter and the darker of the background and the text: chromatic colours mix towards one or the other.
    const backgroundLighter = this.lab.background.L >= this.lab.text.L;
    this.light = backgroundLighter ? "background" : "text";
    this.dark = backgroundLighter ? "text" : "background";
  }

  /** Each colour of a stylesheet as a token mix, each font as a design font, and each picture as a placeholder; returns the pairs of
   * single-class utilities that put light words on a filled colour. */
  stylesheet(root) {
    const textLight = new Set();
    const fills = new Map();
    root.walkDecls((declaration) => {
      const original = declaration.value;
      declaration.value = this.value(declaration.prop, original);
      const rule = declaration.parent;
      const single = rule?.type === "rule" ? /^\.((?:[\w-]|\\.)+)$/u.exec(rule.selector) : null;
      if (single === null) return;
      const name = unescapeClass(single[1]);
      if (declaration.prop === "color" && this.isLight(original)) textLight.add(name);
      if (/^background(?:-color)?$/u.test(declaration.prop)) {
        const role = this.fillRole(original);
        if (role !== undefined) fills.set(name, role);
      }
    });
    // A rule that fills with a colour and sets light words on it, directly or through its own custom properties (as Bootstrap's
    // buttons do), gives those words that colour's ink.
    root.walkRules((rule) => {
      let role;
      const lights = [];
      rule.each((node) => {
        if (node.type !== "decl") return;
        if (/^background(?:-color)?$|^--[\w-]*(?:-bg|background)$/u.test(node.prop)) role ??= this.fillRoleOfTokens(node.value);
        if ((node.prop === "color" || /^--[\w-]*-color$/u.test(node.prop)) && !/bg|border|shadow|outline|focus|link|placeholder/u.test(node.prop)
          && node.value === "var(--design-background)") lights.push(node);
      });
      if (role !== undefined) for (const node of lights) node.value = `var(--design-on-${role})`;
      // Light words on a photo, which a placeholder replaces, need the photo's darkness: a scrim of the text colour under them.
      const pictures = rule.nodes.filter((node) => node.type === "decl" && /^background(?:-image)?$/u.test(node.prop) && node.value.includes(PICTURE));
      if (role === undefined && lights.some(({ prop }) => prop === "color")) for (const node of pictures) node.value = node.value.replace(PICTURE, `${SCRIM}, ${PICTURE}`);
    });
    return { textLight, fills };
  }

  /** A declaration's value with its colours, pictures and fonts as tokens. */
  value(property, value) {
    const name = property.toLowerCase();
    if (name === "font-family" || (name.startsWith("--") && /font|family/u.test(name) && !/(?:size|weight|feature|variation)/u.test(name))) {
      return this.font(value, name);
    }
    // Pictures are the project's own; a template's own become a placeholder behind content, and nothing elsewhere.
    const text = value.replace(/url\((?:[^()"']|"[^"]*"|'[^']*')*\)/giu, (url) => /^url\(\s*["']?#/u.test(url) ? url
      : /background/u.test(name) && !/^url\(\s*["']?data:/iu.test(url) ? PICTURE : "none");
    return outsideStrings(text, (part) => this.channels(part).replace(COLOUR, (match) => this.colour(match)));
  }

  /** Bootstrap's rgba(var(--bs-primary-rgb), alpha): the channels a custom property holds, as a token mix with that alpha. */
  channels(text) {
    return text.replace(/rgba?\(\s*var\((--[\w-]+)\)\s*(?:,\s*((?:[^()]|\([^()]*\))+))?\)/gu, (whole, name, alpha) => {
      const triplet = this.variables.get(name);
      if (triplet === undefined || !/^\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*$/u.test(triplet)) throw new Error(`IMPORT_COLOUR_UNREAD: ${whole}`);
      const opaque = this.opaque(parseColor(`rgb(${triplet})`));
      if (alpha === undefined || alpha.trim() === "1") return opaque;
      const amount = /^\s*[\d.]+\s*$/u.test(alpha) ? percent(Number(alpha)) : `calc(${alpha.trim()} * 100%)`;
      return `color-mix(in oklab, ${opaque} ${amount}, transparent)`;
    });
  }

  /** One colour as a token mix that keeps its role and its lightness relative to the palette. */
  colour(text) {
    const colour = colourOf(text);
    if (colour.alpha === 0) return "transparent";
    const opaque = this.opaque(colour);
    if (colour.alpha >= 0.995) return opaque;
    return `color-mix(in oklab, ${opaque} ${percent(colour.alpha)}, transparent)`;
  }

  /** An opaque colour as a token mix. */
  opaque(colour) {
    const lab = toOklab(colour);
    const lch = toOklch(colour);
    if (lch.C < NEUTRAL_CHROMA) {
      const share = (this.lab.background.L - lab.L) / (this.lab.background.L - this.lab.text.L);
      return mixOf("text", share, "background");
    }
    const role = this.role(lch);
    const baseL = this.lab[role]?.L ?? 0.62;
    if (Math.abs(lab.L - baseL) < 0.02) return `var(--design-${role})`;
    const end = lab.L > baseL ? this.light : this.dark;
    const towards = this.lab[end];
    return mixOf(role, (towards.L - lab.L) / (towards.L - baseL), end);
  }

  /** The token a chromatic colour belongs to: the primary's hue, the danger hue, or else the accent. */
  role(lch) {
    const near = (role, range) => this.lch[role] !== undefined && hueDistance(lch.h, this.lch[role].h) <= range;
    if (near("primary", 32)) return "primary";
    if (this.lch.danger !== undefined ? near("danger", 24) : hueDistance(lch.h, 27) <= 18) return "danger";
    return "accent";
  }

  /** Whether a colour is words that read light: near white, or as light as the palette's light end. */
  isLight(text) {
    try {
      const colour = colourOf(resolveVariables(text.trim(), this.variables));
      const lab = toOklab(colour);
      return colour.alpha > 0.5 && lab.L >= 0.9 && toOklch(colour).C < 0.08 && this.light === "background";
    } catch {
      return false;
    }
  }

  /** The role a filled background takes when it is strongly that role's colour; undefined for neutrals and tints. */
  fillRole(text) {
    const value = text.trim();
    if (!/^(?:#|rgb|hsl|oklch|oklab|var\()/iu.test(value)) return undefined;
    try {
      const colour = colourOf(resolveVariables(value, this.variables));
      const lch = toOklch(colour);
      if (lch.C < NEUTRAL_CHROMA || colour.alpha < 0.8) return undefined;
      const role = this.role(lch);
      return toOklab(colour).L <= (this.lab[role]?.L ?? 0.62) + 0.12 ? role : undefined;
    } catch {
      return undefined;
    }
  }

  /** The role a tokenized background fills with, when it is that role's colour or mostly it. */
  fillRoleOfTokens(value) {
    const plain = /^var\(--design-(primary|accent|danger)\)$/u.exec(value);
    if (plain !== null) return plain[1];
    const mixed = /^color-mix\(in oklab, var\(--design-(primary|accent|danger)\) (\d+)%, var\(--design-text\)\)$/u.exec(value);
    return mixed !== null && Number(mixed[2]) >= 60 ? mixed[1] : undefined;
  }

  /** A font list as the design's body or heading font, or a monospace stack. */
  font(value, property) {
    if (/mono|consolas|menlo|courier/iu.test(value) || /mono/u.test(property)) return MONO;
    if (this.fonts.heading !== undefined && new RegExp(this.fonts.heading, "iu").test(value)) return "var(--design-heading-font)";
    if (/var\(--[\w-]+\)/u.test(value) && !/,/u.test(value)) return value;
    return "var(--design-font)";
  }
}

/** A token mix: `share` of the first token into the second, rounded to whole percent. */
function mixOf(first, share, second) {
  const amount = Math.round(Math.min(1, Math.max(0, share)) * 100);
  if (amount >= 99) return `var(--design-${first})`;
  if (amount <= 1) return `var(--design-${second})`;
  return `color-mix(in oklab, var(--design-${first}) ${amount}%, var(--design-${second}))`;
}

/** A fraction as a whole percent. */
function percent(value) {
  return `${Math.round(value * 100)}%`;
}

/** How far apart two hues are, in degrees. */
function hueDistance(first, second) {
  const difference = Math.abs(first - second) % 360;
  return difference > 180 ? 360 - difference : difference;
}

/** Applies a change to the parts of a CSS value outside quoted strings. */
function outsideStrings(value, change) {
  return value.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/u).map((part, index) => index % 2 === 1 ? part : change(part)).join("");
}

/** Unescapes a CSS identifier. */
function unescapeClass(text) {
  return text.replace(/\\([0-9a-fA-F]{1,6}) ?|\\(.)/gsu, (_whole, code, character) => code === undefined ? character : String.fromCodePoint(parseInt(code, 16)));
}

/** Class names without the characters a design's stylesheet cannot escape, the same in the markup and the stylesheet. */
class ClassNames {
  constructor() {
    this.names = new Map();
    this.taken = new Set();
  }

  /** The safe name of one class. */
  of(name) {
    const known = this.names.get(name);
    if (known !== undefined) return known;
    const replaced = { ":": "_", "/": "-", ".": "_", "[": "_", "]": "", "(": "_", ")": "", "%": "pc", "#": "h", ",": "_", "!": "i-", "&": "and", ">": "gt",
      "<": "lt", "=": "eq", "+": "plus", "*": "x", "@": "at", "'": "", "\"": "", "~": "_", "$": "s", "^": "_", "|": "_", "?": "_", " ": "_" };
    let safe = [...name].map((character) => /[A-Za-z0-9_-]/u.test(character) ? character : replaced[character] ?? "_").join("");
    if (/^(?:-?\d|--|$)/u.test(safe)) safe = `c${safe}`;
    let candidate = safe;
    for (let count = 2; this.taken.has(candidate); count += 1) candidate = `${safe}-${count}`;
    this.taken.add(candidate);
    this.names.set(name, candidate);
    return candidate;
  }
}

/** Rewrites each class in each selector to its safe name. */
function renameSelectors(root, classNames) {
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/iu.test(rule.parent.name)) return;
    rule.selector = renameSelector(rule.selector, classNames);
  });
}

/** One selector with its classes renamed; quoted strings and attribute brackets are left as they are. */
function renameSelector(selector, classNames) {
  let out = "";
  for (let index = 0; index < selector.length;) {
    const character = selector[index];
    if (character === "\"" || character === "'" || character === "[") {
      const close = character === "[" ? "]" : character;
      const end = selector.indexOf(close, index + 1);
      out += selector.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (character === "." && /[\w\\-]/u.test(selector[index + 1] ?? "")) {
      let end = index + 1;
      while (end < selector.length) {
        if (selector[end] === "\\") end += /[0-9a-fA-F]/u.test(selector[end + 1]) ? (/^\\[0-9a-fA-F]{1,6} ?/u.exec(selector.slice(end))?.[0].length ?? 2) : 2;
        else if (/[\w-]/u.test(selector[end]) || selector.charCodeAt(end) > 0x7f) end += 1;
        else break;
      }
      out += `.${classNames.of(unescapeClass(selector.slice(index + 1, end)))}`;
      index = end;
      continue;
    }
    out += character;
    index += 1;
  }
  return out;
}

/** One page as a screen's markup: what a design draws, with its links, pictures, colours and classes made a design's own. */
function convertPage(document, template, tokens, pairs, classNames, sizes, screenId) {
  // A screen's markup is its body's content, so the classes and style the page sets on <html> and <body> move to a wrapper.
  const outer = [document.documentElement, document.body];
  const wrapperClasses = outer.flatMap((node) => (node.getAttribute("class") ?? "").split(/\s+/u)).filter((name) => name !== "" && name !== "dark");
  const wrapperStyle = outer.map((node) => node.getAttribute("style") ?? "").filter((part) => part.trim() !== "").join("; ");
  if (wrapperClasses.length > 0 || wrapperStyle !== "") {
    const wrapper = document.createElement("div");
    if (wrapperClasses.length > 0) wrapper.setAttribute("class", wrapperClasses.join(" "));
    if (wrapperStyle !== "") wrapper.setAttribute("style", wrapperStyle);
    for (const name of document.body.getAttributeNames()) if (/^data-[\w-]+$/u.test(name)) wrapper.setAttribute(name, document.body.getAttribute(name));
    wrapper.append(...document.body.childNodes);
    document.body.append(wrapper);
  }
  const body = document.body;
  // Comments never reach a design.
  const walker = document.createTreeWalker(body, 128 /* NodeFilter.SHOW_COMMENT */);
  const comments = [];
  while (walker.nextNode() !== null) comments.push(walker.currentNode);
  for (const comment of comments) comment.remove();
  for (const selector of template.remove ?? []) for (const node of body.querySelectorAll(selector)) node.remove();
  // Placeholder words, such as lorem ipsum, become the manifest's words for this screen, one for each element that says them, in page
  // order; a count that differs, as when the source changed, fails the import rather than leaving some behind.
  for (const { screen, from, to } of template.text ?? []) {
    if (screen !== screenId) continue;
    const said = [...body.querySelectorAll("*")].filter((node) => node.children.length === 0 && node.textContent.replace(/\s+/gu, " ").trim() === from);
    if (said.length !== to.length) throw new Error(`IMPORT_TEXT_MISMATCH: ${template.id}/${screen} says "${from.slice(0, 40)}" ${said.length} times, not ${to.length}`);
    said.forEach((node, index) => { node.textContent = to[index]; });
  }
  // The static program shows each day under its own heading once its scripted tab switcher is removed.
  for (const panel of body.querySelectorAll('[role="tabpanel"][aria-labelledby]')) {
    if (panel.getAttribute("aria-labelledby").split(/\s+/u).some((id) => document.getElementById(id))) continue;
    panel.removeAttribute("role");
    panel.removeAttribute("aria-labelledby");
  }
  // Alpine.js and similar show these only when someone opens them.
  for (const node of body.querySelectorAll("[x-show], [x-cloak], [x-if], [x-transition]")) node.remove();
  for (const node of body.querySelectorAll(DROPPED_ELEMENTS)) node.remove();
  for (const node of body.querySelectorAll("picture")) node.replaceWith(...[...node.children].filter((child) => child.localName === "img"));
  // Font Awesome's script draws its icons; a stack of a circle and an icon becomes one filled badge.
  const awesome = (node) => [...node.classList].map((name) => /^fa-([\w-]+)$/u.exec(name)?.[1]).find((name) => name !== undefined && FONT_AWESOME[name] !== undefined)
    ?? ([...node.classList].some((name) => /^fa[srbl]?$|^fa-(?:solid|brands|regular)$/u.test(name)) ? "circle" : undefined);
  for (const stack of body.querySelectorAll(".fa-stack")) {
    const inner = [...stack.querySelectorAll("i")].find((icon) => !icon.classList.contains("fa-stack-2x")) ?? stack.querySelector("i");
    const badge = document.createElement("span");
    badge.setAttribute("class", [...stack.classList].filter((name) => !/^fa/u.test(name)).concat("tpl-icon-badge").join(" "));
    const scale = [...stack.classList].map((name) => /^fa-(\d)x$/u.exec(name)?.[1]).find((value) => value !== undefined);
    if (scale !== undefined) badge.setAttribute("style", `font-size: ${scale}em`);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("data-icon", FONT_AWESOME[awesome(inner ?? stack) ?? "circle"] ?? "circle");
    icon.setAttribute("aria-hidden", "true");
    badge.append(icon);
    stack.replaceWith(badge);
  }
  for (const node of body.querySelectorAll("i[class*='fa-'], span[class*='fa-']")) {
    const name = awesome(node);
    if (name === undefined) continue;
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("data-icon", FONT_AWESOME[name] ?? "circle");
    icon.setAttribute("aria-hidden", "true");
    const kept = [...node.classList].filter((cls) => !/^fa[srbl]?$|^fa-/u.test(cls));
    if (kept.length > 0) icon.setAttribute("class", kept.join(" "));
    const size = [...node.classList].map((cls) => /^fa-(\d)x$/u.exec(cls)?.[1]).find((value) => value !== undefined);
    if (size !== undefined) icon.setAttribute("style", `font-size: ${size}em`);
    node.replaceWith(icon);
  }
  let slots = 0;
  for (const node of body.querySelectorAll("img, video, iframe, svg.tpl-illustration")) {
    if (node.localName === "svg") {
      // ADR-489: a licensed illustration that says what it shows is a slot a design Task may fill, numbered with the placeholders in page
      // order and shaped by its drawing's box; one hidden as decoration, or a strip, stays drawn.
      if (node.getAttribute("role") !== "img" || !node.hasAttribute("aria-label")) continue;
      const box = (node.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/u).map(Number);
      const [width, height] = box.length === 4 ? [box[2], box[3]] : [Number(node.getAttribute("width")), Number(node.getAttribute("height"))];
      const told = template.slots?.[`${screenId}:picture-${slots + 1}`];
      const ratio = told?.ratio ?? (width > 0 && height > 0 ? nearestRatio(width, height) : undefined);
      if (ratio === undefined) continue;
      slots += 1;
      node.setAttribute("data-picture", `picture-${slots}`);
      node.setAttribute("data-ratio", ratio);
      if (told?.label !== undefined) node.setAttribute("aria-label", told.label.slice(0, 200));
      continue;
    }
    const placeholder = document.createElement("span");
    const classes = node.getAttribute("class");
    const round = /(?:^|\s)(?:rounded-circle|rounded-full|avatar)(?:\s|$)/u.test(classes ?? "");
    placeholder.setAttribute("class", `tpl-art${round ? " tpl-round" : ""}${classes === null ? "" : ` ${classes}`}`);
    // The picture's size from its attributes, or else from the file the template held: its width and shape, as the picture had.
    const natural = sizes.get(node);
    const width = Number(node.getAttribute("width")) || natural?.width || 0;
    const height = Number(node.getAttribute("height")) || natural?.height || 0;
    // ADR-488: a picture of a shape generate_image draws is a slot a design Task fills; a strip, such as a logo or a store badge, stays decorative.
    const measured = width > 0 && height > 0 ? nearestRatio(width, height) : round ? "1:1" : layoutRatio(classes ?? "", node.localName);
    const strip = width > 0 && height > 0 && measured === undefined;
    // The manifest may say what a slot shows, and its shape, where the page does not.
    const told = strip ? undefined : template.slots?.[`${screenId}:picture-${slots + 1}`];
    const ratio = told?.ratio ?? measured;
    const label = told?.label ?? pictureLabel(node, round, strip);
    placeholder.setAttribute("role", "img");
    placeholder.setAttribute("aria-label", label.slice(0, 200));
    if (!strip) {
      slots += 1;
      placeholder.setAttribute("data-picture", `picture-${slots}`);
      if (ratio !== undefined) placeholder.setAttribute("data-ratio", ratio);
    }
    const style = [width > 0 ? `--tpl-width: ${Math.round(width)}px` : "", width > 0 && height > 0 ? `--tpl-ratio: ${Math.round(width)} / ${Math.round(height)}` : "",
      node.getAttribute("style") ?? ""].filter((part) => part !== "").join("; ");
    if (style !== "") placeholder.setAttribute("style", style);
    node.replaceWith(placeholder);
  }
  for (const node of body.querySelectorAll("canvas")) {
    const chart = document.createElement("div");
    chart.setAttribute("class", `tpl-chart${node.getAttribute("class") === null ? "" : ` ${node.getAttribute("class")}`}`);
    chart.setAttribute("role", "img");
    chart.setAttribute("aria-label", node.getAttribute("aria-label") ?? "Chart");
    for (const height of CHART_BARS) {
      const bar = document.createElement("span");
      bar.setAttribute("style", `height: ${height}%`);
      chart.append(bar);
    }
    node.replaceWith(chart);
  }
  for (const node of body.querySelectorAll("form")) {
    const block = document.createElement("div");
    for (const name of ["class", "id", "style", "role"]) if (node.hasAttribute(name)) block.setAttribute(name, node.getAttribute(name));
    block.append(...node.childNodes);
    node.replaceWith(block);
  }
  // Elements a design does not draw go with what they hold; their words would read out of place.
  for (const node of [...body.querySelectorAll("*")]) {
    const svg = node.namespaceURI === "http://www.w3.org/2000/svg";
    if (svg ? !SVG_ELEMENTS.has(node.localName.toLowerCase()) : !HTML_ELEMENTS.has(node.localName)) node.remove();
  }
  // Words the manifest names, such as a ticket's title in a list, link to a screen.
  for (const { words, screen } of template.wrap ?? []) {
    const target = [...body.querySelectorAll("*")].find((node) => node.closest("a") === null && node.textContent.replace(/\s+/gu, " ").trim() === words
      && [...node.children].every((child) => !HTML_ELEMENTS.has(child.localName) || ["b", "strong", "em", "i", "span"].includes(child.localName)));
    if (target === undefined) throw new Error(`IMPORT_WRAP_MISSING: ${template.id} has no "${words}"`);
    const anchor = document.createElement("a");
    anchor.setAttribute("href", `screen:${screen}`);
    anchor.append(...target.childNodes);
    target.append(anchor);
  }
  const ids = new Set([...body.querySelectorAll("[id]")].map((node) => node.id));
  for (const node of body.querySelectorAll("*")) cleanAttributes(node, ids, template, tokens, pairs.dataAttributes);
  for (const node of body.querySelectorAll("[class]")) {
    const names = node.getAttribute("class").split(/\s+/u).filter((name) => name !== "");
    const light = names.some((name) => pairs.textLight.has(name));
    const fill = names.map((name) => pairs.fills.get(name)).find((role) => role !== undefined);
    const renamed = names.map((name) => name.startsWith("tpl-") ? name : classNames.of(name));
    if (light && fill !== undefined) renamed.push(`tpl-on-${fill}`);
    node.setAttribute("class", renamed.join(" "));
  }
  return body.innerHTML.replace(/\n\s*\n+/gu, "\n").trim();
}

/** Keeps the attributes a design takes, links named screens, and turns colours in styles and SVG paint into token mixes. */
function cleanAttributes(node, ids, template, tokens, dataAttributes) {
  const svg = node.namespaceURI === "http://www.w3.org/2000/svg";
  const element = node.localName.toLowerCase();
  const declarations = [];
  for (const { name } of [...node.attributes]) {
    const lower = name.toLowerCase();
    const value = node.getAttribute(name);
    if (svg) {
      if (lower === "xmlns" || lower.startsWith("xmlns:")) { node.removeAttribute(name); continue; }
      if (SVG_COLOUR_ATTRIBUTES.has(lower) && value !== null && !/^(?:none|currentcolor|inherit|url\(#[\w:.-]+\))$/iu.test(value.trim())) {
        declarations.push(`${lower}: ${tokens.value(lower, value)}`);
        node.removeAttribute(name);
        continue;
      }
      if ((lower === "href" || lower === "xlink:href") && !/^#[A-Za-z][\w:.-]{0,79}$/u.test(value ?? "")) { node.removeAttribute(name); continue; }
      // An icon's name, and (ADR-489) an illustration's slot id and shape, stay on the drawing's own element.
      if (!SVG_ATTRIBUTES.has(lower) && !/^aria-[a-z]+$/u.test(lower) && !(["data-icon", "data-picture", "data-ratio"].includes(lower) && element === "svg")) {
        node.removeAttribute(name);
      }
      continue;
    }
    const allowed = GLOBAL_ATTRIBUTES.has(lower) || (ELEMENT_ATTRIBUTES[element] ?? []).includes(lower) || /^aria-[a-z]+$/u.test(lower)
      || (dataAttributes.has(lower) && /^data-[a-z0-9_.-]+$/u.test(lower) && (value ?? "").length <= 80)
      // ADR-488: a picture slot's id and shape.
      || ((lower === "data-picture" || lower === "data-ratio") && element === "span");
    if (!allowed) node.removeAttribute(name);
  }
  if (!svg && element === "a") link(node, ids, template);
  if (!svg && element === "input" && node.hasAttribute("type") && !INPUT_TYPES.has(node.getAttribute("type").toLowerCase())) node.setAttribute("type", "text");
  const style = [node.getAttribute("style") ?? "", ...declarations].filter((part) => part.trim() !== "").join("; ");
  if (style === "") {
    node.removeAttribute("style");
    return;
  }
  const rule = postcss.parse(`x{${style}}`).first;
  rule.walkDecls((declaration) => { declaration.value = tokens.value(declaration.prop, declaration.value); });
  const text = rule.nodes.filter((child) => child.type === "decl").map((child) => `${child.prop}: ${child.value}${child.important ? " !important" : ""}`).join("; ");
  if (text === "") node.removeAttribute("style");
  else node.setAttribute("style", text);
}

/** A link to a screen the manifest names by the link's words, to an element of the same page, or no link at all. */
function link(node, ids, template) {
  const words = node.textContent.replace(/\s+/gu, " ").trim();
  const href = node.getAttribute("href") ?? "";
  const screen = Object.entries(template.links ?? {}).find(([text]) => text.endsWith("*") ? words.startsWith(text.slice(0, -1)) : words === text)?.[1];
  const screens = new Set(template.screens.map(({ id }) => id));
  if (screen !== undefined) node.setAttribute("href", `screen:${screen}`);
  else if (href.startsWith("screen:") && screens.has(href.slice("screen:".length))) node.setAttribute("href", href);
  else if (/^#[A-Za-z][\w:.-]{0,79}$/u.test(href) && ids.has(href.slice(1))) node.setAttribute("href", href);
  else node.removeAttribute("href");
}

/** A stylesheet laid out one declaration a line, so its diff and the Agent can read it. */
function pretty(root) {
  root.walk((node) => {
    const depth = level(node);
    if (node.type === "decl") {
      node.raws.before = `\n${"  ".repeat(depth)}`;
      node.raws.between = ": ";
    } else if (node.type === "rule" || node.type === "atrule") {
      node.raws.before = depth === 0 ? "\n" : `\n${"  ".repeat(depth)}`;
      node.raws.between = node.type === "rule" ? " " : node.nodes === undefined ? "" : " ";
      if (node.type === "atrule") node.raws.afterName = " ";
      node.raws.after = `\n${"  ".repeat(depth)}`;
      if (node.nodes !== undefined) node.raws.semicolon = true;
    } else if (node.type === "comment") {
      node.remove();
    }
  });
  return root.toString().trim();
}

/** How deep a node sits in the stylesheet. */
function level(node) {
  let depth = 0;
  for (let parent = node.parent; parent !== undefined && parent.type !== "root"; parent = parent.parent) depth += 1;
  return depth;
}

/** Imports every template the manifest lists, or the ones --only names, after checking each checkout's commit. */
async function main() {
  const manifest = JSON.parse(await readFile(`${ROOT}/imports.json`, "utf8"));
  await mkdir(`${ROOT}/licences`, { recursive: true });
  const verified = new Set();
  const licences = new Map();
  for (const template of manifest.templates) {
    if (only !== undefined && !only.has(template.id)) continue;
    const source = manifest.sources[template.source];
    const checkout = checkouts.get(template.source);
    if (source === undefined || checkout === undefined) throw new Error(`IMPORT_CHECKOUT_MISSING: ${template.id} needs --checkout ${template.source}=<path>`);
    if (!verified.has(template.source)) {
      const commit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (commit !== source.commit) throw new Error(`IMPORT_COMMIT_MISMATCH: ${template.source} is at ${commit}; the manifest pins ${source.commit}`);
      licences.set(template.source, (await readFile(inside(checkout, source.licenceFile), "utf8")).replaceAll("\r\n", "\n"));
      await writeFile(`${ROOT}/licences/${template.source}.txt`, licences.get(template.source));
      verified.add(template.source);
    }
    const result = await importTemplate(template, source, checkout, licences.get(template.source));
    console.log(`${template.id}: ${result.screens} screens, ${result.css} bytes of styles, ${result.html} bytes of markup`);
  }
}

await main();
