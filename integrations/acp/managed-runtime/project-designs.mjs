/**
 * ADR-360: read the project's designs through the current session's authenticated bridge, so a Task that cites Designs/<name> can open it.
 * ADR-366: see a screen as an image, or get a design view link for the agent's own browser. ADR-389: subagents write designs too, the whole
 * design or one screen at a time, and the Agent's and subagents' tools describe the same block catalog from here. Stage B: Image blocks show the
 * project's own pictures, and components are parts the screens share. ADR-390: bars pinned to a screen's edges, settings per placed component,
 * overlays, maps, ratings, rows that scroll, typed values, more icons and forty screens. ADR-403: a richer look: bundled fonts and a heading font, a type
 * scale, gradients, pictures behind blocks, shadows, corners, heights, widths, patterns, uneven grids, display headings and text variants. ADR-404:
 * new designs are written in HTML and CSS, each screen's markup on one stylesheet; a read may name the screen whose markup to return, and a
 * screen write may carry the stylesheet.
 */

import { randomUUID } from "node:crypto";
import * as z from "zod/v4";

/** A Manager assignment and an on-demand guide lookup accept the same design skills. */
export const designSkillSchema = z.enum(["interface-design", "frontend-design", "impeccable"]);

/** The largest screen image shown to the model; model providers refuse larger images, so a larger one is described instead. */
const MAX_SHOWN_IMAGE_BYTES = 3_670_016;

/** ADR-389: the token colors, the icons the app draws and the block catalog, in the domain's order. */
const DESIGN_COLORS = ["primary", "background", "surface", "text", "muted", "accent", "danger"];
/** ADR-484: what the theme catalog is filtered by, in the domain's order. */
export const DESIGN_THEME_MOODS = ["minimal", "calm", "bold", "playful", "elegant", "retro", "natural", "techy", "soft", "dramatic", "professional", "cozy"];
export const DESIGN_THEME_FITS = ["dashboards", "marketing", "editorial", "shops", "learning", "games"];
export const DESIGN_THEME_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"];
/** ADR-485: the design templates a new design starts from, in the domain's order; ADR-486 adds those adapted from open-source templates. */
export const DESIGN_TEMPLATE_IDS = ["dashboard", "analytics-admin", "support-inbox",
  "rail-journey", "museum-visit", "apartment-finder", "record-label", "trail-guide",
  "landing", "conference-program", "restaurant-menu", "saas-landing", "pricing-page", "developer-tool",
  "app-launch", "agency", "portfolio", "auth", "shop", "storefront", "blog", "clean-blog", "resume", "assessment", "mobile-app", "food-order",
  "community-feed", "team-chat", "workout-tracker", "game-menus"];
const DESIGN_ICONS = ["home", "search", "settings", "user", "users", "bell", "mail", "chat", "phone", "heart", "star", "cart", "plus", "minus", "close",
  "check", "menu", "more", "arrow-left", "arrow-right", "chevron-left", "chevron-right", "chevron-down", "calendar", "clock", "trash", "edit", "share",
  "download", "upload", "lock", "eye", "filter", "play", "pause", "image", "file", "folder", "map-pin", "info", "warning", "help", "logout", "refresh",
  "camera", "mic", "video", "send", "bookmark", "flag", "gift", "tag", "truck", "credit-card", "wallet", "bag", "globe", "sun", "moon", "wifi", "zap", "grid",
  "list", "sliders", "navigation", "thumbs-up", "smile", "award"];
/** ADR-403: the fonts a design names; the app bundles the six after rounded. */
const DESIGN_FONTS = ["sans", "serif", "mono", "rounded", "inter", "outfit", "space-grotesk", "playfair-display", "bebas-neue", "caveat", "instrument-serif", "instrument-sans", "newsreader", "bitter", "bricolage-grotesque", "manrope", "dm-sans", "sora", "ibm-plex-sans", "jetbrains-mono"];
const DESIGN_BLOCK_TYPES = ["Stack", "Grid", "Card", "Heading", "Text", "Image", "Badge", "Stat", "Progress", "Divider", "Spacer", "Button", "Input",
  "Select", "Toggle", "NavBar", "Tabs", "List", "Sidebar", "Modal", "Table", "Chart", "Avatar", "Icon", "Alert", "Form", "Radio", "Slider", "Link",
  "Breadcrumbs", "Pagination", "Steps", "Accordion", "Component", "Map", "Rating"];

/** Every block and every property it takes, as one description the models read with the schema. */
const DESIGN_CATALOG_TEXT = "props.id is required: a letter, then letters, digits, - or _, unique in its screen or component. "
  + "Containers hold their blocks in props.content, a list of blocks: Stack{direction: column|row, gap 0-12 (2), padding 0-16 (0), align: stretch|start|center|end, "
  + "justify: start|center|end|between, background: none or a color (none), rounded, border, wrap, scroll, gradient: none or a color (none), image, "
  + "tint: dark|none|light|primary, shadow: none|soft|lifted|dramatic, corners: default|square|large|pill, minHeight: none|short|medium|tall|screen, "
  + "maxWidth: none|narrow|medium|wide, pattern: none|dots|grid|lines}, where a row with scroll scrolls sideways as a carousel does, "
  + "its cards, images, stacks, grids and maps each about two thirds of its width (only a row scrolls, and not with wrap); the background blends into gradient's color; "
  + "image is a picture drawn behind the blocks, named as an Image's, and tint veils it (dark and primary draw words light on it); minHeight makes a section such as "
  + "a hero at least that tall (screen: the device's height), maxWidth centers a column at most that wide, and pattern lays faint dots, a grid or lines over the "
  + "background. Words in text or muted, links and quiet buttons take an ink that reads on the background under them, light on dark fills, gradients and "
  + "tints and dark on light ones; words in another color draw in it, so check that they read. "
  + "Grid{columns 1-6 (2), gap 0-12 (2), template: equal|1:2|2:1|1:3|3:1|1:1:2|1:2:1|2:1:1 (equal), align: stretch|start|center|end}, where template sets uneven "
  + "columns by their shares of the width in place of columns; "
  + "Card{padding 0-16 (4), background: a color (surface), elevated, goesTo, gradient, image, tint, shadow, corners}, the last five as a Stack's, a shadow in place of "
  + "elevated; Sidebar{width: narrow|medium|wide (medium), background: a color (surface), padding 0-16 (3), "
  + "gap 0-12 (2)}, a side panel: put it first in a row Stack beside the main column; Modal{title*, size: small|medium|large, overlay, placement: center|bottom}, "
  + "a dialog drawn in place over a dimmed band, or with overlay drawn over the screen with the rest dimmed, and with placement bottom a sheet along the screen's bottom edge; "
  + "Form{title, submit, cancel, goesTo}, fields above a submit button labeled submit, an optional cancel, and the screen submit goes to. "
  + "Leaves: Heading{text*, level 1-4 (1), align: start|center|end, color (text), size: default|large|display|hero, weight: bold|regular|medium|black, uppercase, "
  + "tracking: normal|tight|wide}, where display and hero are headline sizes that follow the screen's width; Text{text* (paragraphs; line breaks are kept), "
  + "size: small|body|large, weight: regular|medium|bold, color (text), align, variant: plain|eyebrow|lead|quote|caption}, where an eyebrow is small spaced capitals "
  + "over a heading, a lead a larger opening paragraph, a quote a pull quote in the heading font and a caption small quiet words; "
  + "Image{alt*, ratio: 16:9|4:3|1:1|3:4|9:16, image, corners: default|square|large|circle|arch, shadow}, a labeled placeholder, or with image one of the project's own "
  + "pictures: an Input as input:<sha256> or a file a Task delivered as deliverable:<task>/<path>, a PNG, JPEG, GIF or WebP as artifact_list lists them; Badge{text*, tone: neutral|info|positive|warning|danger}; "
  + "Stat{label*, value*, detail}; Progress{value* 0-100, label, color (primary)}; Divider{}; Spacer{size 1-16 (4)}; "
  + "Button{label*, variant: primary|secondary|quiet|danger, size: small|medium|large, fullWidth, icon (none), goesTo, corners: default|square|pill}; Input{label, placeholder, value, kind: text|email|password|number|search|multiline}, "
  + "where value is what the field shows as typed in place of its placeholder (a password shows dots); "
  + "Select{options* (1-12 different texts), label, value: one of its options}; Toggle{label*, on, kind: switch|checkbox}; "
  + "NavBar{title*, items (up to 8 different texts), active: one of its items, links}; Tabs{items* (2-8 different texts), active: one of its items, links}; "
  + "List{items* (1-20 rows, each a title, an optional detail and an optional goesTo), dividers (true)}; "
  + "Table{columns* (1-8 different texts), rows (up to 20 rows, each a list of at most one cell per column; a cell may be empty), striped}; "
  + "Chart{values* (2-12 whole numbers 0-100), kind: bar|line|area|pie, title, labels (at most one per value), color (primary)}; "
  + "Avatar{name* (drawn as initials), size: small|medium|large, shape: circle|square}; Icon{name*: an icon below, size: small|medium|large, color (text)}; "
  + "Alert{text*, tone: info|positive|warning|danger, title}; Radio{options* (2-8 different texts), label, value: one of its options, direction: column|row}; "
  + "Slider{label, value 0-100 (50)}; Link{text*, goesTo}; Breadcrumbs{items* (2-6 different texts, the last is current), links}; "
  + "Pagination{pages 1-99 (5), current 1 to pages (1)}; Steps{items* (2-8 different texts), current: one of its items}; "
  + "Accordion{items* (1-12 rows, each a title and an optional detail), open 0-12 (1): the open row, 0 for none}; "
  + "Component{use*: the id of one of the design's components, set: blocks of that component by id, each with its own properties that differ here}, "
  + "which places that component; a component holds no Component blocks. For example, set {\"t-orders\": {\"variant\": \"primary\"}, \"t-home\": {\"variant\": \"quiet\"}} "
  + "highlights the Orders tab where a shared tab bar is placed on the Orders screen; a block's id and content stay the component's. "
  + "Map{label, ratio: 16:9|4:3|1:1|3:4|9:16, route}, a drawn map with a pin and an optional place label, never a real one, where route draws a dashed line to the pin; "
  + "Rating{value* (stars from 0 to 5 in halves, as text such as \"4.5\"), count (such as \"1,284 reviews\"), size: small|medium|large}. "
  + "* marks a required property and (x) a default; switches are false unless noted. Gaps, padding and sizes count the spacing unit; colors name the tokens: "
  + `${DESIGN_COLORS.join(", ")}. goesTo names a screen of this design by its id, such as checkout; links is a list of {item, goesTo} for some of the block's items, `
  + "such as [{\"item\": \"Settings\", \"goesTo\": \"settings\"}]. A link may name a screen not designed yet; the save warns about it, and about "
  + "words in primary, accent or danger that do not read on their fill (text and muted always do). "
  + `Icons: ${DESIGN_ICONS.join(", ")}. No other properties: no URLs, HTML, CSS or styles.`;

/** ADR-404: what an HTML design's screen markup may hold, as one description the models read with the schema. */
const HTML_SCREEN_TEXT = "An HTML design's screen: its markup, the body without html, head or body tags, drawn on the design's stylesheet. Use layout and text "
  + "elements (div, section, header, nav, main, footer, h1-h6, p, span, a, strong, em, ul, ol, li, figure, blockquote), tables, input, button, select, textarea, "
  + "label, img, details and summary, dialog, and inline svg drawing (svg, g, path, rect, circle, line, polygon, text, linearGradient, use and the like). Attributes: "
  + "class, id, style, title, role, aria-*, data-* and each element's own, such as img src, alt, width and height; input type, value, placeholder and checked; button "
  + "popovertarget, or commandfor and command. A link goes to another screen of this design as href=\"screen:<id>\" (one not designed yet is a warning) or within the "
  + "screen as #<id>. A picture is one of the project's own, in img src or the stylesheet's url(): input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF "
  + "or WebP, as artifact_list lists them. A picture not made yet is a slot: an element with data-picture=\"<id>\", aria-label saying what it shows and data-ratio "
  + "(1:1, 4:3, 3:4, 16:9 or 9:16); design_screen_edit's pictures fill it. An icon is <svg data-icon=\"<name>\"></svg> with a Lucide icon's name, such as arrow-right, shopping-cart or circle-check: "
  + "Orchestra draws it in the text colour; give it width and height to size it and aria-label when it means something, and never draw icons by hand. "
  + "Popovers, details and dialogs opened by commandfor show other states without scripts. Never script, style, link, iframe, form, canvas, "
  + "video, comments, on… handlers, web or data: addresses; a refusal names the line and what is allowed. At most 96 KiB a screen.";

/** ADR-404: what an HTML design's stylesheet may hold and what it starts from. */
const HTML_CSS_TEXT = "An HTML design's one stylesheet, which every screen shares: any selectors and properties, @media, @supports, @keyframes, @container and "
  + "@layer; no @import or @font-face, and url() names only the project's own pictures or #<id>. The tokens are custom properties: var(--design-primary), "
  + "--design-background, --design-surface, --design-text, --design-muted, --design-accent, --design-danger, --design-font, --design-heading-font, --design-radius "
  + "and --design-spacing, and --design-on-primary (and on each other colour) is the ink that reads on it, for words on a filled button; the body starts without a margin on the background, in the text color and font, with headings in the heading font. A save warns about "
  + "words whose colour does not read on their fill (under 4.5:1, or 3:1 for large words). Bundled font families: "
  + "\"Inter Variable\", \"Outfit Variable\", \"Space Grotesk Variable\", \"Playfair Display Variable\", \"Bebas Neue\", \"Caveat Variable\" and \"Nunito Variable\"; "
  + "system faces work too. At most 128 KiB.";

/**
 * ADR-389: the design document and one screen as every model's tools take them, from one place so the Agent and subagents read the same catalog.
 * Orchestra validates each save with the domain's parser; a refusal names the property and what it takes.
 */
export function designSchemas() {
  const designName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u).describe("Short lowercase name, such as checkout; cite it as Designs/<name>.");
  const designHex = z.string().regex(/^#[0-9A-Fa-f]{6}$/u);
  // ADR-484: a catalog theme by its id, and a theme suggested for a design with why.
  const themeId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u).describe("A theme's id, as design_themes lists it, such as nord.");
  const themeSuggestion = z.object({ theme: themeId, reason: z.string().min(1).max(120).describe("Why it fits the product, in one line.") });
  const block = z.object({ type: z.enum(DESIGN_BLOCK_TYPES), props: z.record(z.string(), z.unknown()).describe(DESIGN_CATALOG_TEXT) }).describe("One block of the catalog.");
  // ADR-394: the catalog travels once, on a screen's content; bars and components take the same blocks, validated alike.
  const sameBlock = z.object({ type: z.enum(DESIGN_BLOCK_TYPES), props: z.record(z.string(), z.unknown()) })
    .describe("One block of the catalog, with the types and props a screen's content describes.");
  const screen = z.object({
    id: designName.describe("Unique within the design, such as home."), title: z.string().min(1).max(80),
    device: z.enum(["desktop", "tablet", "phone"]).optional().describe("desktop by default."),
    html: z.string().max(98_304).optional().describe(HTML_SCREEN_TEXT),
    top: z.array(sameBlock).max(200).optional().describe("A block design's blocks pinned to the screen's top edge, such as an app bar; they stay in view while the screen scrolls."),
    content: z.array(block).max(200).optional().describe("A block design's screen: its blocks from the top. Nest them in Stack, Grid, Card, Sidebar, Modal and Form: at most 200 "
      + "blocks a screen, its bars' included, eight deep. An HTML design's screen leaves content out."),
    bottom: z.array(sameBlock).max(200).optional().describe("Blocks pinned to the screen's bottom edge, such as a tab bar or a button that stays in view. Place a shared "
      + "tab bar here with a Component block on every screen, and set which tab is active on each."),
  });
  const component = z.object({
    id: designName.describe("Unique among the design's components, such as header."), title: z.string().min(1).max(80),
    content: z.array(sameBlock).max(200).describe("The component's blocks, as a screen holds them, without Component blocks."),
  }).describe("A part several screens share, such as a header or a product card: screens place it with a Component block, and changing it changes every place it is used.");
  const design = z.object({
    format: z.enum(["html", "blocks"]).optional().describe("html: written in HTML and CSS, each screen's markup on the stylesheet in css; write new designs this way. "
      + "blocks (when left out): built from the block catalog, as designs written before it are."),
    title: z.string().min(1).max(80), summary: z.string().min(1).max(280).optional().describe("Summarize the design in 280 characters or fewer."),
    wireframe: z.boolean().optional().describe("A block design only: draw every screen as a wireframe: greys, outlined controls and crossed image boxes, without gradients "
      + "or pictures. Only when the human asks for one or to settle a structure first; a design starts in its full look."),
    tokens: z.object({
      colors: z.object(Object.fromEntries(DESIGN_COLORS.map((name) => [name, designHex.optional()]))).optional().describe("Hex colors such as #2563eb; the ones you leave out keep the defaults."),
      font: z.enum(DESIGN_FONTS).optional().describe("The text font (sans): sans, serif and mono are system faces; rounded (Nunito), inter, outfit, space-grotesk, "
        + "instrument-sans, manrope, dm-sans, sora, ibm-plex-sans and bricolage-grotesque are bundled sans faces, newsreader and bitter bundled serifs, "
        + "jetbrains-mono a bundled mono; playfair-display, instrument-serif, bebas-neue and caveat suit headings. Inter and space-grotesk read as generic."),
      headingFont: z.enum(DESIGN_FONTS).optional().describe("The font of headings, quotes, stats and nav bar titles when it differs from font: playfair-display "
        + "and instrument-serif are elegant, newsreader editorial, bitter a sturdy slab, bricolage-grotesque characterful, bebas-neue condensed capitals, "
        + "caveat handwriting, outfit and sora modern."),
      scale: z.enum(["compact", "regular", "expressive"]).optional().describe("How large the type runs (regular); expressive for bold, editorial screens."),
      radius: z.number().int().min(0).max(24).optional().describe("Corner radius in pixels (8)."),
      spacing: z.number().int().min(2).max(16).optional().describe("The spacing unit in pixels (8)."),
    }).optional().describe("The design's look, which every screen shares; leave out what keeps its default. An HTML design's stylesheet uses it as custom properties."),
    theme: themeId.optional().describe("Omit for a custom look. Otherwise use only a catalog ID from design_themes. It supplies missing tokens. Preserve the existing ID from design_read on updates."),
    themeSuggestions: z.array(themeSuggestion).max(3).optional().describe("The themes suggested for the design, first choice first; keep them as design_read gives them."),
    css: z.string().max(131_072).optional().describe(HTML_CSS_TEXT),
    screens: z.array(screen).min(1).max(40),
    components: z.array(component).min(1).max(20).optional().describe("A block design only: up to twenty components the screens place with Component blocks; leave it out when no part repeats."),
  }).describe("A design: one to 40 screens. Write new designs in HTML and CSS (format html): each screen's markup on one stylesheet, at most 512 KiB in all. A block "
    + "design builds its screens from the block catalog on the design's tokens, at most 256 KiB. For example, a sign-in screen: {\"format\": \"html\", \"title\": \"Sign in\", "
    + "\"tokens\": {\"colors\": {\"primary\": \"#6d28d9\", \"accent\": \"#f59e0b\"}, \"headingFont\": \"outfit\"}, \"css\": \".card { max-width: 360px; margin: 48px auto; "
    + "padding: 28px; border-radius: calc(var(--design-radius) * 2); background: var(--design-surface); box-shadow: 0 16px 40px rgb(0 0 0 / 0.14); } .card button { width: 100%; "
    + "padding: 14px; border: 0; border-radius: 999px; background: var(--design-primary); color: #fff; font: inherit; }\", \"screens\": [{\"id\": \"sign-in\", \"title\": \"Sign in\", "
    + "\"device\": \"phone\", \"html\": \"<main class=\\\"card\\\"><h1>Welcome back</h1><label>Email <input type=\\\"email\\\" placeholder=\\\"you@example.com\\\"></label>"
    + "<button>Sign in</button><p><a href=\\\"screen:home\\\">Skip for now</a></p></main>\"}]}.");
  /** ADR-404: an HTML design's whole stylesheet, written with or without a screen. */
  const stylesheet = z.string().max(131_072).describe("An HTML design's whole stylesheet, which replaces the one you read. " + HTML_CSS_TEXT);
  return { designName, design, screen, stylesheet, themeId, themeSuggestion, edit: designEditSchemas(designName) };
}

/** ADR-487: what design_screen_edit does, for the Agent and a design Task's subagent alike. */
export const DESIGN_SCREEN_EDIT_TEXT = "Change part of an HTML design without sending it whole: exact text replacements in one screen's markup (edits) and in "
  + "the stylesheet (cssEdits), and pictures for the screen's picture slots. Copy each old_str exactly as design_read shows it now, with enough text around "
  + "it to occur once. Edits apply in order to the latest revision, all or none: text that changed since you read it no longer matches and nothing is saved "
  + "(DESIGN_EDIT_NOT_FOUND: read the screen again). Use it for words, links, prices, classes and single rules; write the whole screen with "
  + "design_screen_write when most of it changes. A picture slot is an element with data-picture=\"<id>\" whose aria-label says what it shows and data-ratio "
  + "its shape; pictures fill it with one of the project's own pictures, which covers the slot's box.";

/** ADR-487: exact replacements in a screen's markup and the stylesheet; ADR-488: pictures for a screen's slots. */
function designEditSchemas(designName) {
  const textEdit = z.object({
    old_str: z.string().min(1).max(131_072).describe("The exact text to replace, copied from design_read as it is now; it occurs there once."),
    new_str: z.string().max(131_072).describe("What replaces it; empty deletes it."),
  });
  return {
    screenId: designName.describe("The id of the screen whose markup or picture slots change, as design_read lists it."),
    edits: z.array(textEdit).min(1).max(64).describe("Replacements in the screen's markup, applied in order."),
    cssEdits: z.array(textEdit).min(1).max(64).describe("Replacements in the design's stylesheet, applied in order."),
    requestId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u).optional()
      .describe("Reuse only to retry the identical edit after an uncertain reply, so it applies once."),
    pictures: z.array(z.object({
      slot: designName.describe("The slot's id, as its data-picture names it."),
      picture: z.string().min(1).max(512).describe("One of the project's own pictures: input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP."),
      alt: z.string().min(1).max(300).optional().describe("What the picture shows; the slot's label by default."),
    })).min(1).max(40).describe("Pictures for the screen's slots, elements marked data-picture=\"<id>\"; each covers its slot's box."),
  };
}

/** ADR-327/361: wait fifteen seconds longer than the service may take to draw a design (75 seconds by default). */
function designToolTimeoutMs() {
  try {
    const value = JSON.parse(process.env.ORCHESTRA_RUNTIME_LIMITS ?? "{}").designToolMs;
    return Number.isSafeInteger(value) && value >= 25_000 && value <= 615_000 ? value : 75_000;
  } catch { return 75_000; }
}

/** Encode a repeated scene only in the implementer's tool response. Limit the
 * search to early element boundaries in the already bounded whole-design view.
 * An exact common string is required. Never infer equivalence from rendered CSS. */
function sharedDesignText(result, original) {
  const design = result?.design;
  const screens = design?.screens;
  if (design?.format !== "html" || !Array.isArray(screens) || screens.length < 2 ||
      "sharedHtml" in result || "note" in result ||
      screens.some(s => typeof s?.html !== "string" || s.html.length < 512 || s.html.includes("{{shared}}"))) return original;
  const first = screens[0].html;
  let start = -1;
  for (let tries = 0; tries < 16; tries++) {
    start = first.indexOf("<", start + 1);
    if (start < 0 || start > 2048 || start + 512 > first.length) break;
    const prefix = first.slice(start, start + 512);
    const offsets = screens.map(s => s.html.indexOf(prefix));
    if (offsets.includes(-1)) continue;
    let length = first.length - start;
    for (let i = 1; i < screens.length; i++) {
      let match = 512;
      while (match < length && first[start + match] === screens[i].html[offsets[i] + match]) match++;
      length = match;
    }
    const end = first.lastIndexOf(">", start + length - 1) + 1;
    if (end - start < 512) continue;
    const sharedHtml = first.slice(start, end);
    const compact = JSON.stringify({ ...result, sharedHtml,
      note: "Replace {{shared}} in each screen with sharedHtml verbatim. For inline markup read with expanded:true.",
      design: { ...design, screens: screens.map(s => ({ ...s, html: s.html.replace(sharedHtml, "{{shared}}") })) } });
    if (compact.length < original.length) return compact;
  }
  return original;
}

/** Read project designs or built-in design guidance through the current session. */
export async function projectDesignReadToolResult(operation, input, options = {}) {
  try {
    const body = operation === "list" ? {} : operation === "skill" ? { skill: input.skill }
      : { ...named(input), ...(input.tokens === true ? { tokens: true } : {}) };
    const result = await designRequest(operation, body, options, 30_000);
    const raw = JSON.stringify(result);
    const text = options.compactScreens && operation === "read" && !input.screen && !input.tokens && !input.expanded
      ? sharedDesignText(result, raw) : raw;
    return { content: [{ type: "text", text }] };
  } catch (error) {
    return failure(error, "PROJECT_DESIGN_READ_FAILED");
  }
}

/** One screen of a design as an image, the first screen by default, with its revision and the design's other screens. */
export async function projectDesignScreenshotToolResult(input, options = {}) {
  try {
    const result = await designRequest("image", named(input), options, options.timeoutMs ?? designToolTimeoutMs());
    const { data, mediaType, ...shown } = result;
    if (typeof data !== "string" || mediaType !== "image/png" || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) throw new Error("DESIGN_IMAGE_INVALID");
    const bytes = Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    if (bytes > MAX_SHOWN_IMAGE_BYTES) {
      return { content: [{ type: "text", text: JSON.stringify({ ...shown, image: "DESIGN_IMAGE_TOO_LARGE_TO_SHOW",
        next: "Open the screen in Orchestra's Playwright browser with design_target and take a smaller screenshot there." }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(shown) }, { type: "image", data, mimeType: "image/png" }] };
  } catch (error) {
    return failure(error, "PROJECT_DESIGN_IMAGE_FAILED");
  }
}

/**
 * Read one or two named screens at the exact saved revision. Concurrent reads share the service's render.
 * Preserve the requested order and one normal screenshot's aggregate byte budget, including on partial failure.
 * Only matching image blocks are returned. An aborted read cannot turn a confirmed mutation into a transport error.
 */
export async function projectDesignScreenshotBatch({ name, revision, screenshots }, options) {
  const captures = await Promise.all(screenshots.map(async screen => {
    try {
      options.signal.throwIfAborted();
      const result = await projectDesignScreenshotToolResult({ name, revision, screen }, options);
      options.signal.throwIfAborted();
      if (result.isError) return { screen, unavailable: "DESIGN_SCREENSHOT_UNAVAILABLE" };
      const shown = JSON.parse(result.content[0].text);
      if (shown.name !== name || shown.revision !== revision || shown.screen?.id !== screen)
        return { screen, unavailable: "DESIGN_SCREENSHOT_MISMATCH" };
      const image = result.content[1];
      if (!image) return { screen, unavailable: "DESIGN_IMAGE_TOO_LARGE_TO_SHOW" };
      if (image.data.length % 4 !== 0 || Buffer.from(image.data.slice(0, 12), "base64").subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
        return { screen, unavailable: "DESIGN_IMAGE_INVALID" };
      return { screen, image };
    } catch {
      return { screen, unavailable: "DESIGN_SCREENSHOT_UNAVAILABLE" };
    }
  }));
  const images = [];
  let remaining = MAX_SHOWN_IMAGE_BYTES;
  const summary = captures.map(({ screen, image, unavailable }) => {
    if (!image) return { screen, unavailable };
    const size = Buffer.byteLength(image.data, "base64");
    if (size > remaining) return { screen, unavailable: "DESIGN_SCREENSHOT_BATCH_FULL" };
    remaining -= size;
    images.push(image);
    return { screen, imageNumber: images.length };
  });
  return { screenshots: summary, images };
}

/** A design view link for this agent's Playwright browser from Orchestra (ADR-410: never its own browser tools): one screen, or the whole design, with the width to set. */
export async function projectDesignTargetToolResult(input, options = {}) {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await designRequest("target", named(input), options, 30_000)) }] };
  } catch (error) {
    return failure(error, "PROJECT_DESIGN_TARGET_FAILED");
  }
}

/**
 * ADR-389: a subagent writes the whole design at the revision it read, or one screen against the revision it read. A repeat of a write
 * whose reply was lost is safe: the whole design names its exact revision, and a screen written again says the same. ADR-487: an edit
 * whose new text holds its old text could apply twice, so an edit carries a requestId; repeated with that requestId it applies once.
 */
export async function projectDesignWriteToolResult(operation, input, options = {}) {
  const requestId = operation === "edit" ? input.requestId ?? options.idempotencyKey ?? randomUUID() : undefined;
  try {
    // ADR-487: an edit sends its changes as given; the service checks them.
    const body = operation === "write"
      ? { name: input.name, expectedRevision: input.expectedRevision, design: input.design }
      : operation === "edit"
        ? { name: input.name, ...Object.fromEntries(["screen", "edits", "cssEdits", "pictures"].filter((key) => input[key] !== undefined).map((key) => [key, input[key]])) }
        : { name: input.name, baseRevision: input.baseRevision, ...(input.screen === undefined ? {} : { screen: input.screen }),
          ...(input.css === undefined ? {} : { css: input.css }) };
    const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
    const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
    if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
    const response = await (options.fetchImpl ?? fetch)(new URL(`/agent/v1/designs/${operation}`, base), {
      method: "POST", redirect: "error", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, idempotencyKey: requestId ?? options.idempotencyKey ?? randomUUID() }), signal: options.signal ?? AbortSignal.timeout(30_000),
    });
    if (response.ok) return { content: [{ type: "text", text: JSON.stringify(await response.json()) }] };
    // A typed refusal is a completed outcome that says what to fix; returned as an error, some clients would replay the write.
    const payload = await response.json().catch(() => undefined);
    if (payload?.status === "rejected" && typeof payload.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) {
      return { content: [{ type: "text", text: JSON.stringify({ status: "rejected", code: payload.code,
        ...(typeof payload.instruction === "string" ? { instruction: payload.instruction.slice(0, 2_000) } : {}) }) }] };
    }
    throw new Error(typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code) ? payload.code : `PROJECT_DESIGN_HTTP_${response.status}`);
  } catch (error) {
    const failed = failure(error, "PROJECT_DESIGN_WRITE_FAILED");
    if (requestId === undefined) return failed;
    // ADR-487: whether an edit whose reply was lost applied is unknown; repeated with its requestId, it applies once.
    return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: failed.content[0].text, requestId, status: "unknown",
      instruction: "The edit may have been saved. Read the screen with design_read; to try again, send the same edit with this requestId so it applies once." }) }] };
  }
}

/** The design, screen and revision a caller named, as the bridge reads them. */
function named(input) {
  return { name: input.name, ...(input.screen === undefined ? {} : { screen: input.screen }), ...(input.revision === undefined ? {} : { revision: input.revision }) };
}

/** One authenticated bridge call; a failure carries the service's stable code. */
async function designRequest(operation, body, options, timeoutMs) {
  const base = options.base ?? process.env.ORCHESTRA_AGENT_BRIDGE_URL;
  const token = options.token ?? process.env.ORCHESTRA_AGENT_BRIDGE_TOKEN;
  if (!base || !token) throw new Error("AGENT_BRIDGE_UNAVAILABLE");
  const response = await (options.fetchImpl ?? fetch)(new URL(`/agent/v1/designs/${operation}`, base), {
    method: "POST", redirect: "error", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: options.signal ?? AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(await responseFailure(response));
  return await response.json();
}

/** A tool failure that names only a stable code. */
function failure(error, fallback) {
  const message = error instanceof Error ? error.message : "";
  return { isError: true, content: [{ type: "text", text: /^[A-Z][A-Z0-9_]{0,127}$/u.test(message) ? message : fallback }] };
}

/** The service's stable failure code, or the HTTP status when the body names none. */
async function responseFailure(response) {
  try {
    const payload = await response.json();
    if (typeof payload?.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/u.test(payload.code)) return payload.code;
  } catch {
    // Stable HTTP status remains sufficient.
  }
  return `PROJECT_DESIGN_HTTP_${response.status}`;
}
