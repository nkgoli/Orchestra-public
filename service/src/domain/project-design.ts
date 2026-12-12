/**
 * ADR-360: project designs. A named design of screens, built from a fixed catalog of blocks on the
 * project's tokens, that the Agent designs and the human edits in Design mode. Orchestra keeps every
 * revision outside the repository. Each save carries the whole bounded document, so a design's
 * revision is its aggregate version and its latest event is the design itself. These are pure
 * transitions: callers persist, authorize and name the actor. A design never directs work.
 * ADR-389: the catalog grows (tables, charts, side panels, dialogs, forms, icons and more), a design
 * may be drawn as a wireframe, blocks link to screens, and subagents design too, a screen at a time.
 * Stage B: an Image may show an image the project holds, and a design keeps reusable components that
 * Component blocks place. ADR-390: screens have bars pinned to their edges, a placed component may differ
 * where it is placed, a dialog may be drawn over the screen, a few more blocks join, and a design holds
 * up to 40 screens. ADR-403: the look grows: bundled fonts and a heading font, a type scale, gradients,
 * pictures behind blocks with a tint, shadows, corners, heights, widths, patterns, uneven grids, heading
 * sizes and text variants, each a named choice. ADR-404: a design may instead be written in HTML and CSS
 * (`format: "html"`), each screen's markup on one stylesheet, read by a strict scanner and kept in its
 * canonical form.
 */
import type { CommittedDomainEvent, JsonObject } from "./platform-event.js";
import { parseProjectPointedElement, type ProjectPointedElement } from "./pointed-element.js";
import { PROJECT_DESIGN_HTML_LIMITS, ProjectDesignHtmlError, projectDesignHtmlErrorPage, projectDesignHtmlPage, projectDesignHtmlStylesheet,
  scanProjectDesignCss, scanProjectDesignHtml, type ProjectDesignHtmlRewrite, type ProjectDesignHtmlScan, type ProjectDesignHtmlTokens } from "./project-design-html.js";
import { PROJECT_DESIGN_THEME_LIMITS, projectDesignTheme } from "./project-design-themes.js";

export const PROJECT_DESIGN_EVENT_SCHEMA = "orchestra.project-design.transitioned.v1";
export const PROJECT_DESIGN_AGGREGATE_TYPE = "projectDesign";

/**
 * How big a design and a project's set of designs may grow; `bytes` bounds the whole canonical document. ADR-390: 40 screens (was 12),
 * and `settings` blocks of its component that one placement may change.
 */
export const PROJECT_DESIGN_LIMITS = { designs: 50, screens: 40, components: 20, blocks: 200, depth: 8, title: 80, summary: 280, blockId: 80, image: 400,
  settings: 40, bytes: 262_144 } as const;

export const PROJECT_DESIGN_COLORS = ["primary", "background", "surface", "text", "muted", "accent", "danger"] as const;
/**
 * The fonts a design names; ADR-403: the app bundles the six after `rounded`, and bebas-neue and caveat are for headings. ADR-479: ten more bundled
 * families after caveat, instrument-serif for headings.
 */
export const PROJECT_DESIGN_FONTS = ["sans", "serif", "mono", "rounded", "inter", "outfit", "space-grotesk", "playfair-display", "bebas-neue", "caveat", "instrument-serif", "instrument-sans", "newsreader", "bitter", "bricolage-grotesque", "manrope", "dm-sans", "sora", "ibm-plex-sans", "jetbrains-mono"] as const;
/** ADR-403: how large the design's type runs, `regular` by default. */
export const PROJECT_DESIGN_SCALES = ["compact", "regular", "expressive"] as const;
export const PROJECT_DESIGN_DEVICES = ["desktop", "tablet", "phone"] as const;
/** ADR-404: how a design is written: typed blocks (the default) or HTML and CSS. */
export const PROJECT_DESIGN_FORMATS = ["blocks", "html"] as const;

/** ADR-389: the icons the app draws itself; a design names one, never a file or URL. */
export const PROJECT_DESIGN_ICONS = ["home", "search", "settings", "user", "users", "bell", "mail", "chat", "phone", "heart", "star", "cart", "plus",
  "minus", "close", "check", "menu", "more", "arrow-left", "arrow-right", "chevron-left", "chevron-right", "chevron-down", "calendar", "clock", "trash",
  "edit", "share", "download", "upload", "lock", "eye", "filter", "play", "pause", "image", "file", "folder", "map-pin", "info", "warning", "help",
  "logout", "refresh",
  // ADR-390: icons phone apps use.
  "camera", "mic", "video", "send", "bookmark", "flag", "gift", "tag", "truck", "credit-card", "wallet", "bag", "globe", "sun", "moon", "wifi", "zap",
  "grid", "list", "sliders", "navigation", "thumbs-up", "smile", "award"] as const;

export type ProjectDesignColor = typeof PROJECT_DESIGN_COLORS[number];
export type ProjectDesignFont = typeof PROJECT_DESIGN_FONTS[number];
export type ProjectDesignScale = typeof PROJECT_DESIGN_SCALES[number];
export type ProjectDesignDevice = typeof PROJECT_DESIGN_DEVICES[number];
export type ProjectDesignIcon = typeof PROJECT_DESIGN_ICONS[number];

/**
 * The project's look: seven colors, a font, a corner radius and a spacing unit, in pixels. ADR-403: a heading font, which headings
 * use instead of `font`, and a type scale, each left out when absent or `regular`.
 */
export interface ProjectDesignTokens {
  readonly colors: Readonly<Record<ProjectDesignColor, string>>;
  readonly font: ProjectDesignFont;
  readonly headingFont?: ProjectDesignFont;
  readonly scale?: Exclude<ProjectDesignScale, "regular">;
  readonly radius: number;
  readonly spacing: number;
}

/** The tokens a design starts from; a design names only the ones it changes. */
export const PROJECT_DESIGN_DEFAULT_TOKENS: ProjectDesignTokens = {
  colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b", danger: "#dc2626" },
  font: "sans", radius: 8, spacing: 8,
};

/**
 * One property of a block: its kind, bounds and default, which canonical form omits. ADR-389 adds a
 * link to a screen, a table's rows of cells, a list of whole numbers and links from a list's items to
 * screens; an enum without a default is required. ADR-390: a text may take only a pattern, which its
 * hint describes, and a Component block's settings change blocks of its component where it is placed.
 */
export type ProjectDesignPropSpec =
  | { readonly kind: "text"; readonly max: number; readonly required?: true; readonly multiline?: true; readonly pattern?: string; readonly hint?: string }
  | { readonly kind: "enum"; readonly values: readonly string[]; readonly fallback: string }
  | { readonly kind: "enum"; readonly values: readonly string[]; readonly required: true }
  | { readonly kind: "int"; readonly min: number; readonly max: number; readonly fallback?: number }
  | { readonly kind: "bool"; readonly fallback: boolean }
  | { readonly kind: "color"; readonly fallback: ProjectDesignColor | "none"; readonly none?: true }
  | { readonly kind: "texts"; readonly minItems: number; readonly maxItems: number; readonly max: number }
  | { readonly kind: "items"; readonly minItems: number; readonly maxItems: number; readonly links?: true }
  | { readonly kind: "choice"; readonly of: string }
  | { readonly kind: "screen" }
  | { readonly kind: "cells"; readonly of: string; readonly maxItems: number; readonly max: number }
  | { readonly kind: "ints"; readonly minItems: number; readonly maxItems: number; readonly min: number; readonly max: number }
  | { readonly kind: "links"; readonly of: string }
  | { readonly kind: "image" }
  | { readonly kind: "component" }
  | { readonly kind: "settings" };

const ALIGN = ["start", "center", "end"] as const;
const TONES = ["neutral", "info", "positive", "warning", "danger"] as const;
const SIZES = ["small", "medium", "large"] as const;
const RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16"] as const;
/** ADR-403: the named choices of the look, each with its default first. */
const SHADOWS = ["none", "soft", "lifted", "dramatic"] as const;
const TINTS = ["dark", "none", "light", "primary"] as const;
const BOX_CORNERS = ["default", "square", "large", "pill"] as const;
/** ADR-403: what a container adds to its look: a gradient, a picture behind its blocks with a veil, a shadow and its corners. */
const SURFACE = {
  gradient: { kind: "color", none: true, fallback: "none" },
  image: { kind: "image" },
  tint: { kind: "enum", values: TINTS, fallback: "dark" },
  shadow: { kind: "enum", values: SHADOWS, fallback: "none" },
  corners: { kind: "enum", values: BOX_CORNERS, fallback: "default" },
} as const satisfies Readonly<Record<string, ProjectDesignPropSpec>>;
/** ADR-390: a Rating's stars, from 0 to 5 in halves, written as text because tool arguments take whole numbers only. */
export const PROJECT_DESIGN_RATING = "^(?:[0-4](?:\\.5)?|5)$";

/**
 * The block catalog. Containers hold blocks in `content`; the rest are leaves. Integers that size
 * space count the design's spacing unit. Colors name tokens. An Image is a labeled placeholder unless
 * it names an image the project holds: a design carries no URLs, scripts, HTML or CSS. ADR-389 appends
 * fifteen blocks, `goesTo` and `links` name screens of the same design, and a Component block places
 * one of the design's components.
 */
export const PROJECT_DESIGN_CATALOG = {
  Stack: { container: true, props: {
    direction: { kind: "enum", values: ["column", "row"], fallback: "column" },
    gap: { kind: "int", min: 0, max: 12, fallback: 2 },
    padding: { kind: "int", min: 0, max: 16, fallback: 0 },
    align: { kind: "enum", values: ["stretch", "start", "center", "end"], fallback: "stretch" },
    justify: { kind: "enum", values: ["start", "center", "end", "between"], fallback: "start" },
    background: { kind: "color", none: true, fallback: "none" },
    rounded: { kind: "bool", fallback: false },
    border: { kind: "bool", fallback: false },
    wrap: { kind: "bool", fallback: false },
    scroll: { kind: "bool", fallback: false },
    // ADR-403: the look a section takes, a hero's height and a centered column's width.
    ...SURFACE,
    minHeight: { kind: "enum", values: ["none", "short", "medium", "tall", "screen"], fallback: "none" },
    maxWidth: { kind: "enum", values: ["none", "narrow", "medium", "wide"], fallback: "none" },
    pattern: { kind: "enum", values: ["none", "dots", "grid", "lines"], fallback: "none" },
  } },
  Grid: { container: true, props: {
    columns: { kind: "int", min: 1, max: 6, fallback: 2 },
    gap: { kind: "int", min: 0, max: 12, fallback: 2 },
    // ADR-403: uneven columns, which replace the equal ones, and how the cells line up.
    template: { kind: "enum", values: ["equal", "1:2", "2:1", "1:3", "3:1", "1:1:2", "1:2:1", "2:1:1"], fallback: "equal" },
    align: { kind: "enum", values: ["stretch", "start", "center", "end"], fallback: "stretch" },
  } },
  Card: { container: true, props: {
    padding: { kind: "int", min: 0, max: 16, fallback: 4 },
    background: { kind: "color", fallback: "surface" },
    elevated: { kind: "bool", fallback: false },
    goesTo: { kind: "screen" },
    ...SURFACE,
  } },
  Heading: { container: false, props: {
    text: { kind: "text", max: 160, required: true },
    level: { kind: "int", min: 1, max: 4, fallback: 1 },
    align: { kind: "enum", values: ALIGN, fallback: "start" },
    color: { kind: "color", fallback: "text" },
    // ADR-403: display sizes that follow the screen's width, weight, capitals and letter spacing.
    size: { kind: "enum", values: ["default", "large", "display", "hero"], fallback: "default" },
    weight: { kind: "enum", values: ["bold", "regular", "medium", "black"], fallback: "bold" },
    uppercase: { kind: "bool", fallback: false },
    tracking: { kind: "enum", values: ["normal", "tight", "wide"], fallback: "normal" },
  } },
  Text: { container: false, props: {
    text: { kind: "text", max: 2000, required: true, multiline: true },
    size: { kind: "enum", values: ["small", "body", "large"], fallback: "body" },
    weight: { kind: "enum", values: ["regular", "medium", "bold"], fallback: "regular" },
    color: { kind: "color", fallback: "text" },
    align: { kind: "enum", values: ALIGN, fallback: "start" },
    // ADR-403: an eyebrow over a heading, a lead paragraph, a quote or a caption.
    variant: { kind: "enum", values: ["plain", "eyebrow", "lead", "quote", "caption"], fallback: "plain" },
  } },
  Image: { container: false, props: {
    alt: { kind: "text", max: 120, required: true },
    ratio: { kind: "enum", values: RATIOS, fallback: "16:9" },
    image: { kind: "image" },
    // ADR-403: the picture's corners and its shadow.
    corners: { kind: "enum", values: ["default", "square", "large", "circle", "arch"], fallback: "default" },
    shadow: { kind: "enum", values: SHADOWS, fallback: "none" },
  } },
  Badge: { container: false, props: {
    text: { kind: "text", max: 30, required: true },
    tone: { kind: "enum", values: TONES, fallback: "neutral" },
  } },
  Stat: { container: false, props: {
    label: { kind: "text", max: 40, required: true },
    value: { kind: "text", max: 20, required: true },
    detail: { kind: "text", max: 60 },
  } },
  Progress: { container: false, props: {
    label: { kind: "text", max: 60 },
    value: { kind: "int", min: 0, max: 100 },
    color: { kind: "color", fallback: "primary" },
  } },
  Divider: { container: false, props: {} },
  Spacer: { container: false, props: {
    size: { kind: "int", min: 1, max: 16, fallback: 4 },
  } },
  Button: { container: false, props: {
    label: { kind: "text", max: 60, required: true },
    variant: { kind: "enum", values: ["primary", "secondary", "quiet", "danger"], fallback: "primary" },
    size: { kind: "enum", values: ["small", "medium", "large"], fallback: "medium" },
    fullWidth: { kind: "bool", fallback: false },
    icon: { kind: "enum", values: ["none", ...PROJECT_DESIGN_ICONS], fallback: "none" },
    goesTo: { kind: "screen" },
    // ADR-403: square or pill-shaped corners.
    corners: { kind: "enum", values: ["default", "square", "pill"], fallback: "default" },
  } },
  Input: { container: false, props: {
    label: { kind: "text", max: 80 },
    placeholder: { kind: "text", max: 120 },
    value: { kind: "text", max: 120 },
    kind: { kind: "enum", values: ["text", "email", "password", "number", "search", "multiline"], fallback: "text" },
  } },
  Select: { container: false, props: {
    label: { kind: "text", max: 80 },
    options: { kind: "texts", minItems: 1, maxItems: 12, max: 60 },
    value: { kind: "choice", of: "options" },
  } },
  Toggle: { container: false, props: {
    label: { kind: "text", max: 80, required: true },
    on: { kind: "bool", fallback: false },
    kind: { kind: "enum", values: ["switch", "checkbox"], fallback: "switch" },
  } },
  NavBar: { container: false, props: {
    title: { kind: "text", max: 60, required: true },
    items: { kind: "texts", minItems: 0, maxItems: 8, max: 30 },
    active: { kind: "choice", of: "items" },
    links: { kind: "links", of: "items" },
  } },
  Tabs: { container: false, props: {
    items: { kind: "texts", minItems: 2, maxItems: 8, max: 30 },
    active: { kind: "choice", of: "items" },
    links: { kind: "links", of: "items" },
  } },
  List: { container: false, props: {
    items: { kind: "items", minItems: 1, maxItems: 20, links: true },
    dividers: { kind: "bool", fallback: true },
  } },
  // ADR-389: the blocks below join the catalog.
  Sidebar: { container: true, props: {
    width: { kind: "enum", values: ["narrow", "medium", "wide"], fallback: "medium" },
    background: { kind: "color", fallback: "surface" },
    padding: { kind: "int", min: 0, max: 16, fallback: 3 },
    gap: { kind: "int", min: 0, max: 12, fallback: 2 },
  } },
  Modal: { container: true, props: {
    title: { kind: "text", max: 80, required: true },
    size: { kind: "enum", values: SIZES, fallback: "medium" },
    overlay: { kind: "bool", fallback: false },
    placement: { kind: "enum", values: ["center", "bottom"], fallback: "center" },
  } },
  Table: { container: false, props: {
    columns: { kind: "texts", minItems: 1, maxItems: 8, max: 40 },
    rows: { kind: "cells", of: "columns", maxItems: 20, max: 60 },
    striped: { kind: "bool", fallback: false },
  } },
  Chart: { container: false, props: {
    kind: { kind: "enum", values: ["bar", "line", "area", "pie"], fallback: "bar" },
    title: { kind: "text", max: 60 },
    values: { kind: "ints", minItems: 2, maxItems: 12, min: 0, max: 100 },
    labels: { kind: "texts", minItems: 0, maxItems: 12, max: 16 },
    color: { kind: "color", fallback: "primary" },
  } },
  Avatar: { container: false, props: {
    name: { kind: "text", max: 60, required: true },
    size: { kind: "enum", values: SIZES, fallback: "medium" },
    shape: { kind: "enum", values: ["circle", "square"], fallback: "circle" },
  } },
  Icon: { container: false, props: {
    name: { kind: "enum", values: PROJECT_DESIGN_ICONS, required: true },
    size: { kind: "enum", values: SIZES, fallback: "medium" },
    color: { kind: "color", fallback: "text" },
  } },
  Alert: { container: false, props: {
    tone: { kind: "enum", values: ["info", "positive", "warning", "danger"], fallback: "info" },
    title: { kind: "text", max: 80 },
    text: { kind: "text", max: 300, required: true },
  } },
  Form: { container: true, props: {
    title: { kind: "text", max: 80 },
    submit: { kind: "text", max: 40 },
    cancel: { kind: "text", max: 40 },
    goesTo: { kind: "screen" },
  } },
  Radio: { container: false, props: {
    label: { kind: "text", max: 80 },
    options: { kind: "texts", minItems: 2, maxItems: 8, max: 60 },
    value: { kind: "choice", of: "options" },
    direction: { kind: "enum", values: ["column", "row"], fallback: "column" },
  } },
  Slider: { container: false, props: {
    label: { kind: "text", max: 80 },
    value: { kind: "int", min: 0, max: 100, fallback: 50 },
  } },
  Link: { container: false, props: {
    text: { kind: "text", max: 80, required: true },
    goesTo: { kind: "screen" },
  } },
  Breadcrumbs: { container: false, props: {
    items: { kind: "texts", minItems: 2, maxItems: 6, max: 30 },
    links: { kind: "links", of: "items" },
  } },
  Pagination: { container: false, props: {
    pages: { kind: "int", min: 1, max: 99, fallback: 5 },
    current: { kind: "int", min: 1, max: 99, fallback: 1 },
  } },
  Steps: { container: false, props: {
    items: { kind: "texts", minItems: 2, maxItems: 8, max: 30 },
    current: { kind: "choice", of: "items" },
  } },
  Accordion: { container: false, props: {
    items: { kind: "items", minItems: 1, maxItems: 12 },
    open: { kind: "int", min: 0, max: 12, fallback: 1 },
  } },
  Component: { container: false, props: {
    use: { kind: "component" },
    set: { kind: "settings" },
  } },
  // ADR-390: the blocks below join the catalog.
  Map: { container: false, props: {
    label: { kind: "text", max: 80 },
    ratio: { kind: "enum", values: RATIOS, fallback: "16:9" },
    route: { kind: "bool", fallback: false },
  } },
  Rating: { container: false, props: {
    value: { kind: "text", max: 3, required: true, pattern: PROJECT_DESIGN_RATING, hint: "stars from 0 to 5 in halves, as text such as \"4.5\"" },
    count: { kind: "text", max: 40 },
    size: { kind: "enum", values: SIZES, fallback: "medium" },
  } },
} as const satisfies Record<string, { readonly container: boolean; readonly props: Readonly<Record<string, ProjectDesignPropSpec>> }>;

export type ProjectDesignBlockType = keyof typeof PROJECT_DESIGN_CATALOG;
export const PROJECT_DESIGN_BLOCK_TYPES = Object.keys(PROJECT_DESIGN_CATALOG) as readonly ProjectDesignBlockType[];

/** Properties that a block needs: a required text or list, or a Progress value. */
const REQUIRED_PROPS: Readonly<Partial<Record<ProjectDesignBlockType, readonly string[]>>> = {
  Select: ["options"], Tabs: ["items"], List: ["items"], Progress: ["value"],
  Table: ["columns"], Chart: ["values"], Radio: ["options"], Breadcrumbs: ["items"], Steps: ["items"], Accordion: ["items"], Component: ["use"],
};

/** A List's row, or an Accordion's; ADR-389: a List's row may go to a screen. */
export interface ProjectDesignListItem {
  readonly title: string;
  readonly detail?: string;
  readonly goesTo?: string;
}

/** ADR-389: one of a block's items that goes to a screen, such as a NavBar's Settings. */
export interface ProjectDesignItemLink {
  readonly item: string;
  readonly goesTo: string;
}

/** One block: its type and properties. A container's blocks are in `props.content`. */
export interface ProjectDesignBlock {
  readonly type: ProjectDesignBlockType;
  readonly props: { readonly id: string; readonly content?: readonly ProjectDesignBlock[] } & Readonly<Record<string, unknown>>;
}

/**
 * One screen: its id, title, device (desktop unless named) and blocks from the top. ADR-390: `top` and
 * `bottom` hold blocks pinned to the screen's edges, such as an app bar or a tab bar. ADR-404: a screen
 * of an HTML design holds its markup in `html`, and its `content` is empty.
 */
export interface ProjectDesignScreen {
  readonly id: string;
  readonly title: string;
  readonly device?: Exclude<ProjectDesignDevice, "desktop">;
  readonly html?: string;
  readonly top?: readonly ProjectDesignBlock[];
  readonly content: readonly ProjectDesignBlock[];
  readonly bottom?: readonly ProjectDesignBlock[];
}

/** ADR-390: where a screen holds blocks: its top bar, its content and its bottom bar, in drawing order. */
export const PROJECT_DESIGN_SCREEN_AREAS = ["top", "content", "bottom"] as const;
export type ProjectDesignScreenArea = typeof PROJECT_DESIGN_SCREEN_AREAS[number];

/** ADR-390: a screen's blocks in each of its areas, top bar first; a bar the screen does not have is empty. */
export function projectDesignScreenAreas(screen: Pick<ProjectDesignScreen, ScreenAreaKey>): { readonly area: ProjectDesignScreenArea; readonly blocks: readonly ProjectDesignBlock[] }[] {
  return PROJECT_DESIGN_SCREEN_AREAS.map((area) => ({ area, blocks: screen[area] ?? [] }));
}

/** ADR-390: every block a screen holds, its bars' included, as top-level lists in drawing order. */
export function projectDesignScreenContents(screen: Pick<ProjectDesignScreen, ScreenAreaKey>): readonly (readonly ProjectDesignBlock[])[] {
  return projectDesignScreenAreas(screen).map(({ blocks }) => blocks);
}

type ScreenAreaKey = "top" | "content" | "bottom";

/** ADR-390: the blocks a Component block changes where it is placed, by id, each with the properties that differ there. */
export type ProjectDesignSettings = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** ADR-389 stage B: a reusable part of a design, which Component blocks place; changing it changes every place it is used. */
export interface ProjectDesignComponent {
  readonly id: string;
  readonly title: string;
  readonly content: readonly ProjectDesignBlock[];
}

/** ADR-484: a catalog theme suggested for a design, with why it fits, in one line. */
export interface ProjectDesignThemeSuggestion {
  readonly theme: string;
  readonly reason: string;
}

/**
 * The whole design: its title, optional summary, tokens and screens; ADR-389: drawn as a wireframe
 * when `wireframe` is set, with the components its screens place. ADR-404: an HTML design says
 * `format: "html"` and keeps its shared stylesheet in `css`; it has no components and no wireframe.
 * ADR-484: `theme` names the catalog theme its look started from, and `themeSuggestions` the up to
 * three themes the Agent suggested for it, first choice first. A design written with a `theme` and no
 * `tokens` takes that theme's tokens.
 */
export interface ProjectDesignDocument {
  readonly title: string;
  readonly summary?: string;
  readonly format?: "html";
  readonly wireframe?: true;
  readonly tokens: ProjectDesignTokens;
  readonly theme?: string;
  readonly themeSuggestions?: readonly ProjectDesignThemeSuggestion[];
  readonly css?: string;
  readonly screens: readonly ProjectDesignScreen[];
  readonly components?: readonly ProjectDesignComponent[];
}

/** The human, the Agent or (ADR-389) a subagent that saved or removed a design. */
export interface ProjectDesignActor {
  readonly kind: "human" | "agent" | "subagent";
  readonly id: string;
}

/** A design at one revision; `document` is absent once it is removed. */
export interface ProjectDesignState {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly name: string;
  readonly version: number;
  readonly document?: ProjectDesignDocument;
  readonly savedAt: string;
  readonly savedBy: ProjectDesignActor;
  readonly createdAt: string;
}

export type ProjectDesignAction = "saved" | "removed";

/** One committed change: the action and the design's full next state. */
export interface ProjectDesignTransition {
  readonly type: typeof PROJECT_DESIGN_EVENT_SCHEMA;
  readonly action: ProjectDesignAction;
  readonly previousVersion: number;
  readonly state: ProjectDesignState;
}

/** A refused design or command, with a stable code and, for a refused document, where and what it allows. */
export class ProjectDesignError extends Error {
  override readonly name = "ProjectDesignError";

  /** Carries a stable reason code, such as DESIGN_PROP_INVALID, and an optional content-free repair hint. */
  constructor(readonly code: string, readonly detail?: string) {
    super(code);
  }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
const BLOCK_ID = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u;
// ADR-389 stage B: an image the project holds, as the artifact catalog names it: an Input by its digest, or a file a Task delivered.
const IMAGE_INPUT = /^input:[a-f0-9]{64}$/u;
const IMAGE_DELIVERED = /^deliverable:([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})\/(.+)$/u;
// A picture file has a name before its extension. ADR-488: WebP too, as image models and people often give it.
const IMAGE_FILE = /[^/]\.(?:png|jpe?g|gif|webp)$/iu;
const PATH_SEGMENT = /^[^\u0000-\u001f\u007f\\/]+$/u;
const HEX = /^#[0-9a-f]{6}$/u;
const TEXT = /^[^\s\u0000-\u001f\u007f](?:[^\u0000-\u001f\u007f]*[^\s\u0000-\u001f\u007f])?$/u;
// A Text block's paragraphs: line breaks and tabs, but no other control characters.
const MULTILINE = /^[^\s\u0000-\u001f\u007f](?:[^\u0000-\u0008\u000b-\u001f\u007f]*[^\s\u0000-\u001f\u007f])?$/u;

/** A design's name, cited as `Designs/<name>`: lowercase letters, digits and dashes. */
export function parseProjectDesignName(value: unknown): string {
  if (typeof value !== "string" || !NAME.test(value)) throw new ProjectDesignError("DESIGN_NAME_INVALID");
  return value;
}

/** The aggregate that holds one project's design of that name. */
export function projectDesignAggregateId(projectId: string, name: string): string {
  return `project-design:${projectId}:${name}`;
}

/**
 * Validates one design and returns it in canonical form: trimmed text, full tokens, and block defaults omitted. ADR-404: an HTML
 * design's markup and stylesheet in the scanner's canonical form.
 */
export function parseProjectDesignDocument(value: unknown): ProjectDesignDocument {
  const input = record(value, "DESIGN_INVALID", "design");
  const format = input["format"];
  if (format !== undefined && !PROJECT_DESIGN_FORMATS.includes(format as typeof PROJECT_DESIGN_FORMATS[number])) {
    throw new ProjectDesignError("DESIGN_FORMAT_INVALID", `format: ${PROJECT_DESIGN_FORMATS.join(" or ")}`);
  }
  if (format === "html") return parseHtmlDesign(input);
  if (input["css"] !== undefined) throw new ProjectDesignError("DESIGN_FIELD_UNKNOWN", "design.css: only an HTML design has a stylesheet; set format html");
  only(input, ["format", "title", "summary", "wireframe", "tokens", "theme", "themeSuggestions", "screens", "components"], "design");
  const title = text(input["title"], PROJECT_DESIGN_LIMITS.title, "DESIGN_TITLE_INVALID", "title");
  const summary = input["summary"] === undefined ? undefined : text(input["summary"], PROJECT_DESIGN_LIMITS.summary, "DESIGN_SUMMARY_INVALID", "summary");
  const wireframe = input["wireframe"];
  if (wireframe !== undefined && typeof wireframe !== "boolean") throw new ProjectDesignError("DESIGN_WIREFRAME_INVALID", "wireframe: true or false");
  const { tokens, theme } = designLook(input);
  const screensValue = screenList(input["screens"]);
  // ADR-389 stage B: components first, so the screens' Component blocks can name them; ADR-390: and change their blocks.
  const components = parseComponents(input["components"]);
  const scope = { components: new Map(components.map((component) => [component.id, component] as const)) };
  const screenIds = new Set<string>();
  const screens = screensValue.map((screenValue, index): ProjectDesignScreen => {
    const at = `screens[${index}]`;
    const screen = record(screenValue, "DESIGN_SCREEN_INVALID", at);
    if (screen["html"] !== undefined) throw new ProjectDesignError("DESIGN_FIELD_UNKNOWN", `${at}.html: only an HTML design's screens hold markup; set format html`);
    only(screen, ["id", "title", "device", "top", "content", "bottom"], at);
    const { id, title: screenTitle, device } = screenHead(screen, at, screenIds);
    // ADR-390: the bars and the content share the screen's block ids and its 200 blocks.
    const counter = { blocks: 0, ids: new Set<string>() };
    const top = blocks(screen["top"] ?? [], `${at}.top`, 1, counter, scope);
    const content = blocks(screen["content"] ?? [], `${at}.content`, 1, counter, scope);
    const bottom = blocks(screen["bottom"] ?? [], `${at}.bottom`, 1, counter, scope);
    return { id, title: screenTitle, ...(device === undefined ? {} : { device }), ...(top.length === 0 ? {} : { top }), content,
      ...(bottom.length === 0 ? {} : { bottom }) };
  });
  const document = { title, ...(summary === undefined ? {} : { summary }), ...(wireframe === true ? { wireframe: true as const } : {}), tokens, ...theme, screens,
    ...(components.length === 0 ? {} : { components }) };
  if (new TextEncoder().encode(JSON.stringify(document)).length > PROJECT_DESIGN_LIMITS.bytes) {
    throw new ProjectDesignError("DESIGN_TOO_LARGE", "design: at most 256 KiB; move some screens into another design");
  }
  return document;
}

/**
 * ADR-404: an HTML design: its title, summary and tokens as any design has them, its stylesheet and each screen's markup, both in the
 * scanner's canonical form. A screen keeps its id, title and device; its content stays empty and it has no bars.
 */
function parseHtmlDesign(input: Record<string, unknown>): ProjectDesignDocument {
  only(input, ["format", "title", "summary", "tokens", "theme", "themeSuggestions", "css", "screens"], "design");
  const title = text(input["title"], PROJECT_DESIGN_LIMITS.title, "DESIGN_TITLE_INVALID", "title");
  const summary = input["summary"] === undefined ? undefined : text(input["summary"], PROJECT_DESIGN_LIMITS.summary, "DESIGN_SUMMARY_INVALID", "summary");
  const { tokens, theme } = designLook(input);
  const cssValue = input["css"] ?? "";
  if (typeof cssValue !== "string") throw new ProjectDesignError("DESIGN_CSS_INVALID", "css: the design's stylesheet as text");
  const css = htmlChecked(() => scanProjectDesignCss(cssValue, { at: "css", picture: isProjectDesignPicture })).css;
  const screenIds = new Set<string>();
  const screens = screenList(input["screens"]).map((screenValue, index): ProjectDesignScreen => {
    const at = `screens[${index}]`;
    const screen = record(screenValue, "DESIGN_SCREEN_INVALID", at);
    for (const area of ["top", "bottom"] as const) {
      if (screen[area] !== undefined) throw new ProjectDesignError("DESIGN_FIELD_UNKNOWN", `${at}.${area}: an HTML design's screen has no bars; write them in its html`);
    }
    only(screen, ["id", "title", "device", "html", "content"], at);
    const { id, title: screenTitle, device } = screenHead(screen, at, screenIds);
    const content = screen["content"];
    if (content !== undefined && !(Array.isArray(content) && content.length === 0)) {
      throw new ProjectDesignError("DESIGN_HTML_INVALID", `${at}.content: an HTML design's screen holds its markup in html; leave content out`);
    }
    const markup = screen["html"] ?? "";
    if (typeof markup !== "string") throw new ProjectDesignError("DESIGN_HTML_INVALID", `${at}.html: the screen's markup as text`);
    const html = htmlChecked(() => scanProjectDesignHtml(markup.trim(), { at: `${at}.html`, picture: isProjectDesignPicture })).html;
    return { id, title: screenTitle, ...(device === undefined ? {} : { device }), html, content: [] };
  });
  const document = { title, ...(summary === undefined ? {} : { summary }), format: "html" as const, tokens, ...theme, ...(css === "" ? {} : { css }), screens };
  if (new TextEncoder().encode(JSON.stringify(document)).length > PROJECT_DESIGN_HTML_LIMITS.bytes) {
    throw new ProjectDesignError("DESIGN_TOO_LARGE", `design: at most ${PROJECT_DESIGN_HTML_LIMITS.bytes / 1024} KiB; move some screens into another design`);
  }
  return document;
}

/** A design's list of screens, one to forty. */
function screenList(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ProjectDesignError("DESIGN_SCREENS_INVALID", `screens: a list of 1 to ${PROJECT_DESIGN_LIMITS.screens} screens`);
  }
  if (value.length > PROJECT_DESIGN_LIMITS.screens) {
    throw new ProjectDesignError("DESIGN_SCREEN_LIMIT", `screens: at most ${PROJECT_DESIGN_LIMITS.screens}; move some screens into another design`);
  }
  return value;
}

/** A screen's id, unique in its design, its title and its device, which is left out for desktop. */
function screenHead(screen: Record<string, unknown>, at: string, screenIds: Set<string>):
  { readonly id: string; readonly title: string; readonly device?: Exclude<ProjectDesignDevice, "desktop"> } {
  const id = screen["id"];
  if (typeof id !== "string" || !NAME.test(id)) throw new ProjectDesignError("DESIGN_SCREEN_ID_INVALID", `${at}.id: lowercase letters, digits and dashes, such as home`);
  if (screenIds.has(id)) throw new ProjectDesignError("DESIGN_SCREEN_DUPLICATE", `${at}.id: each screen's id is unique`);
  screenIds.add(id);
  const title = text(screen["title"], PROJECT_DESIGN_LIMITS.title, "DESIGN_SCREEN_TITLE_INVALID", `${at}.title`);
  const device = screen["device"];
  if (device !== undefined && !PROJECT_DESIGN_DEVICES.includes(device as ProjectDesignDevice)) {
    throw new ProjectDesignError("DESIGN_DEVICE_INVALID", `${at}.device: ${PROJECT_DESIGN_DEVICES.join(", ")}`);
  }
  return { id, title, ...(device === undefined || device === "desktop" ? {} : { device: device as Exclude<ProjectDesignDevice, "desktop"> }) };
}

/** ADR-404: runs the scanner, whose refusal becomes the design's own, with its code and where it is. */
function htmlChecked<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof ProjectDesignHtmlError) throw new ProjectDesignError(error.code, error.detail);
    throw error;
  }
}

/** ADR-404: whether a value names one of the project's own pictures, as an Image's `image` may. */
export function isProjectDesignPicture(value: string): boolean {
  try {
    parseProjectDesignImage(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * ADR-389 stage B: a design's components, each a titled list of blocks that Component blocks place. A
 * component holds no Component blocks, so a component never places itself.
 */
function parseComponents(value: unknown): ProjectDesignComponent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProjectDesignError("DESIGN_COMPONENTS_INVALID", "components: a list of up to twenty components");
  if (value.length > PROJECT_DESIGN_LIMITS.components) throw new ProjectDesignError("DESIGN_COMPONENT_LIMIT", "components: at most twenty");
  const ids = new Set<string>();
  return value.map((componentValue, index): ProjectDesignComponent => {
    const at = `components[${index}]`;
    const component = record(componentValue, "DESIGN_COMPONENT_INVALID", at);
    only(component, ["id", "title", "content"], at);
    const id = component["id"];
    if (typeof id !== "string" || !NAME.test(id)) throw new ProjectDesignError("DESIGN_COMPONENT_ID_INVALID", `${at}.id: lowercase letters, digits and dashes, such as header`);
    if (ids.has(id)) throw new ProjectDesignError("DESIGN_COMPONENT_DUPLICATE", `${at}.id: each component's id is unique`);
    ids.add(id);
    const title = text(component["title"], PROJECT_DESIGN_LIMITS.title, "DESIGN_COMPONENT_TITLE_INVALID", `${at}.title`);
    return { id, title, content: blocks(component["content"] ?? [], `${at}.content`, 1, { blocks: 0, ids: new Set() }, {}) };
  });
}

/**
 * The blocks of a screen, component or container, each validated against the catalog. ADR-389 stage B:
 * `scope` names the design's components a Component block may place; inside a component there are none.
 * ADR-390: a Component block's settings are checked against the blocks of the component it places.
 */
function blocks(value: unknown, at: string, depth: number, counter: { blocks: number; readonly ids: Set<string> },
  scope: { readonly components?: ReadonlyMap<string, ProjectDesignComponent> }): ProjectDesignBlock[] {
  if (!Array.isArray(value)) throw new ProjectDesignError("DESIGN_BLOCKS_INVALID", `${at}: a list of blocks`);
  // An empty container at the deepest level is fine; a block below it is not.
  if (depth > PROJECT_DESIGN_LIMITS.depth && value.length > 0) throw new ProjectDesignError("DESIGN_DEPTH_LIMIT", `${at}: blocks nest at most eight deep`);
  return value.map((blockValue, index): ProjectDesignBlock => {
    const where = `${at}[${index}]`;
    counter.blocks += 1;
    if (counter.blocks > PROJECT_DESIGN_LIMITS.blocks) throw new ProjectDesignError("DESIGN_BLOCK_LIMIT", "a screen holds at most 200 blocks");
    const block = record(blockValue, "DESIGN_BLOCK_INVALID", where);
    only(block, ["type", "props"], where);
    const type = block["type"];
    if (typeof type !== "string" || !Object.hasOwn(PROJECT_DESIGN_CATALOG, type)) {
      throw new ProjectDesignError("DESIGN_BLOCK_TYPE_INVALID", `${where}.type: one of ${PROJECT_DESIGN_BLOCK_TYPES.join(", ")}`);
    }
    const spec = PROJECT_DESIGN_CATALOG[type as ProjectDesignBlockType];
    const props = record(block["props"] ?? {}, "DESIGN_BLOCK_INVALID", `${where}.props`);
    const specs = spec.props as Readonly<Record<string, ProjectDesignPropSpec>>;
    const allowed = ["id", ...Object.keys(specs), ...(spec.container ? ["content"] : [])];
    const unknown = Object.keys(props).find((key) => !allowed.includes(key));
    if (unknown !== undefined) {
      throw new ProjectDesignError("DESIGN_PROP_UNKNOWN", `${where}.props.${unknown}: ${named(type)} takes ${allowed.filter((key) => key !== "id").join(", ") || "no properties"}`);
    }
    const id = props["id"];
    if (typeof id !== "string" || !BLOCK_ID.test(id)) throw new ProjectDesignError("DESIGN_BLOCK_ID_INVALID", `${where}.props.id: a letter, then letters, digits, - or _`);
    if (counter.ids.has(id)) throw new ProjectDesignError("DESIGN_BLOCK_DUPLICATE", `${where}.props.id: each block's id is unique in its screen or component`);
    counter.ids.add(id);
    const canonical: Record<string, unknown> = { id };
    for (const [key, propSpec] of Object.entries(specs)) {
      // ADR-390: settings are read once the component they change is known.
      if (propSpec.kind === "settings") continue;
      const parsed = prop(propSpec, props[key], props, `${where}.props.${key}`, type);
      if (parsed !== undefined) canonical[key] = parsed;
    }
    for (const key of REQUIRED_PROPS[type as ProjectDesignBlockType] ?? []) {
      if (canonical[key] === undefined) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}.props.${key}: required for ${named(type)}`);
    }
    together(type as ProjectDesignBlockType, canonical, where);
    if (type === "Component") {
      const component = placed(canonical["use"] as string, where, scope);
      const set = settings(props["set"], component, `${where}.props.set`);
      if (set !== undefined) canonical["set"] = set;
    }
    if (spec.container) canonical["content"] = blocks(props["content"] ?? [], `${where}.props.content`, depth + 1, counter, scope);
    return { type: type as ProjectDesignBlockType, props: canonical as ProjectDesignBlock["props"] };
  });
}

/** One property in canonical form: undefined when absent or equal to its default. */
function prop(spec: ProjectDesignPropSpec, value: unknown, props: Record<string, unknown>, at: string, type: string): unknown {
  if (spec.kind === "text") {
    if (value === undefined) {
      if (spec.required === true) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: required for ${named(type)}`);
      return undefined;
    }
    if (spec.pattern === undefined) return text(value, spec.max, "DESIGN_PROP_INVALID", at, spec.multiline === true);
    // ADR-390: a text that takes only a pattern says what it takes, whatever is wrong with the value.
    if (typeof value !== "string" || !new RegExp(spec.pattern, "u").test(value.trim())) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: ${spec.hint ?? "text"}`);
    return value.trim();
  }
  if (value === undefined) {
    if (spec.kind === "enum" && "required" in spec) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: required for ${named(type)}`);
    return undefined;
  }
  switch (spec.kind) {
    case "enum":
      if (typeof value !== "string" || !spec.values.includes(value)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: ${spec.values.join(", ")}`);
      return "fallback" in spec && value === spec.fallback ? undefined : value;
    case "int":
      if (!Number.isSafeInteger(value) || (value as number) < spec.min || (value as number) > spec.max) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a whole number from ${spec.min} to ${spec.max}`);
      }
      return value === spec.fallback ? undefined : value;
    case "bool":
      if (typeof value !== "boolean") throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: true or false`);
      return value === spec.fallback ? undefined : value;
    case "color": {
      const allowed = [...(spec.none === true ? ["none"] : []), ...PROJECT_DESIGN_COLORS];
      if (typeof value !== "string" || !allowed.includes(value)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a token color, ${allowed.join(", ")}`);
      return value === spec.fallback ? undefined : value;
    }
    case "texts": {
      if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a list of ${spec.minItems} to ${spec.maxItems} texts`);
      }
      const texts = value.map((item, index) => text(item, spec.max, "DESIGN_PROP_INVALID", `${at}[${index}]`));
      if (new Set(texts).size !== texts.length) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: each text is different`);
      // A NavBar without items reads the same as one with an empty list.
      return texts.length === 0 ? undefined : texts;
    }
    case "items": {
      if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a list of ${spec.minItems} to ${spec.maxItems} rows`);
      }
      return value.map((itemValue, index): ProjectDesignListItem => {
        const item = record(itemValue, "DESIGN_PROP_INVALID", `${at}[${index}]`);
        only(item, spec.links === true ? ["title", "detail", "goesTo"] : ["title", "detail"], `${at}[${index}]`);
        const detail = item["detail"] === undefined ? undefined : text(item["detail"], 120, "DESIGN_PROP_INVALID", `${at}[${index}].detail`);
        const goesTo = item["goesTo"] === undefined ? undefined : screen(item["goesTo"], `${at}[${index}].goesTo`);
        return { title: text(item["title"], 80, "DESIGN_PROP_INVALID", `${at}[${index}].title`), ...(detail === undefined ? {} : { detail }),
          ...(goesTo === undefined ? {} : { goesTo }) };
      });
    }
    case "choice": {
      const choices = props[spec.of];
      if (typeof value !== "string" || !Array.isArray(choices) || !choices.some((choice) => typeof choice === "string" && choice.trim() === value.trim())) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: one of its ${spec.of}`);
      }
      return value.trim();
    }
    case "screen":
      return screen(value, at);
    case "cells": {
      // A row has at most one cell per column; a cell may be empty, and trailing empty cells are left out.
      const columns = Array.isArray(props[spec.of]) ? (props[spec.of] as unknown[]).length : 0;
      if (!Array.isArray(value) || value.length > spec.maxItems) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a list of up to ${spec.maxItems} rows`);
      const rows = value.map((rowValue, index) => {
        if (!Array.isArray(rowValue) || rowValue.length === 0 || rowValue.length > columns) {
          throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}[${index}]: a list of 1 to ${columns} cells, one per column`);
        }
        const cells = rowValue.map((cell, column) => {
          if (typeof cell === "string" && cell.trim() === "") return "";
          return text(cell, spec.max, "DESIGN_PROP_INVALID", `${at}[${index}][${column}]`);
        });
        while (cells.length > 1 && cells.at(-1) === "") cells.pop();
        return cells;
      });
      return rows.length === 0 ? undefined : rows;
    }
    case "ints": {
      if (!Array.isArray(value) || value.length < spec.minItems || value.length > spec.maxItems
        || value.some((item) => !Number.isSafeInteger(item) || (item as number) < spec.min || (item as number) > spec.max)) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a list of ${spec.minItems} to ${spec.maxItems} whole numbers from ${spec.min} to ${spec.max}`);
      }
      return [...value] as number[];
    }
    case "links": {
      const items = Array.isArray(props[spec.of]) ? (props[spec.of] as unknown[]).filter((item): item is string => typeof item === "string").map((item) => item.trim()) : [];
      if (!Array.isArray(value) || value.length > items.length) {
        throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a list of links, at most one for each of its ${spec.of}`);
      }
      const linked = new Set<string>();
      const links = value.map((linkValue, index): ProjectDesignItemLink => {
        const link = record(linkValue, "DESIGN_PROP_INVALID", `${at}[${index}]`);
        only(link, ["item", "goesTo"], `${at}[${index}]`);
        const item = typeof link["item"] === "string" ? link["item"].trim() : undefined;
        if (item === undefined || !items.includes(item)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}[${index}].item: one of its ${spec.of}`);
        if (linked.has(item)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}[${index}].item: each of its ${spec.of} links once`);
        linked.add(item);
        return { item, goesTo: screen(link["goesTo"], `${at}[${index}].goesTo`) };
      });
      return links.length === 0 ? undefined : links;
    }
    case "image":
      return parseProjectDesignImage(value, at);
    case "component":
      if (typeof value !== "string" || !NAME.test(value)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a component's id, such as header`);
      return value;
    case "settings":
      // Read by the Component block that holds them, which knows its component.
      return undefined;
  }
}

/** The value a property shows when a block leaves it out: its default, or nothing. */
function fallbackOf(spec: ProjectDesignPropSpec): unknown {
  return "fallback" in spec ? spec.fallback : undefined;
}

/**
 * ADR-390: a placed component's settings: for blocks of the component, named by id, the properties that
 * differ where it is placed. The block as this place shows it passes the checks any block passes. A
 * setting equal to what the component says is left out, and so is an entry left empty; the rest keep
 * the component's block order and each block's property order, so the form does not depend on the writer.
 */
function settings(value: unknown, component: ProjectDesignComponent, at: string): ProjectDesignSettings | undefined {
  if (value === undefined) return undefined;
  if (!isPlain(value)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: blocks of component ${component.id} by id, each with the properties that differ here`);
  const input = value;
  const changed = Object.keys(input);
  if (changed.length > PROJECT_DESIGN_LIMITS.settings) {
    throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: settings for at most ${PROJECT_DESIGN_LIMITS.settings} of the component's blocks`);
  }
  const inside = new Map(projectDesignBlocks(component.content).map(({ block }) => [block.props.id, block] as const));
  const missing = changed.find((id) => !inside.has(id));
  if (missing !== undefined) {
    const ids = [...inside.keys()];
    throw new ProjectDesignError("DESIGN_PROP_INVALID", ids.length === 0 ? `${at}.${missing}: component ${component.id} has no blocks to change`
      : `${at}.${missing}: not a block of component ${component.id}; its blocks are ${ids.slice(0, 12).join(", ")}${ids.length > 12 ? ", and more" : ""}`);
  }
  const result: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [id, block] of inside) {
    if (!Object.hasOwn(input, id)) continue;
    const where = `${at}.${id}`;
    const changes = input[id];
    if (!isPlain(changes)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}: the properties of ${named(block.type)} ${id} that differ here`);
    const specs = PROJECT_DESIGN_CATALOG[block.type].props as Readonly<Record<string, ProjectDesignPropSpec>>;
    const unknown = Object.keys(changes).find((key) => !Object.hasOwn(specs, key));
    if (unknown !== undefined) {
      const takes = Object.keys(specs);
      throw new ProjectDesignError("DESIGN_PROP_UNKNOWN", `${where}.${unknown}: ${named(block.type)} ${id} takes ${takes.join(", ") || "no settings"} here`);
    }
    const own = block.props as Readonly<Record<string, unknown>>;
    const shown: Record<string, unknown> = { ...own, ...changes };
    const merged: Record<string, unknown> = { id };
    const kept: Record<string, unknown> = {};
    for (const [key, propSpec] of Object.entries(specs)) {
      const parsed = prop(propSpec, shown[key], shown, `${where}.${key}`, block.type);
      if (parsed !== undefined) merged[key] = parsed;
      if (!Object.hasOwn(changes, key)) continue;
      const here = parsed ?? fallbackOf(propSpec) ?? (propSpec.kind === "text" ? undefined : []);
      if (JSON.stringify(here) !== JSON.stringify(own[key] ?? fallbackOf(propSpec) ?? (propSpec.kind === "text" ? undefined : []))) kept[key] = here;
    }
    for (const key of REQUIRED_PROPS[block.type] ?? []) {
      if (merged[key] === undefined) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}.${key}: required for ${named(block.type)}`);
    }
    together(block.type, merged, where, "");
    if (Object.keys(kept).length > 0) result[id] = kept;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

/** ADR-389 stage B: a Component block places a component the design has, which it returns; a component places none. */
function placed(use: string, where: string, scope: { readonly components?: ReadonlyMap<string, ProjectDesignComponent> }): ProjectDesignComponent {
  if (scope.components === undefined) throw new ProjectDesignError("DESIGN_COMPONENT_NESTED", `${where}: a component holds no Component blocks`);
  const component = scope.components.get(use);
  if (component !== undefined) return component;
  throw new ProjectDesignError("DESIGN_COMPONENT_UNKNOWN", scope.components.size === 0
    ? `${where}.props.use: this design has no components yet; add ${use} under components`
    : `${where}.props.use: one of this design's components: ${[...scope.components.keys()].join(", ")}`);
}

/**
 * ADR-389 stage B: an image the project holds, as the artifact catalog names it: `input:<sha256>`, a
 * PNG, JPEG, GIF or (ADR-488) WebP the human gave the project, or `deliverable:<task>/<path>`, an image a Task
 * delivered. Never a URL; whether it can still be read is decided where it is drawn.
 */
export function parseProjectDesignImage(value: unknown, at = "image"): string {
  const refused = () => new ProjectDesignError("DESIGN_PROP_INVALID",
    `${at}: an image the project holds, as input:<sha256> or deliverable:<task>/<path> of a PNG, JPEG, GIF or WebP`);
  if (typeof value !== "string" || value.length > PROJECT_DESIGN_LIMITS.image) throw refused();
  if (IMAGE_INPUT.test(value)) return value;
  const delivered = IMAGE_DELIVERED.exec(value);
  const segments = delivered?.[2]!.split("/") ?? [];
  if (delivered === null || !IMAGE_FILE.test(delivered[2]!) || segments.some((segment) => !PATH_SEGMENT.test(segment) || segment === "." || segment === ".."
    || segment.trim() !== segment)) {
    throw refused();
  }
  return value;
}

/** ADR-389 stage B: where an image reference is read: its artifact's id, and a delivered file's path. */
export function projectDesignImageAddress(image: string): { readonly id: string; readonly path?: string } {
  const delivered = IMAGE_DELIVERED.exec(image);
  return delivered === null ? { id: image } : { id: `deliverable:${delivered[1]!}`, path: delivered[2]! };
}

/** ADR-389: a link's screen, named by its id; the screen may be one the design does not have yet. */
function screen(value: unknown, at: string): string {
  if (typeof value !== "string" || !NAME.test(value)) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${at}: a screen's id, such as checkout`);
  return value;
}

/** ADR-389: properties that bound each other, checked once the block's own are read; `props` names where a block keeps them. */
function together(type: ProjectDesignBlockType, props: Readonly<Record<string, unknown>>, where: string, keep = ".props"): void {
  if (type === "Pagination") {
    const pages = (props["pages"] as number | undefined) ?? 5;
    if (((props["current"] as number | undefined) ?? 1) > pages) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}${keep}.current: a page from 1 to ${pages}`);
  }
  if (type === "Accordion") {
    const rows = (props["items"] as readonly unknown[]).length;
    if (((props["open"] as number | undefined) ?? 1) > rows) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}${keep}.open: 0 for none, or a row from 1 to ${rows}`);
  }
  if (type === "Chart" && ((props["labels"] as readonly unknown[] | undefined)?.length ?? 0) > (props["values"] as readonly unknown[]).length) {
    throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}${keep}.labels: at most one label for each value`);
  }
  // ADR-390: only a row scrolls sideways, and a row either wraps or scrolls.
  if (type === "Stack" && props["scroll"] === true) {
    if (props["direction"] !== "row") throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}${keep}.scroll: only a row scrolls sideways; set direction row`);
    if (props["wrap"] === true) throw new ProjectDesignError("DESIGN_PROP_INVALID", `${where}${keep}.scroll: a row either wraps or scrolls; leave out wrap`);
  }
}

/** The design's tokens in full: its own values over the defaults; ADR-403: a heading font and a scale only when given and not regular. */
function parseTokens(value: unknown): ProjectDesignTokens {
  if (value === undefined) return PROJECT_DESIGN_DEFAULT_TOKENS;
  const input = record(value, "DESIGN_TOKENS_INVALID", "tokens");
  only(input, ["colors", "font", "headingFont", "scale", "radius", "spacing"], "tokens", "DESIGN_TOKENS_INVALID");
  const colorsInput = input["colors"] === undefined ? {} : record(input["colors"], "DESIGN_TOKENS_INVALID", "tokens.colors");
  only(colorsInput, PROJECT_DESIGN_COLORS, "tokens.colors", "DESIGN_TOKENS_INVALID");
  const colors = Object.fromEntries(PROJECT_DESIGN_COLORS.map((name) => {
    const color = colorsInput[name];
    if (color === undefined) return [name, PROJECT_DESIGN_DEFAULT_TOKENS.colors[name]];
    if (typeof color !== "string" || !HEX.test(color.toLowerCase())) throw new ProjectDesignError("DESIGN_COLOR_INVALID", `tokens.colors.${name}: a color such as #2563eb`);
    return [name, color.toLowerCase()];
  })) as Record<ProjectDesignColor, string>;
  const font = input["font"] ?? PROJECT_DESIGN_DEFAULT_TOKENS.font;
  if (!PROJECT_DESIGN_FONTS.includes(font as ProjectDesignFont)) throw new ProjectDesignError("DESIGN_TOKENS_INVALID", `tokens.font: ${PROJECT_DESIGN_FONTS.join(", ")}`);
  const headingFont = input["headingFont"];
  if (headingFont !== undefined && !PROJECT_DESIGN_FONTS.includes(headingFont as ProjectDesignFont)) {
    throw new ProjectDesignError("DESIGN_TOKENS_INVALID", `tokens.headingFont: ${PROJECT_DESIGN_FONTS.join(", ")}`);
  }
  const scale = input["scale"];
  if (scale !== undefined && !PROJECT_DESIGN_SCALES.includes(scale as ProjectDesignScale)) {
    throw new ProjectDesignError("DESIGN_TOKENS_INVALID", `tokens.scale: ${PROJECT_DESIGN_SCALES.join(", ")}`);
  }
  const radius = input["radius"] ?? PROJECT_DESIGN_DEFAULT_TOKENS.radius;
  if (!Number.isSafeInteger(radius) || (radius as number) < 0 || (radius as number) > 24) throw new ProjectDesignError("DESIGN_TOKENS_INVALID", "tokens.radius: 0 to 24 pixels");
  const spacing = input["spacing"] ?? PROJECT_DESIGN_DEFAULT_TOKENS.spacing;
  if (!Number.isSafeInteger(spacing) || (spacing as number) < 2 || (spacing as number) > 16) throw new ProjectDesignError("DESIGN_TOKENS_INVALID", "tokens.spacing: 2 to 16 pixels");
  return { colors, font: font as ProjectDesignFont, ...(headingFont === undefined ? {} : { headingFont: headingFont as ProjectDesignFont }),
    ...(scale === undefined || scale === "regular" ? {} : { scale: scale as Exclude<ProjectDesignScale, "regular"> }), radius: radius as number, spacing: spacing as number };
}

/**
 * ADR-484: the design's tokens and the theme fields that travel with them: a design with a `theme` and no `tokens` takes the theme's
 * tokens, so the theme must be in the catalog; one with both keeps its own tokens and records the theme it started from.
 */
function designLook(input: Record<string, unknown>): { readonly tokens: ProjectDesignTokens; readonly theme: Pick<ProjectDesignDocument, "theme" | "themeSuggestions"> } {
  const theme = input["theme"] === undefined ? undefined : themeId(input["theme"], "theme");
  const suggestions = themeSuggestions(input["themeSuggestions"]);
  let tokens: ProjectDesignTokens;
  if (input["tokens"] === undefined && theme !== undefined) {
    const known = projectDesignTheme(theme);
    if (known === undefined) throw new ProjectDesignError("DESIGN_THEME_UNKNOWN", "theme: a theme design_themes lists");
    tokens = known.tokens;
  } else {
    tokens = parseTokens(input["tokens"]);
  }
  return { tokens, theme: { ...(theme === undefined ? {} : { theme }), ...(suggestions.length === 0 ? {} : { themeSuggestions: suggestions }) } };
}

/** ADR-484: a catalog theme's id, as design_themes lists it. */
function themeId(value: unknown, at: string): string {
  if (typeof value !== "string" || !NAME.test(value)) throw new ProjectDesignError("DESIGN_THEME_INVALID", `${at}: a theme id design_themes lists, such as nord`);
  return value;
}

/** ADR-484: up to three suggested themes, each once, with a one-line reason. */
function themeSuggestions(value: unknown): readonly ProjectDesignThemeSuggestion[] {
  if (value === undefined) return [];
  const { suggestions, reason } = PROJECT_DESIGN_THEME_LIMITS;
  if (!Array.isArray(value) || value.length > suggestions) {
    throw new ProjectDesignError("DESIGN_THEME_SUGGESTIONS_INVALID", `themeSuggestions: up to ${suggestions} of {theme, reason}, your first choice first`);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const at = `themeSuggestions[${index}]`;
    const suggestion = record(item, "DESIGN_THEME_SUGGESTIONS_INVALID", at);
    only(suggestion, ["theme", "reason"], at, "DESIGN_THEME_SUGGESTIONS_INVALID");
    const theme = themeId(suggestion["theme"], `${at}.theme`);
    if (seen.has(theme)) throw new ProjectDesignError("DESIGN_THEME_SUGGESTIONS_INVALID", `${at}.theme: suggest each theme once`);
    seen.add(theme);
    return { theme, reason: text(suggestion["reason"], reason, "DESIGN_THEME_SUGGESTIONS_INVALID", `${at}.reason`) };
  });
}

/**
 * ADR-484: a design with a catalog theme applied (its tokens become the theme's and it records the theme), its suggested themes
 * replaced, or both; everything else stays. An empty list of suggestions clears them.
 */
export function themeProjectDesign(document: ProjectDesignDocument, change: { readonly theme?: unknown; readonly suggestions?: unknown }): ProjectDesignDocument {
  if (change.theme === undefined && change.suggestions === undefined) {
    throw new ProjectDesignError("DESIGN_THEME_INVALID", "theme or suggestions: a theme to apply, the suggestions to keep, or both");
  }
  const { tokens, theme, themeSuggestions: suggested, ...rest } = document;
  return parseProjectDesignDocument({ ...rest,
    ...(change.theme === undefined ? { tokens, ...(theme === undefined ? {} : { theme }) } : { theme: change.theme }),
    ...(change.suggestions !== undefined ? { themeSuggestions: change.suggestions } : suggested === undefined ? {} : { themeSuggestions: suggested }) });
}

/**
 * ADR-484: every theme a design newly names, as its theme or a suggestion, is in the catalog. One it already named stays readable even
 * if a later catalog no longer lists it.
 */
export function assertProjectDesignThemesKnown(next: ProjectDesignDocument, previous?: ProjectDesignDocument): void {
  const named = new Set([previous?.theme, ...(previous?.themeSuggestions ?? []).map(({ theme }) => theme)]);
  const themes: (readonly [string, string | undefined])[] = [["theme", next.theme],
    ...(next.themeSuggestions ?? []).map(({ theme }, index) => [`themeSuggestions[${index}].theme`, theme] as const)];
  for (const [at, theme] of themes) {
    if (theme !== undefined && !named.has(theme) && projectDesignTheme(theme) === undefined) {
      throw new ProjectDesignError("DESIGN_THEME_UNKNOWN", `${at}: a theme design_themes lists`);
    }
  }
}

/** Creates a design, re-creates a removed one, or replaces it as its next revision. */
export function saveProjectDesign(current: ProjectDesignState | undefined, input: {
  readonly aggregateId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly name: string;
  readonly document: ProjectDesignDocument;
  readonly actor: ProjectDesignActor;
  readonly at: string;
}): ProjectDesignTransition {
  const previousVersion = current?.version ?? 0;
  return { type: PROJECT_DESIGN_EVENT_SCHEMA, action: "saved", previousVersion, state: {
    aggregateId: input.aggregateId, tenantId: input.tenantId, projectId: input.projectId, name: input.name, version: previousVersion + 1,
    document: input.document, savedAt: input.at, savedBy: { kind: input.actor.kind, id: input.actor.id },
    // A design removed and made again starts anew.
    createdAt: current?.document === undefined ? input.at : current.createdAt,
  } };
}

/** Removes a design; its earlier revisions stay in the record. */
export function removeProjectDesign(current: ProjectDesignState | undefined, input: { readonly actor: ProjectDesignActor; readonly at: string }): ProjectDesignTransition {
  if (current?.document === undefined) throw new ProjectDesignError("DESIGN_NOT_FOUND");
  const { document: _removed, ...rest } = current;
  return { type: PROJECT_DESIGN_EVENT_SCHEMA, action: "removed", previousVersion: current.version,
    state: { ...rest, version: current.version + 1, savedAt: input.at, savedBy: { kind: input.actor.kind, id: input.actor.id } } };
}

/** Rebuilds a design from its events, each of which carries the full state. */
export function replayProjectDesign(events: readonly Pick<CommittedDomainEvent, "schema" | "payload">[]): ProjectDesignState {
  if (events.length === 0) throw new ProjectDesignError("DESIGN_NOT_FOUND");
  let state: ProjectDesignState | undefined;
  for (const event of events) {
    const payload = event.payload as { readonly action?: unknown; readonly state?: ProjectDesignState };
    if (event.schema !== PROJECT_DESIGN_EVENT_SCHEMA || (payload.action !== "saved" && payload.action !== "removed") || payload.state === undefined) {
      throw new ProjectDesignError("DESIGN_EVENT_INVALID");
    }
    if (state !== undefined && payload.state.version !== state.version + 1) throw new ProjectDesignError("DESIGN_EVENT_INVALID");
    state = payload.state;
  }
  return state!;
}

/** The event payload of one transition. */
export function projectDesignPayload(value: ProjectDesignTransition): JsonObject {
  return { action: value.action, state: JSON.parse(JSON.stringify(value.state)) as JsonObject };
}

/** A project's current designs from the newest event of each, newest first; removed ones are gone. */
export function latestProjectDesigns(events: readonly CommittedDomainEvent[], projectId: string): readonly ProjectDesignState[] {
  const latest = new Map<string, ProjectDesignState>();
  for (const event of events) {
    if (event.aggregate.type !== PROJECT_DESIGN_AGGREGATE_TYPE || event.schema !== PROJECT_DESIGN_EVENT_SCHEMA) continue;
    const state = (event.payload as { readonly state?: ProjectDesignState }).state;
    if (state?.projectId !== projectId) continue;
    const known = latest.get(state.aggregateId);
    if (known === undefined || state.version > known.version) latest.set(state.aggregateId, state);
  }
  return [...latest.values()].filter(({ document }) => document !== undefined)
    .sort((left, right) => right.savedAt.localeCompare(left.savedAt) || left.name.localeCompare(right.name));
}

/** Every block of a screen, depth first, with how deep it sits. */
export function projectDesignBlocks(content: readonly ProjectDesignBlock[], depth = 0): { readonly block: ProjectDesignBlock; readonly depth: number }[] {
  return content.flatMap((block) => [{ block, depth }, ...projectDesignBlocks(block.props.content ?? [], depth + 1)]);
}

/**
 * ADR-389: the screens a block goes to, each with the property that names it: a `goesTo`, a link of its items, or a row's. ADR-390: a
 * Component block's settings may send blocks of its component elsewhere where it is placed.
 */
export function projectDesignBlockLinks(block: ProjectDesignBlock): { readonly at: string; readonly goesTo: string }[] {
  const props = block.props as Readonly<Record<string, unknown>>;
  const set = block.type === "Component" ? (props["set"] as ProjectDesignSettings | undefined) ?? {} : {};
  return [
    ...propertyLinks(props, ""),
    ...Object.entries(set).flatMap(([id, changes]) => propertyLinks(changes, `set.${id}.`)),
  ];
}

/** The screens some properties name: a `goesTo`, the links of items, and rows that go somewhere. */
function propertyLinks(props: Readonly<Record<string, unknown>>, prefix: string): { readonly at: string; readonly goesTo: string }[] {
  const rows = Array.isArray(props["items"]) ? (props["items"] as readonly unknown[]) : [];
  return [
    ...(typeof props["goesTo"] === "string" ? [{ at: `${prefix}goesTo`, goesTo: props["goesTo"] }] : []),
    ...((props["links"] as readonly ProjectDesignItemLink[] | undefined) ?? []).map((link, index) => ({ at: `${prefix}links[${index}].goesTo`, goesTo: link.goesTo })),
    ...rows.flatMap((item, index) => {
      const goesTo = item !== null && typeof item === "object" ? (item as ProjectDesignListItem).goesTo : undefined;
      return typeof goesTo === "string" ? [{ at: `${prefix}items[${index}].goesTo`, goesTo }] : [];
    }),
  ];
}

/**
 * ADR-389: links to screens the design does not have yet, each saying where it is. Screens designed in
 * parallel may link ahead, so a save keeps these links and reports them rather than refusing them.
 */
export function projectDesignLinkWarnings(document: ProjectDesignDocument): string[] {
  const screens = new Set(document.screens.map(({ id }) => id));
  const warnings: string[] = [];
  // ADR-404: an HTML screen's links to screens not designed yet, each named by the screen that has it.
  if (document.format === "html") {
    document.screens.forEach((screen, index) => {
      for (const link of projectDesignHtmlScreen(screen)?.links ?? []) {
        if (!screens.has(link)) warnings.push(`screens[${index}].html: a link to screen:${link}, which this design does not have yet`);
      }
    });
    return warnings;
  }
  const visit = (content: readonly ProjectDesignBlock[], at: string): void => content.forEach((block, index) => {
    for (const link of projectDesignBlockLinks(block)) {
      if (!screens.has(link.goesTo)) warnings.push(`${at}[${index}].props.${link.at}: this design has no screen ${link.goesTo} yet`);
    }
    visit(block.props.content ?? [], `${at}[${index}].props.content`);
  });
  document.screens.forEach((screen, index) => projectDesignScreenAreas(screen).forEach(({ area, blocks }) => visit(blocks, `screens[${index}].${area}`)));
  (document.components ?? []).forEach((component, index) => visit(component.content, `components[${index}].content`));
  return warnings;
}

/**
 * ADR-389 stage B: the images a design shows, on its screens (ADR-390: bars included) and in its components, each once in order. ADR-404:
 * an HTML design's pictures, in its stylesheet and then on each screen.
 */
export function projectDesignImages(document: Pick<ProjectDesignDocument, "screens" | "components" | "format" | "css">): string[] {
  if (document.format === "html") return [...new Set([...stylesheetPictures(document), ...document.screens.flatMap((screen) => projectDesignHtmlScreen(screen)?.pictures ?? [])])];
  return imagesOf([...document.screens.flatMap((screen) => projectDesignScreenContents(screen)), ...(document.components ?? []).map(({ content }) => content)]);
}

/**
 * ADR-389 stage B: the images one screen shows, its bars' included, with those of the components it places, each once in order. ADR-404: an
 * HTML screen's pictures and those of the stylesheet every screen shares.
 */
export function projectDesignScreenImages(document: Pick<ProjectDesignDocument, "components" | "format" | "css">,
  screen: Pick<ProjectDesignScreen, "top" | "content" | "bottom" | "html">): string[] {
  if (document.format === "html") return [...new Set([...stylesheetPictures(document), ...(projectDesignHtmlScreen(screen)?.pictures ?? [])])];
  const contents = projectDesignScreenContents(screen);
  const used = new Set(contents.flatMap((content) => projectDesignBlocks(content)).flatMap(({ block }) => block.type === "Component" ? [block.props["use"] as string] : []));
  return imagesOf([...contents, ...(document.components ?? []).filter(({ id }) => used.has(id)).map(({ content }) => content)]);
}

/**
 * The images these lists of blocks show, each once in order: an Image's picture and (ADR-403) the picture behind a Stack or Card;
 * ADR-390: with those a Component block's settings show.
 */
function imagesOf(contents: readonly (readonly ProjectDesignBlock[])[]): string[] {
  const images: string[] = [];
  const add = (image: unknown): void => { if (typeof image === "string" && !images.includes(image)) images.push(image); };
  for (const content of contents) {
    for (const { block } of projectDesignBlocks(content)) {
      if (Object.hasOwn(PROJECT_DESIGN_CATALOG[block.type].props, "image")) add(block.props["image"]);
      if (block.type === "Component") for (const changes of Object.values((block.props["set"] as ProjectDesignSettings | undefined) ?? {})) add(changes["image"]);
    }
  }
  return images;
}

/** ADR-404: what an HTML screen's stored markup holds; undefined when it no longer reads, which its render reports. */
export function projectDesignHtmlScreen(screen: Pick<ProjectDesignScreen, "html">): ProjectDesignHtmlScan | undefined {
  try {
    return scanProjectDesignHtml(screen.html ?? "", { at: "html", picture: isProjectDesignPicture });
  } catch {
    return undefined;
  }
}

/** ADR-404: the pictures an HTML design's stylesheet names. */
function stylesheetPictures(document: Pick<ProjectDesignDocument, "css">): readonly string[] {
  try {
    return scanProjectDesignCss(document.css ?? "", { at: "css", picture: isProjectDesignPicture }).pictures;
  } catch {
    return [];
  }
}

/** ADR-404: an HTML design as the design view listener reads it, from the stored document or the design view sent whole. */
export interface ProjectDesignHtmlSource {
  readonly tokens: ProjectDesignHtmlTokens;
  readonly css?: string;
  readonly screens: readonly Pick<ProjectDesignScreen, "id" | "title" | "html">[];
}

/**
 * ADR-404: what a grant serves for an HTML design: each screen's page, with its links going to the design's other screens at
 * `?screen=<id>` and its pictures to the grant's `image?ref=<reference>`, and the shared stylesheet. A link to a screen not
 * designed yet and a picture the grant does not hold are left out; a screen whose markup no longer reads serves a page that
 * says so by code. ADR-479: `drawIcon` gives each <svg data-icon> its drawing.
 */
export function projectDesignHtmlServed(design: ProjectDesignHtmlSource, pictures: ReadonlySet<string>, drawIcon?: (name: string) => string | undefined):
  { readonly pages: ReadonlyMap<string, string>; readonly stylesheet: string } {
  const screens = new Set(design.screens.map(({ id }) => id));
  const rewrite: ProjectDesignHtmlRewrite = {
    link: (screenId) => screens.has(screenId) ? `?screen=${encodeURIComponent(screenId)}` : undefined,
    picture: (reference) => pictures.has(reference) ? `image?ref=${encodeURIComponent(reference)}` : undefined,
    // ADR-479: each <svg data-icon> draws its Lucide icon with the drawing the server bundles.
    ...(drawIcon === undefined ? {} : { icon: drawIcon }),
  };
  const pages = new Map(design.screens.map((screen) => {
    try {
      const body = scanProjectDesignHtml(screen.html ?? "", { at: "html", picture: isProjectDesignPicture, rewrite }).html;
      return [screen.id, projectDesignHtmlPage({ title: screen.title, screenId: screen.id, body })] as const;
    } catch {
      return [screen.id, projectDesignHtmlErrorPage("DESIGN_RENDER_MARKUP_INVALID")] as const;
    }
  }));
  let css = "";
  try {
    css = scanProjectDesignCss(design.css ?? "", { at: "css", picture: isProjectDesignPicture, rewrite: rewrite.picture }).css;
  } catch {
    // A stylesheet that no longer reads is left out, and the screens draw on the tokens alone.
  }
  return { pages, stylesheet: projectDesignHtmlStylesheet(design.tokens, css) };
}

/**
 * ADR-389: one screen written into the latest revision, so writers can design different screens at
 * once. The screen replaces the one with its id, or joins the end. It is refused only when that same
 * screen changed after the revision the writer read (`base`), never because another screen did. The
 * whole result is validated as any save is, and a refusal inside the screen names it `screen`.
 * ADR-404: an HTML design's stylesheet is written the same way, alone or with a screen, and is refused
 * only when the stylesheet itself changed after `base`.
 */
export function writeProjectDesignScreen(latest: ProjectDesignDocument, base: ProjectDesignDocument, value: unknown, stylesheet?: unknown): ProjectDesignDocument {
  if (value === undefined && stylesheet === undefined) throw new ProjectDesignError("DESIGN_SCREEN_INVALID", "screen: a screen to write, the stylesheet (css), or both");
  const screens: unknown[] = [...latest.screens];
  let index = -1;
  if (value !== undefined) {
    const input = record(value, "DESIGN_SCREEN_INVALID", "screen");
    const id = input["id"];
    if (typeof id !== "string" || !NAME.test(id)) throw new ProjectDesignError("DESIGN_SCREEN_ID_INVALID", "screen.id: lowercase letters, digits and dashes, such as home");
    const now = latest.screens.findIndex((screen) => screen.id === id);
    const then = base.screens.find((screen) => screen.id === id);
    if (stable(now < 0 ? undefined : latest.screens[now]) !== stable(then)) {
      throw new ProjectDesignError("DESIGN_SCREEN_CONFLICT", `screen ${id}: changed after the revision you read; read the design again and keep those changes`);
    }
    index = now < 0 ? latest.screens.length : now;
    screens[index] = input;
  }
  if (stylesheet !== undefined) {
    if (latest.format !== "html") throw new ProjectDesignError("DESIGN_FIELD_UNKNOWN", "css: only an HTML design has a stylesheet");
    if ((latest.css ?? "") !== (base.css ?? "")) {
      throw new ProjectDesignError("DESIGN_CSS_CONFLICT", "css: the stylesheet changed after the revision you read; read the design again and keep those changes");
    }
  }
  const css = stylesheet ?? latest.css;
  try {
    return parseProjectDesignDocument({ ...latest, ...(css === undefined ? {} : { css }), screens });
  } catch (error) {
    if (!(error instanceof ProjectDesignError) || error.detail === undefined || index < 0) throw error;
    const prefix = `screens[${index}]`;
    throw new ProjectDesignError(error.code, error.detail.startsWith(prefix) ? `screen${error.detail.slice(prefix.length)}` : error.detail);
  }
}

/** A value as JSON with its keys in order, so two screens compare by what they say. */
function stable(value: unknown): string {
  if (value === undefined) return "";
  return JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : item);
}

/**
 * ADR-360 step 2: what the human had in view in Design mode when they wrote to the Agent: the
 * design, the revision shown (their edits saved first), the screen and the block selected, if any.
 * ADR-498: or, on an HTML design's screen, the element they pointed at.
 */
export interface ProjectDesignFocus {
  readonly name: string;
  readonly revision: number;
  readonly screenId: string;
  readonly blockId?: string;
  readonly element?: ProjectPointedElement;
}

/** Reads a message's design focus: exactly these fields, each in its design's own form; a block or an element, never both. */
export function parseProjectDesignFocus(value: unknown): ProjectDesignFocus {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ProjectDesignError("DESIGN_FOCUS_INVALID");
  const record = value as Readonly<Record<string, unknown>>;
  const { name, revision, screenId, blockId, element } = record;
  if (Object.keys(record).some((key) => !["name", "revision", "screenId", "blockId", "element"].includes(key))
    || typeof name !== "string" || !NAME.test(name) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
    || typeof screenId !== "string" || !NAME.test(screenId)
    || (blockId !== undefined && (typeof blockId !== "string" || !BLOCK_ID.test(blockId)))
    || (blockId !== undefined && element !== undefined)) throw new ProjectDesignError("DESIGN_FOCUS_INVALID");
  let pointed: ProjectPointedElement | undefined;
  try { pointed = element === undefined ? undefined : parseProjectPointedElement(element); }
  catch { throw new ProjectDesignError("DESIGN_FOCUS_INVALID"); }
  return { name, revision, screenId, ...(blockId === undefined ? {} : { blockId }), ...(pointed === undefined ? {} : { element: pointed }) };
}

/**
 * Whether a design has the focused screen, and the focused block on that screen, in its content or (ADR-390) a bar. ADR-498: an element
 * is pointed at only on an HTML design's screen.
 */
export function projectDesignHasFocus(document: ProjectDesignDocument, focus: ProjectDesignFocus): boolean {
  const screen = document.screens.find(({ id }) => id === focus.screenId);
  if (focus.element !== undefined) return screen !== undefined && document.format === "html";
  return screen !== undefined && (focus.blockId === undefined
    || projectDesignScreenContents(screen).some((content) => projectDesignBlocks(content).some(({ block }) => block.props.id === focus.blockId)));
}

/** Bounded text, trimmed: one line, or for a Text block's paragraphs, several. */
function text(value: unknown, max: number, code: string, at: string, multiline = false): string {
  if (typeof value !== "string") throw new ProjectDesignError(code, `${at}: text of 1 to ${max} characters`);
  // Windows line endings from a text field read as plain line breaks.
  const trimmed = (multiline ? value.replace(/\r\n?/gu, "\n") : value).trim();
  if (trimmed.length === 0 || trimmed.length > max || !(multiline ? MULTILINE : TEXT).test(trimmed)) {
    throw new ProjectDesignError(code, `${at}: text of 1 to ${max} characters${multiline ? "" : " on one line"}`);
  }
  return trimmed;
}

/** A block type with its article, such as "an Image". */
function named(type: string): string {
  return `${/^[AEIOU]/u.test(type) ? "an" : "a"} ${type}`;
}

/** A plain object. */
function record(value: unknown, code: string, at: string): Record<string, unknown> {
  if (!isPlain(value)) throw new ProjectDesignError(code, `${at}: an object`);
  return value;
}

/** Whether a value is a plain object rather than a list, text or nothing. */
function isPlain(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Refuses fields the document does not define. */
function only(value: Record<string, unknown>, keys: readonly string[], at: string, code = "DESIGN_FIELD_UNKNOWN"): void {
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new ProjectDesignError(code, `${at}.${unknown}: not a field; ${at} takes ${keys.join(", ")}`);
}
