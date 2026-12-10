/**
 * ADR-360/UI-175: Design mode's block catalog. Each block of the design wire contract draws with
 * the app's own components on the design's tokens, and Puck edits it through the fields named
 * here. The field table is typed against the wire's blocks, so a block or property added to the
 * contract does not compile until Design mode can edit it. The service validates every save.
 * ADR-389: fifteen more blocks, icons the app draws, links between screens that Click through
 * follows, and a wireframe look drawn from the same blocks. Stage B: an Image shows one of the
 * project's own pictures, and a Component block places a part the screens share. ADR-390: a placed
 * component shows the settings of its place, a dialog may be drawn over the screen as a sheet, rows
 * scroll sideways, fields show what was typed, and maps and ratings are drawn. ADR-403: Stacks and
 * Cards draw gradients, pictures behind their blocks under a tint, shadows, corners and patterns;
 * grids take uneven columns, headings display sizes and texts variants; words on a fill read in
 * its ink, and a wireframe leaves the look out.
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { DesignImageChoice, ProjectDesignBlock, ProjectDesignComponent, ProjectDesignDocument, ProjectDesignScreen,
  ProjectDesignTokens } from "../core/project-designs.js";
import { DESIGN_ICON_NAMES, DesignIcon } from "./design-icons.js";

export type DesignBlockType = ProjectDesignBlock["type"];
type BlockProps<T extends DesignBlockType> = Extract<ProjectDesignBlock, { readonly type: T }>["props"];
type EditableKey<T extends DesignBlockType> = Exclude<keyof BlockProps<T>, "id" | "content">;

/**
 * How Design mode edits one property. ADR-389 adds a screen to go to, links from items, a table's cells and a list of numbers;
 * stage B, a picture the project holds and one of the design's components; ADR-390, the settings of a placed component.
 */
export type DesignFieldSpec =
  | { readonly kind: "text"; readonly label: string; readonly max: number; readonly required?: true }
  | { readonly kind: "textarea"; readonly label: string; readonly max: number; readonly required?: true }
  | { readonly kind: "number"; readonly label: string; readonly min: number; readonly max: number }
  | { readonly kind: "select"; readonly label: string; readonly options: readonly string[] }
  | { readonly kind: "switch"; readonly label: string }
  | { readonly kind: "texts"; readonly label: string; readonly min: number; readonly max: number }
  | { readonly kind: "rows"; readonly label: string; readonly min: number; readonly max: number; readonly links?: true }
  | { readonly kind: "choice"; readonly label: string; readonly of: string }
  | { readonly kind: "screen"; readonly label: string }
  | { readonly kind: "links"; readonly label: string; readonly of: string; readonly max: number }
  | { readonly kind: "cells"; readonly label: string; readonly of: string; readonly max: number }
  | { readonly kind: "ints"; readonly label: string; readonly min: number; readonly max: number; readonly minItems: number; readonly maxItems: number }
  | { readonly kind: "image"; readonly label: string }
  | { readonly kind: "component"; readonly label: string }
  | { readonly kind: "settings"; readonly label: string };

/** One block as Design mode offers it: its palette label and group, whether it holds blocks, its fields and a new block's properties. */
export interface DesignBlockSpec<T extends DesignBlockType> {
  readonly label: string;
  readonly group: "Layout" | "Content" | "Controls" | "Navigation" | "Components";
  readonly container: boolean;
  readonly fields: { readonly [K in EditableKey<T>]-?: DesignFieldSpec };
  /** A new block's properties; a loaded block shows only those that are choices, numbers or switches (P10DESIGN-08). */
  readonly defaults: { readonly [K in EditableKey<T>]?: BlockProps<T>[K] };
}

const COLORS = ["primary", "background", "surface", "text", "muted", "accent", "danger"] as const;
const ALIGN = ["start", "center", "end"] as const;
const SIZES = ["small", "medium", "large"] as const;
const RATIOS = ["16:9", "4:3", "1:1", "3:4", "9:16"] as const;
/** ADR-403: the look's named choices, each with its default first. */
const SHADOWS = ["none", "soft", "lifted", "dramatic"] as const;
const TINTS = ["dark", "none", "light", "primary"] as const;
const BOX_CORNERS = ["default", "square", "large", "pill"] as const;
/** ADR-390: a rating's stars, from 0 to 5 in halves, as the design writes them. */
export const DESIGN_RATINGS = ["0", "0.5", "1", "1.5", "2", "2.5", "3", "3.5", "4", "4.5", "5"] as const;
const color = (label: string): DesignFieldSpec => ({ kind: "select", label, options: COLORS });
const goesTo: DesignFieldSpec = { kind: "screen", label: "Goes to" };

/** The catalog, in the contract's order; the palette groups the blocks. */
export const DESIGN_BLOCKS: { readonly [T in DesignBlockType]: DesignBlockSpec<T> } = {
  Stack: { label: "Stack", group: "Layout", container: true, fields: {
    direction: { kind: "select", label: "Direction", options: ["column", "row"] },
    gap: { kind: "number", label: "Gap", min: 0, max: 12 },
    padding: { kind: "number", label: "Padding", min: 0, max: 16 },
    align: { kind: "select", label: "Align", options: ["stretch", "start", "center", "end"] },
    justify: { kind: "select", label: "Justify", options: ["start", "center", "end", "between"] },
    background: { kind: "select", label: "Background", options: ["none", ...COLORS] },
    rounded: { kind: "switch", label: "Rounded corners" },
    border: { kind: "switch", label: "Border" },
    wrap: { kind: "switch", label: "Wrap" },
    scroll: { kind: "switch", label: "Scrolls sideways" },
    // ADR-403: a gradient, a picture behind the blocks under a tint, a shadow, corners, a least height, a centred width and a pattern.
    gradient: { kind: "select", label: "Gradient to", options: ["none", ...COLORS] },
    image: { kind: "image", label: "Picture behind" },
    tint: { kind: "select", label: "Picture tint", options: TINTS },
    shadow: { kind: "select", label: "Shadow", options: SHADOWS },
    corners: { kind: "select", label: "Corners", options: BOX_CORNERS },
    minHeight: { kind: "select", label: "Height at least", options: ["none", "short", "medium", "tall", "screen"] },
    maxWidth: { kind: "select", label: "Content width", options: ["none", "narrow", "medium", "wide"] },
    pattern: { kind: "select", label: "Pattern", options: ["none", "dots", "grid", "lines"] },
  }, defaults: { direction: "column", gap: 2, padding: 0, align: "stretch", justify: "start", background: "none", rounded: false, border: false, wrap: false,
    scroll: false, gradient: "none", tint: "dark", shadow: "none", corners: "default", minHeight: "none", maxWidth: "none", pattern: "none" } },
  Grid: { label: "Grid", group: "Layout", container: true, fields: {
    columns: { kind: "number", label: "Columns", min: 1, max: 6 },
    gap: { kind: "number", label: "Gap", min: 0, max: 12 },
    // ADR-403: uneven columns by their shares of the width, in place of Columns, and how the cells line up.
    template: { kind: "select", label: "Uneven columns", options: ["equal", "1:2", "2:1", "1:3", "3:1", "1:1:2", "1:2:1", "2:1:1"] },
    align: { kind: "select", label: "Align cells", options: ["stretch", "start", "center", "end"] },
  }, defaults: { columns: 2, gap: 2, template: "equal", align: "stretch" } },
  Card: { label: "Card", group: "Layout", container: true, fields: {
    padding: { kind: "number", label: "Padding", min: 0, max: 16 },
    background: color("Background"),
    elevated: { kind: "switch", label: "Raised" },
    goesTo,
    // ADR-403: as a Stack's; a shadow takes the place of Raised.
    gradient: { kind: "select", label: "Gradient to", options: ["none", ...COLORS] },
    image: { kind: "image", label: "Picture behind" },
    tint: { kind: "select", label: "Picture tint", options: TINTS },
    shadow: { kind: "select", label: "Shadow", options: SHADOWS },
    corners: { kind: "select", label: "Corners", options: BOX_CORNERS },
  }, defaults: { padding: 4, background: "surface", elevated: false, gradient: "none", tint: "dark", shadow: "none", corners: "default" } },
  Heading: { label: "Heading", group: "Content", container: false, fields: {
    text: { kind: "text", label: "Text", max: 160, required: true },
    level: { kind: "number", label: "Level", min: 1, max: 4 },
    align: { kind: "select", label: "Align", options: ALIGN },
    color: color("Color"),
    // ADR-403: display sizes that follow the screen's width, a weight, capitals and letter spacing.
    size: { kind: "select", label: "Size", options: ["default", "large", "display", "hero"] },
    weight: { kind: "select", label: "Weight", options: ["bold", "regular", "medium", "black"] },
    uppercase: { kind: "switch", label: "Capitals" },
    tracking: { kind: "select", label: "Letter spacing", options: ["normal", "tight", "wide"] },
  }, defaults: { text: "Heading", level: 1, align: "start", color: "text", size: "default", weight: "bold", uppercase: false, tracking: "normal" } },
  Text: { label: "Text", group: "Content", container: false, fields: {
    text: { kind: "textarea", label: "Text", max: 2000, required: true },
    size: { kind: "select", label: "Size", options: ["small", "body", "large"] },
    weight: { kind: "select", label: "Weight", options: ["regular", "medium", "bold"] },
    color: color("Color"),
    align: { kind: "select", label: "Align", options: ALIGN },
    // ADR-403: an eyebrow over a heading, a lead paragraph, a pull quote or a caption.
    variant: { kind: "select", label: "Style", options: ["plain", "eyebrow", "lead", "quote", "caption"] },
  }, defaults: { text: "Text", size: "body", weight: "regular", color: "text", align: "start", variant: "plain" } },
  Image: { label: "Image", group: "Content", container: false, fields: {
    alt: { kind: "text", label: "Describes", max: 120, required: true },
    ratio: { kind: "select", label: "Shape", options: RATIOS },
    image: { kind: "image", label: "Picture" },
    // ADR-403: corners that crop the picture, and a shadow.
    corners: { kind: "select", label: "Corners", options: ["default", "square", "large", "circle", "arch"] },
    shadow: { kind: "select", label: "Shadow", options: SHADOWS },
  }, defaults: { alt: "Image", ratio: "16:9", corners: "default", shadow: "none" } },
  Badge: { label: "Badge", group: "Content", container: false, fields: {
    text: { kind: "text", label: "Text", max: 30, required: true },
    tone: { kind: "select", label: "Tone", options: ["neutral", "info", "positive", "warning", "danger"] },
  }, defaults: { text: "Badge", tone: "neutral" } },
  Stat: { label: "Stat", group: "Content", container: false, fields: {
    label: { kind: "text", label: "Label", max: 40, required: true },
    value: { kind: "text", label: "Value", max: 20, required: true },
    detail: { kind: "text", label: "Detail", max: 60 },
  }, defaults: { label: "Label", value: "0" } },
  Progress: { label: "Progress", group: "Content", container: false, fields: {
    label: { kind: "text", label: "Label", max: 60 },
    value: { kind: "number", label: "Value", min: 0, max: 100 },
    color: color("Color"),
  }, defaults: { value: 50, color: "primary" } },
  Divider: { label: "Divider", group: "Content", container: false, fields: {}, defaults: {} },
  Spacer: { label: "Spacer", group: "Layout", container: false, fields: {
    size: { kind: "number", label: "Size", min: 1, max: 16 },
  }, defaults: { size: 4 } },
  Button: { label: "Button", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 60, required: true },
    variant: { kind: "select", label: "Variant", options: ["primary", "secondary", "quiet", "danger"] },
    size: { kind: "select", label: "Size", options: ["small", "medium", "large"] },
    fullWidth: { kind: "switch", label: "Full width" },
    icon: { kind: "select", label: "Icon", options: ["none", ...DESIGN_ICON_NAMES] },
    goesTo,
    // ADR-403: square or pill-shaped corners.
    corners: { kind: "select", label: "Corners", options: ["default", "square", "pill"] },
  }, defaults: { label: "Button", variant: "primary", size: "medium", fullWidth: false, icon: "none", corners: "default" } },
  Input: { label: "Input", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 80 },
    placeholder: { kind: "text", label: "Placeholder", max: 120 },
    value: { kind: "text", label: "Typed", max: 120 },
    kind: { kind: "select", label: "Kind", options: ["text", "email", "password", "number", "search", "multiline"] },
  }, defaults: { label: "Label", kind: "text" } },
  Select: { label: "Select", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 80 },
    options: { kind: "texts", label: "Options", min: 1, max: 12 },
    value: { kind: "choice", label: "Shows", of: "options" },
  }, defaults: { label: "Label", options: ["Option 1", "Option 2"], value: "Option 1" } },
  Toggle: { label: "Toggle", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 80, required: true },
    on: { kind: "switch", label: "On" },
    kind: { kind: "select", label: "Kind", options: ["switch", "checkbox"] },
  }, defaults: { label: "Toggle", on: false, kind: "switch" } },
  NavBar: { label: "Nav bar", group: "Navigation", container: false, fields: {
    title: { kind: "text", label: "Title", max: 60, required: true },
    items: { kind: "texts", label: "Links", min: 0, max: 8 },
    active: { kind: "choice", label: "Active link", of: "items" },
    links: { kind: "links", label: "Go to screens", of: "items", max: 8 },
  }, defaults: { title: "App", items: ["Home", "Settings"] } },
  Tabs: { label: "Tabs", group: "Navigation", container: false, fields: {
    items: { kind: "texts", label: "Tabs", min: 2, max: 8 },
    active: { kind: "choice", label: "Active tab", of: "items" },
    links: { kind: "links", label: "Go to screens", of: "items", max: 8 },
  }, defaults: { items: ["First", "Second"], active: "First" } },
  List: { label: "List", group: "Navigation", container: false, fields: {
    items: { kind: "rows", label: "Rows", min: 1, max: 20, links: true },
    dividers: { kind: "switch", label: "Dividers" },
  }, defaults: { items: [{ title: "Item" }], dividers: true } },
  Sidebar: { label: "Sidebar", group: "Layout", container: true, fields: {
    width: { kind: "select", label: "Width", options: ["narrow", "medium", "wide"] },
    background: color("Background"),
    padding: { kind: "number", label: "Padding", min: 0, max: 16 },
    gap: { kind: "number", label: "Gap", min: 0, max: 12 },
  }, defaults: { width: "medium", background: "surface", padding: 3, gap: 2 } },
  Modal: { label: "Dialog", group: "Layout", container: true, fields: {
    title: { kind: "text", label: "Title", max: 80, required: true },
    size: { kind: "select", label: "Size", options: SIZES },
    overlay: { kind: "switch", label: "Over the screen" },
    placement: { kind: "select", label: "Placement", options: ["center", "bottom"] },
  }, defaults: { title: "Dialog", size: "medium", overlay: false, placement: "center" } },
  Table: { label: "Table", group: "Content", container: false, fields: {
    columns: { kind: "texts", label: "Columns", min: 1, max: 8 },
    rows: { kind: "cells", label: "Rows", of: "columns", max: 20 },
    striped: { kind: "switch", label: "Striped" },
  }, defaults: { columns: ["Name", "Status"], rows: [["Item", "Active"]], striped: false } },
  Chart: { label: "Chart", group: "Content", container: false, fields: {
    kind: { kind: "select", label: "Kind", options: ["bar", "line", "area", "pie"] },
    title: { kind: "text", label: "Title", max: 60 },
    values: { kind: "ints", label: "Values", min: 0, max: 100, minItems: 2, maxItems: 12 },
    labels: { kind: "texts", label: "Labels", min: 0, max: 12 },
    color: color("Color"),
  }, defaults: { kind: "bar", values: [40, 65, 50, 80, 60], color: "primary" } },
  Avatar: { label: "Avatar", group: "Content", container: false, fields: {
    name: { kind: "text", label: "Name", max: 60, required: true },
    size: { kind: "select", label: "Size", options: SIZES },
    shape: { kind: "select", label: "Shape", options: ["circle", "square"] },
  }, defaults: { name: "Ada Lovelace", size: "medium", shape: "circle" } },
  Icon: { label: "Icon", group: "Content", container: false, fields: {
    name: { kind: "select", label: "Icon", options: DESIGN_ICON_NAMES },
    size: { kind: "select", label: "Size", options: SIZES },
    color: color("Color"),
  }, defaults: { name: "star", size: "medium", color: "text" } },
  Alert: { label: "Alert", group: "Content", container: false, fields: {
    tone: { kind: "select", label: "Tone", options: ["info", "positive", "warning", "danger"] },
    title: { kind: "text", label: "Title", max: 80 },
    text: { kind: "text", label: "Text", max: 300, required: true },
  }, defaults: { tone: "info", text: "Something to know." } },
  Form: { label: "Form", group: "Controls", container: true, fields: {
    title: { kind: "text", label: "Title", max: 80 },
    submit: { kind: "text", label: "Submit button", max: 40 },
    cancel: { kind: "text", label: "Cancel button", max: 40 },
    goesTo: { kind: "screen", label: "Submit goes to" },
  }, defaults: { submit: "Submit" } },
  Radio: { label: "Radio", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 80 },
    options: { kind: "texts", label: "Options", min: 2, max: 8 },
    value: { kind: "choice", label: "Chosen", of: "options" },
    direction: { kind: "select", label: "Direction", options: ["column", "row"] },
  }, defaults: { label: "Choose one", options: ["Option 1", "Option 2"], value: "Option 1", direction: "column" } },
  Slider: { label: "Slider", group: "Controls", container: false, fields: {
    label: { kind: "text", label: "Label", max: 80 },
    value: { kind: "number", label: "Value", min: 0, max: 100 },
  }, defaults: { label: "Volume", value: 50 } },
  Link: { label: "Link", group: "Navigation", container: false, fields: {
    text: { kind: "text", label: "Text", max: 80, required: true },
    goesTo,
  }, defaults: { text: "Link" } },
  Breadcrumbs: { label: "Breadcrumbs", group: "Navigation", container: false, fields: {
    items: { kind: "texts", label: "Places", min: 2, max: 6 },
    links: { kind: "links", label: "Go to screens", of: "items", max: 6 },
  }, defaults: { items: ["Home", "Page"] } },
  Pagination: { label: "Pagination", group: "Navigation", container: false, fields: {
    pages: { kind: "number", label: "Pages", min: 1, max: 99 },
    current: { kind: "number", label: "Current page", min: 1, max: 99 },
  }, defaults: { pages: 5, current: 1 } },
  Steps: { label: "Steps", group: "Navigation", container: false, fields: {
    items: { kind: "texts", label: "Steps", min: 2, max: 8 },
    current: { kind: "choice", label: "Current step", of: "items" },
  }, defaults: { items: ["First", "Second", "Third"], current: "First" } },
  Accordion: { label: "Accordion", group: "Navigation", container: false, fields: {
    items: { kind: "rows", label: "Rows", min: 1, max: 12 },
    open: { kind: "number", label: "Open row (0 for none)", min: 0, max: 12 },
  }, defaults: { items: [{ title: "Question", detail: "Answer" }], open: 1 } },
  Component: { label: "Component", group: "Components", container: false, fields: {
    use: { kind: "component", label: "Component" },
    set: { kind: "settings", label: "This place" },
  }, defaults: {} },
  Map: { label: "Map", group: "Content", container: false, fields: {
    label: { kind: "text", label: "Place", max: 80 },
    ratio: { kind: "select", label: "Shape", options: RATIOS },
    route: { kind: "switch", label: "Route to the pin" },
  }, defaults: { label: "Place", ratio: "16:9", route: false } },
  Rating: { label: "Rating", group: "Content", container: false, fields: {
    value: { kind: "select", label: "Stars", options: DESIGN_RATINGS },
    count: { kind: "text", label: "Count", max: 40 },
    size: { kind: "select", label: "Size", options: SIZES },
  }, defaults: { value: "4.5", size: "medium" } },
};

export const DESIGN_BLOCK_TYPES = Object.keys(DESIGN_BLOCKS) as readonly DesignBlockType[];

type Spec = DesignBlockSpec<DesignBlockType>;
/** One block's spec, read without its type parameter. */
const specOf = (type: string): Spec | undefined => (Object.hasOwn(DESIGN_BLOCKS, type) ? DESIGN_BLOCKS[type as DesignBlockType] as unknown as Spec : undefined);
const fieldsOf = (spec: Spec): [string, DesignFieldSpec][] => Object.entries(spec.fields as Record<string, DesignFieldSpec>);
/**
 * P10DESIGN-08: the defaults a loaded block shows: its choices, numbers and switches, which the service leaves out when they equal
 * the domain's own. A text or list the design leaves out stays out; the palette's starter words, such as an Input's Label, are only
 * for a new block, so loading and saving a design never adds words it did not have.
 */
const fallbacksOf = (spec: Spec): Record<string, unknown> => {
  const defaults = spec.defaults as Record<string, unknown>;
  return Object.fromEntries(fieldsOf(spec).filter(([key, field]) => Object.hasOwn(defaults, key)
    && (field.kind === "select" || field.kind === "number" || field.kind === "switch")).map(([key]) => [key, defaults[key]]));
};

/** ADR-389: a table's cells as Puck edits them, one field per column: c0, c1 and on. */
export const cellKey = (column: number): string => `c${column}`;

/** Puck's form of a block: the same type and properties, with a list of texts as rows of one text each. */
export interface DesignPuckBlock {
  readonly type: string;
  readonly props: Record<string, unknown>;
}

/** A list property's texts, as Puck's rows or the design's plain list. */
function texts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => (typeof item === "string" ? item : typeof (item as { value?: unknown } | null)?.value === "string" ? (item as { value: string }).value : ""))
    .filter((text) => text !== "");
}

/** A screen's blocks as Puck edits them: each shows its own properties, and its choices, numbers and switches fall back to their defaults. */
export function toPuckBlocks(blocks: readonly ProjectDesignBlock[]): DesignPuckBlock[] {
  return blocks.map((block) => {
    const spec = specOf(block.type)!;
    const own = block.props as Record<string, unknown>;
    const props: Record<string, unknown> = { ...fallbacksOf(spec), ...own };
    for (const [key, field] of fieldsOf(spec)) {
      if (field.kind === "texts") props[key] = ((props[key] as readonly string[] | undefined) ?? []).map((value) => ({ value }));
      // A choice left out shows nothing chosen rather than a stale default.
      if (field.kind === "choice" && own[key] === undefined) delete props[key];
      if (field.kind === "ints") props[key] = ((props[key] as readonly number[] | undefined) ?? []).map((value) => ({ value }));
      if (field.kind === "cells") {
        // Every row shows one field per column; cells the design leaves out are empty.
        const columns = texts(own[field.of]).length;
        props[key] = ((props[key] as readonly (readonly string[])[] | undefined) ?? []).map((row) =>
          Object.fromEntries(Array.from({ length: columns }, (_, column) => [cellKey(column), row[column] ?? ""])));
      }
    }
    if (spec.container) props["content"] = toPuckBlocks((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? []);
    return { type: block.type, props };
  });
}

/** A new block's properties in Puck's form, as the palette drops it; Puck gives it its id. */
export function designPuckDefaults(type: DesignBlockType): Record<string, unknown> {
  const spec = specOf(type)!;
  const [block] = toPuckBlocks([{ type, props: { id: "", ...(spec.defaults as Record<string, unknown>) } } as unknown as ProjectDesignBlock]);
  const { id: _id, ...props } = block!.props;
  return props;
}

/**
 * Puck's blocks back in the design's form: only the catalog's properties, trimmed texts, whole
 * numbers, and a choice that names one of its own list. An empty optional text is left out;
 * the service fills in and leaves out the defaults. ADR-389: a screen chosen to go to, links from
 * the block's own items, table rows with one cell per column and a list of whole numbers.
 */
export function fromPuckBlocks(items: readonly unknown[]): ProjectDesignBlock[] {
  return items.flatMap((item): ProjectDesignBlock[] => {
    if (item === null || typeof item !== "object") return [];
    const { type, props: raw } = item as { readonly type?: unknown; readonly props?: unknown };
    const spec = typeof type === "string" ? specOf(type) : undefined;
    if (spec === undefined || raw === null || typeof raw !== "object") return [];
    const input = raw as Record<string, unknown>;
    const props: Record<string, unknown> = { id: String(input["id"]) };
    for (const [key, field] of fieldsOf(spec)) {
      const value = input[key];
      switch (field.kind) {
        case "text": case "textarea": case "choice": case "screen": case "image": case "component":
          if (typeof value === "string" && value.trim() !== "") props[key] = value.trim();
          break;
        case "number": if (typeof value === "number" && Number.isFinite(value)) props[key] = Math.round(value); break;
        case "select": if (typeof value === "string") props[key] = value; break;
        case "switch": if (typeof value === "boolean") props[key] = value; break;
        case "texts": {
          if (!Array.isArray(value)) break;
          const list = value.map((row) => (typeof (row as { value?: unknown } | null)?.value === "string" ? ((row as { value: string }).value).trim() : "")).filter((text) => text !== "");
          if (list.length > 0) props[key] = list;
          break;
        }
        case "rows": {
          if (!Array.isArray(value)) break;
          props[key] = value.map((row) => {
            const entry = (row ?? {}) as { readonly title?: unknown; readonly detail?: unknown; readonly goesTo?: unknown };
            const detail = typeof entry.detail === "string" ? entry.detail.trim() : "";
            const target = field.links === true && typeof entry.goesTo === "string" ? entry.goesTo.trim() : "";
            return { title: typeof entry.title === "string" ? entry.title.trim() : "", ...(detail === "" ? {} : { detail }), ...(target === "" ? {} : { goesTo: target }) };
          });
          break;
        }
        case "ints": {
          if (!Array.isArray(value)) break;
          props[key] = value.map((row) => (row as { value?: unknown } | null)?.value).filter((number): number is number => typeof number === "number" && Number.isFinite(number))
            .map((number) => Math.round(number));
          break;
        }
        case "settings": {
          const settings = designSettings(value);
          if (settings !== undefined) props[key] = settings;
          break;
        }
        case "links": case "cells": break;
      }
    }
    // Links and cells read the block's own list as it now stands, so they follow an item or a column the human just changed.
    for (const [key, field] of fieldsOf(spec)) {
      const value = input[key];
      if (field.kind === "links" && Array.isArray(value)) {
        const own = (props[field.of] as readonly string[] | undefined) ?? [];
        const seen = new Set<string>();
        const links = value.flatMap((row) => {
          const entry = (row ?? {}) as { readonly item?: unknown; readonly goesTo?: unknown };
          const linkItem = typeof entry.item === "string" ? entry.item.trim() : "";
          const target = typeof entry.goesTo === "string" ? entry.goesTo.trim() : "";
          if (linkItem === "" || target === "" || !own.includes(linkItem) || seen.has(linkItem)) return [];
          seen.add(linkItem);
          return [{ item: linkItem, goesTo: target }];
        });
        if (links.length > 0) props[key] = links;
      }
      if (field.kind === "cells" && Array.isArray(value)) {
        const columns = ((props[field.of] as readonly string[] | undefined) ?? []).length;
        const rows = value.map((row) => {
          const entry = (row ?? {}) as Record<string, unknown>;
          const cells = Array.from({ length: columns }, (_, column) => typeof entry[cellKey(column)] === "string" ? (entry[cellKey(column)] as string).trim() : "");
          while (cells.length > 1 && cells.at(-1) === "") cells.pop();
          return cells.length === 0 ? [""] : cells;
        });
        if (rows.length > 0) props[key] = rows;
      }
    }
    for (const [key, field] of fieldsOf(spec)) {
      if (field.kind !== "choice" || props[key] === undefined) continue;
      const list = props[field.of];
      if (!Array.isArray(list) || !list.includes(props[key])) delete props[key];
    }
    if (spec.container) props["content"] = fromPuckBlocks(Array.isArray(input["content"]) ? input["content"] : []);
    return [{ type: type as DesignBlockType, props } as ProjectDesignBlock];
  });
}

/** Whether two lists of blocks say the same, a choice, number or switch equal to its default counting as left out. */
export function sameDesignBlocks(left: readonly ProjectDesignBlock[], right: readonly ProjectDesignBlock[]): boolean {
  const plain = (blocks: readonly ProjectDesignBlock[]): unknown[] => blocks.map((block) => {
    const spec = specOf(block.type)!;
    const defaults = fallbacksOf(spec);
    const props = Object.fromEntries(Object.entries(block.props as Record<string, unknown>)
      .filter(([key, value]) => key !== "content" && JSON.stringify(value) !== JSON.stringify(defaults[key]))
      .sort(([a], [b]) => a.localeCompare(b)));
    return { type: block.type, props, content: plain((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? []) };
  });
  return JSON.stringify(plain(left)) === JSON.stringify(plain(right));
}

/** ADR-390: a screen's blocks in drawing order: its top bar, its content and its bottom bar. */
export function designScreenParts(screen: Pick<ProjectDesignScreen, "top" | "content" | "bottom">): readonly (readonly ProjectDesignBlock[])[] {
  return [screen.top ?? [], screen.content, screen.bottom ?? []];
}

/** ADR-390: a placed component's settings as the design holds them: for each block, by id, its changed properties; empty entries left out. */
export function designSettings(value: unknown): Record<string, Record<string, unknown>> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).flatMap(([id, changes]) => changes !== null && typeof changes === "object"
    && !Array.isArray(changes) && Object.keys(changes).length > 0 ? [[id, { ...(changes as Record<string, unknown>) }] as const] : []);
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** ADR-390: a component's blocks as one place shows them: each block its settings name with those properties; ids and blocks stay the component's. */
export function designPlacedBlocks(blocks: readonly ProjectDesignBlock[], settings: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined): readonly ProjectDesignBlock[] {
  if (settings === undefined) return blocks;
  return blocks.map((block) => {
    const { id: _id, content: _content, ...changes } = (Object.hasOwn(settings, block.props.id) ? settings[block.props.id] : undefined) ?? {};
    const content = (block.props as { readonly content?: readonly ProjectDesignBlock[] }).content;
    return { ...block, props: { ...block.props, ...changes, ...(content === undefined ? {} : { content: designPlacedBlocks(content, settings) }) } } as ProjectDesignBlock;
  });
}

/**
 * Words for what a design still needs before it saves, or none: each required text filled and every text within its length.
 * ADR-389 stage B: components are checked as screens are, and every Component block places one the design has.
 */
export function designProblems(document: ProjectDesignDocument): string[] {
  // The title and every screen's title are text of at least one character (ADR-360 step 3 edits them).
  const problems: string[] = document.title.trim() === "" ? ["The design needs a title."] : [];
  for (const screen of document.screens) if (screen.title.trim() === "") problems.push(`Screen ${screen.id} needs a title.`);
  for (const component of document.components ?? []) if (component.title.trim() === "") problems.push(`Component ${component.id} needs a title.`);
  const placed = new Set((document.components ?? []).map(({ id }) => id));
  const visit = (blocks: readonly ProjectDesignBlock[], screen: Pick<ProjectDesignScreen, "title">): void => {
    for (const block of blocks) {
      const spec = specOf(block.type)!;
      const props = block.props as Record<string, unknown>;
      for (const [key, field] of fieldsOf(spec)) {
        if (field.kind !== "text" && field.kind !== "textarea") continue;
        const value = props[key];
        if (value === undefined && field.required === true) problems.push(`${screen.title}: the ${spec.label.toLowerCase()} ${block.props.id} needs its ${field.label.toLowerCase()}.`);
        if (typeof value === "string" && value.length > field.max) {
          problems.push(`${screen.title}: the ${spec.label.toLowerCase()} ${block.props.id} has a ${field.label.toLowerCase()} over ${field.max} characters.`);
        }
      }
      if (block.type === "Component" && !placed.has(String(props["use"] ?? ""))) {
        problems.push(`${screen.title}: the component block ${block.props.id} needs one of this design's components.`);
      }
      visit((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? [], screen);
    }
  };
  // ADR-390: a screen's bars are checked as its content is.
  for (const screen of document.screens) for (const blocks of designScreenParts(screen)) visit(blocks, screen);
  for (const component of document.components ?? []) visit(component.content, component);
  return problems;
}

/** ADR-402: a device a screen is previewed on; a design's screens name desktop (the default), tablet or phone. */
export type DesignPreviewDevice = "web" | "desktop" | "tablet" | "phone";

/** ADR-366/ADR-402: the width each fixed device lays a screen out at, in Design mode and on the render page; Web takes the canvas's own width. */
export const DESIGN_DEVICE_WIDTHS = { desktop: 1280, tablet: 768, phone: 390 } as const;

/** ADR-389: the greys a wireframe draws with instead of the design's colors. */
export const DESIGN_WIREFRAME_COLORS: Readonly<ProjectDesignTokens["colors"]> = {
  primary: "#4b5563", background: "#ffffff", surface: "#f3f4f6", text: "#111827", muted: "#9ca3af", accent: "#d1d5db", danger: "#4b5563",
};

/** ADR-403: a #rrggbb color's relative luminance, from 0 for black to 1 for white (WCAG 2). */
function luminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/iu.test(hex)) return 0;
  const channel = (at: number): number => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** ADR-403: how far apart two colors read, from 1 to 21 (WCAG 2 contrast ratio). */
function contrast(left: string, right: string): number {
  const [light, dark] = [luminance(left), luminance(right)].sort((a, b) => b - a) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** ADR-403: the stand-ins for a picture under a dark or a light tint, which pick the words' ink there. */
const TINTED = { dark: "#2a2a2a", light: "#f0f0f0" } as const;

/**
 * ADR-403: the ink words take on each fill, as CSS variables. Words keep the design's text color wherever it reads (4.5:1); elsewhere
 * they take whichever of a light and a dark ink reads better: the lighter and the darker of the design's text and background colors, or
 * white and near-black when those are not light or dark enough. Muted words keep the muted color where it reads (3:1), else a softer ink;
 * links and quiet buttons keep the primary color where it reads (3:1), else the ink, and the stylesheet gives them the ink on a gradient.
 * Shadows use the dark ink.
 */
function designInks(colors: Readonly<ProjectDesignTokens["colors"]>): Record<string, string> {
  const [lighter, darker] = luminance(colors.text) >= luminance(colors.background) ? [colors.text, colors.background] : [colors.background, colors.text];
  const light = luminance(lighter) >= 0.5 ? lighter : "#ffffff";
  const dark = luminance(darker) <= 0.2 ? darker : "#111827";
  const on = (name: string, fill: string): [string, string][] => {
    let ink = colors.text;
    if (contrast(ink, fill) < 4.5) {
      ink = contrast(light, fill) >= contrast(dark, fill) ? light : dark;
      // Use the same fallback as the HTML renderer when neither theme ink reads on a mid-tone fill.
      if (contrast(ink, fill) < 4.5) ink = contrast("#000000", fill) >= contrast("#ffffff", fill) ? "#000000" : "#ffffff";
    }
    const muted = ink === colors.text && contrast(colors.muted, fill) >= 3 ? colors.muted : `color-mix(in srgb, ${ink} 72%, transparent)`;
    return [[`--design-on-${name}`, ink], [`--design-on-${name}-muted`, muted], [`--design-on-${name}-link`, contrast(colors.primary, fill) >= 3 ? colors.primary : ink]];
  };
  return Object.fromEntries([...COLORS.flatMap((name) => on(name, colors[name])), ...on("dark-tint", TINTED.dark), ...on("light-tint", TINTED.light),
    ["--design-shadow-color", dark]]);
}

/**
 * The design's tokens as the screen's CSS variables, set on the canvas so every block reads them; a wireframe reads greys. ADR-403: with
 * the ink words take on each fill.
 */
export function designTokenStyle(tokens: ProjectDesignTokens, wireframe = false): CSSProperties {
  const colors = wireframe ? DESIGN_WIREFRAME_COLORS : tokens.colors;
  return {
    ...Object.fromEntries(COLORS.map((name) => [`--design-${name}`, colors[name]])),
    "--design-radius": `${tokens.radius}px`, "--design-spacing": `${tokens.spacing}px`,
    ...designInks(colors),
  } as CSSProperties;
}

/** ADR-403: the screen's own classes: its font, its headings' font, its type scale and the wireframe look. */
export function designScreenClass(tokens: ProjectDesignTokens, wireframe = false): string {
  return classes("design-screen", `design-font--${tokens.font}`, `design-heading-font--${tokens.headingFont ?? tokens.font}`,
    tokens.scale !== undefined && tokens.scale !== "regular" && `design-scale--${tokens.scale}`, wireframe && "design-screen--wireframe");
}

/** ADR-403: whether the screen is drawn as a wireframe, which leaves out gradients, patterns and pictures behind blocks. */
export const DesignWireframeContext = createContext(false);

/**
 * ADR-389: Click through. While it is on, a linked block follows its link to the screen it names;
 * elsewhere, in the editor, on reviews and in renders, links draw and do nothing.
 */
export const DesignFollowContext = createContext<((screenId: string) => void) | undefined>(undefined);

/**
 * ADR-389 stage B: the project's pictures as a screen shows them. `src` gives a URL for a design image reference, or nothing
 * while it loads or when it cannot be shown, and the Image draws its placeholder; the picker offers `choices`, read on request.
 */
export interface DesignPictures {
  readonly src: (image: string) => string | undefined;
  readonly choices?: readonly DesignImageChoice[] | "loading" | "failed" | undefined;
  readonly loadChoices?: (() => void) | undefined;
}
export const DesignPicturesContext = createContext<DesignPictures | undefined>(undefined);

/** ADR-389 stage B: the design's components by id, which Component blocks draw. */
export const DesignComponentsContext = createContext<ReadonlyMap<string, ProjectDesignComponent>>(new Map());

/** The props that make an element follow a link while Click through is on, or none. */
function useFollow(): (screenId: unknown) => Record<string, unknown> {
  const follow = useContext(DesignFollowContext);
  return (screenId) => follow === undefined || typeof screenId !== "string" ? {} : {
    role: "link", tabIndex: 0, "data-goes-to": screenId, title: `Goes to ${screenId}`,
    onClick: (event: { stopPropagation(): void }) => { event.stopPropagation(); follow(screenId); },
    onKeyDown: (event: KeyboardEvent) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); follow(screenId); } },
  };
}

/** ADR-403: a picture behind a Stack's or Card's blocks, as an absolute URL once it can be shown; one that fails to load is left out. */
function useBackdrop(image: unknown): string | undefined {
  const pictures = useContext(DesignPicturesContext);
  const source = typeof image === "string" ? pictures?.src(image) : undefined;
  const [failed, setFailed] = useState<string>();
  useEffect(() => {
    if (source === undefined || typeof Image === "undefined") return undefined;
    const probe = new Image();
    probe.onerror = () => setFailed(source);
    probe.src = source;
    return () => { probe.onerror = null; };
  }, [source]);
  if (source === undefined || failed === source) return undefined;
  // The URL goes into a CSS variable, which a stylesheet would resolve against its own address; an absolute one reads the same anywhere.
  try { return new URL(source, document.baseURI).href; } catch { return undefined; }
}

/**
 * ADR-403: what a Stack or Card draws behind its blocks, as classes and the picture's variable: its fill, a gradient from it, a picture
 * under a tint that sets the words' ink, and a pattern over them all. A wireframe draws the fill alone.
 */
function useSurface({ background, gradient, image, tint, pattern }: Readonly<Record<string, unknown>>): { readonly className: string; readonly style: CSSProperties } {
  const wireframe = useContext(DesignWireframeContext);
  const picture = useBackdrop(wireframe ? undefined : image);
  const fill = typeof background === "string" && background !== "none" ? background : undefined;
  const blend = !wireframe && typeof gradient === "string" && gradient !== "none" ? gradient : undefined;
  const texture = !wireframe && typeof pattern === "string" && pattern !== "none" ? pattern : undefined;
  return {
    className: classes(fill !== undefined && `design-bg--${fill}`, (blend !== undefined || picture !== undefined || texture !== undefined) && "design-surface",
      blend !== undefined && `design-gradient design-gradient-from--${fill ?? "background"} design-gradient-to--${blend}`,
      picture !== undefined && "design-picture", picture !== undefined && typeof tint === "string" && tint !== "none" && `design-tint--${tint}`,
      texture !== undefined && `design-pattern--${texture}`),
    style: picture === undefined ? {} : { "--design-picture-layer": `url("${picture.replace(/["\\\n\r]/gu, (character) => `\\${character.charCodeAt(0).toString(16)} `)}")` } as CSSProperties,
  };
}

/** ADR-403: a named choice as a class, or none for its default. */
const choice = (prefix: string, value: unknown, fallback: string): string | false => typeof value === "string" && value !== fallback && `${prefix}${value}`;

/** The screen an item links to, from a block's links. */
function linkOf(links: unknown, item: string): string | undefined {
  return Array.isArray(links) ? (links as readonly { readonly item?: unknown; readonly goesTo?: unknown }[]).find((link) => link.item === item)?.goesTo as string | undefined : undefined;
}

/** Class names joined, falsy ones skipped. */
const classes = (...names: readonly (string | false | undefined)[]): string => names.filter(Boolean).join(" ");
/** A count of spacing units, as the CSS variable a block's rule multiplies. */
const units = (name: string, value: unknown): CSSProperties => ({ [name]: String(value) } as CSSProperties);

/** A slot Puck fills with a container's blocks; outside the editor, the blocks themselves. */
type Slot = (props?: { readonly className?: string; readonly style?: CSSProperties }) => ReactNode;
type RenderProps = Record<string, unknown> & { readonly content?: Slot };

/** A Chart's marks on a 100 by 40 box: bars, a line, an area or the slices of a pie. */
function ChartMarks({ kind, values }: { readonly kind: string; readonly values: readonly number[] }) {
  const count = Math.max(values.length, 1);
  const y = (value: number) => 38 - value * 0.36;
  if (kind === "pie") {
    const total = values.reduce((sum, value) => sum + value, 0) || 1;
    let angle = -Math.PI / 2;
    return (<>{values.map((value, index) => {
      const start = angle;
      angle += (value / total) * Math.PI * 2;
      const large = angle - start > Math.PI ? 1 : 0;
      const point = (at: number) => `${50 + 18 * Math.cos(at)} ${20 + 18 * Math.sin(at)}`;
      return <path key={index} className={`design-chart__slice design-chart__slice--${index % 6}`} d={`M50 20 L${point(start)} A18 18 0 ${large} 1 ${point(angle)} Z`} />;
    })}</>);
  }
  if (kind === "line" || kind === "area") {
    const points = values.map((value, index) => `${(index / Math.max(count - 1, 1)) * 100} ${y(value)}`);
    return (<>
      {kind === "area" && <path className="design-chart__area" d={`M0 38 L${points.join(" L")} L100 38 Z`} />}
      <polyline className="design-chart__line" points={points.join(" ")} />
    </>);
  }
  const slot = 100 / count;
  return (<>{values.map((value, index) => (
    <rect key={index} className="design-chart__bar" x={index * slot + slot * 0.2} y={y(value)} width={slot * 0.6} height={38 - y(value)} rx={0.8} />
  ))}</>);
}

/** The pages a Pagination shows: every page up to seven, otherwise the ends and the current one's neighbors, with gaps. */
function pagesShown(pages: number, current: number): (number | "gap")[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index + 1);
  const near = [1, current - 1, current, current + 1, pages].filter((page) => page >= 1 && page <= pages);
  const unique = [...new Set(near)].sort((a, b) => a - b);
  return unique.flatMap((page, index) => index > 0 && page - unique[index - 1]! > 1 ? ["gap" as const, page] : [page]);
}

/** ADR-390: a rating's star, and its left half for half a star. */
const STAR = "M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z";
const HALF_STAR = "M12 3L9.2 8.7 3 9.6l4.5 4.4-1.1 6.2L12 17.3z";

/** A person's initials from their name: the first letters of the first two words. */
function initials(name: string): string {
  return name.split(/\s+/u).filter(Boolean).slice(0, 2).map((word) => word.charAt(0).toUpperCase()).join("");
}

/** Each block drawn with the app's components; a container's blocks go in its slot. Each is a component, so links can follow. */
export const DESIGN_RENDERERS: { readonly [T in DesignBlockType]: (props: RenderProps) => ReactNode } = {
  // ADR-403: its surface, shadow, corners, least height, centred width and pattern.
  Stack: function Stack({ direction, gap, padding, align, justify, background, rounded, border, wrap, scroll, gradient, image, tint, shadow, corners, minHeight,
    maxWidth, pattern, content: Content }) {
    const surface = useSurface({ background, gradient, image, tint, pattern });
    return Content === undefined ? null : (
      <Content className={classes("design-stack", `design-stack--${String(direction)}`, `design-align--${String(align)}`, `design-justify--${String(justify)}`,
        wrap === true && "design-stack--wrap", scroll === true && direction === "row" && "design-stack--scroll", rounded === true && "design-rounded", border === true && "design-border",
        surface.className, choice("design-shadow--", shadow, "none"), choice("design-corners--", corners, "default"), choice("design-min-height--", minHeight, "none"),
        choice("design-max-width--", maxWidth, "none"))}
        style={{ ...units("--design-gap", gap), ...units("--design-pad", padding), ...surface.style }} />
    );
  },
  // ADR-403: uneven columns take the place of equal ones.
  Grid: ({ columns, gap, template, align, content: Content }) => {
    const uneven = typeof template === "string" && template !== "equal";
    return Content === undefined ? null : (
      <Content className={classes("design-grid", uneven && `design-grid--template design-grid--t${String(template).replaceAll(":", "-")}`, choice("design-align--", align, "stretch"))}
        style={{ ...(uneven ? {} : units("--design-columns", columns)), ...units("--design-gap", gap) }} />
    );
  },
  Card: function Card({ padding, background, elevated, goesTo: target, gradient, image, tint, shadow, corners, content: Content }) {
    const follow = useFollow();
    const surface = useSurface({ background, gradient, image, tint });
    if (Content === undefined) return null;
    // ADR-403: a shadow takes the place of Raised.
    const shadowed = typeof shadow === "string" && shadow !== "none";
    const card = <Content className={classes("design-card", surface.className, elevated === true && !shadowed && "design-card--raised",
      shadowed && `design-card--shadowed design-shadow--${shadow}`, choice("design-corners--", corners, "default"))}
      style={{ ...units("--design-pad", padding), ...surface.style }} />;
    const link = follow(target);
    // A linked card follows as a whole while Click through is on; the wrapper draws no box of its own.
    return Object.keys(link).length === 0 ? card : <div className="design-follow" {...link}>{card}</div>;
  },
  // ADR-403: a display size, a weight, capitals and letter spacing.
  Heading: ({ text, level, align, color: tone, size, weight, uppercase, tracking }) => (
    <div role="heading" aria-level={Number(level)} className={classes("design-heading", `design-heading--${String(level)}`, choice("design-heading-size--", size, "default"),
      choice("design-weight--", weight, "bold"), uppercase === true && "design-uppercase", choice("design-tracking--", tracking, "normal"), `design-text-align--${String(align)}`,
      `design-color--${String(tone)}`)}>{String(text)}</div>
  ),
  // ADR-403: an eyebrow, a lead, a pull quote or a caption.
  Text: ({ text, size, weight, color: tone, align, variant }) => (
    <p className={classes("design-text", `design-text--${String(size)}`, `design-weight--${String(weight)}`, `design-color--${String(tone)}`,
      `design-text-align--${String(align)}`, choice("design-variant--", variant, "plain"))}>{String(text)}</p>
  ),
  Image: function Image({ alt, ratio, image, corners, shadow }) {
    // ADR-389 stage B: the project's own picture, once it can be shown; otherwise, or if it fails to load, the labeled placeholder.
    const pictures = useContext(DesignPicturesContext);
    const source = typeof image === "string" ? pictures?.src(image) : undefined;
    const [failed, setFailed] = useState<string>();
    const shown = source !== undefined && failed !== source;
    return (
      // NFR-UX-001: the block is a picture named by its alt text (ARIA lets a div, not a figure, be an img), whether the photo or the placeholder shows.
      <div className={classes("design-image", `design-image--${String(ratio).replace(":", "x")}`, shown && "design-image--shown", choice("design-corners--", corners, "default"),
        choice("design-shadow--", shadow, "none"))} role="img" aria-label={String(alt)}>
        {shown && <img className="design-image__photo" src={source} alt="" draggable={false} onError={() => setFailed(source)} />}
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="2" /><path d="m21 17-5-5-9 8" /></svg>
        <span className="design-image__caption">{String(alt)}</span>
      </div>
    );
  },
  Badge: ({ text, tone }) => <span className={classes("design-badge", `design-tone--${String(tone)}`)}>{String(text)}</span>,
  Stat: ({ label, value, detail }) => (
    <div className="design-stat"><span className="design-stat__label">{String(label)}</span><strong className="design-stat__value">{String(value)}</strong>
      {typeof detail === "string" && <span className="design-stat__detail">{detail}</span>}</div>
  ),
  Progress: ({ label, value, color: tone }) => (
    <div className="design-progress">
      {typeof label === "string" && <span className="design-progress__label">{label}</span>}
      <span className={classes("design-progress__track")} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(value)}>
        <span className={classes("design-progress__fill", `design-fill--${String(tone)}`)} style={units("--design-value", `${Number(value)}%`)} />
      </span>
    </div>
  ),
  Divider: () => <hr className="design-divider" />,
  Spacer: ({ size }) => <div className="design-spacer" style={units("--design-size", size)} aria-hidden="true" />,
  Button: function Button({ label, variant, size, fullWidth, icon, goesTo: target, corners }) {
    const follow = useFollow();
    return (
      <span className={classes("design-button", `design-button--${String(variant)}`, `design-button--${String(size)}`, fullWidth === true && "design-button--full",
        choice("design-corners--", corners, "default"))}
        {...follow(target)}>
        {typeof icon === "string" && icon !== "none" && <DesignIcon name={icon} className="design-button__icon" />}
        <span className="design-button__label">{String(label)}</span>
      </span>
    );
  },
  Input: ({ label, placeholder, value, kind }) => {
    // ADR-390: what was typed shows in place of the placeholder, and a password as dots.
    const typed = typeof value === "string" && value !== "" ? value : undefined;
    const shown = typed !== undefined ? kind === "password" ? "•".repeat(Math.min(Array.from(typed).length, 16)) : typed
      : kind === "password" && placeholder === undefined ? "••••••••" : typeof placeholder === "string" ? placeholder : "";
    return (
      <span className="design-input">
        {typeof label === "string" && <span className="design-input__label">{label}</span>}
        <span className={classes("design-input__box", kind === "multiline" && "design-input__box--multiline", typed !== undefined && "design-input__box--typed")}>{shown}</span>
      </span>
    );
  },
  Select: ({ label, options, value }) => (
    <span className="design-input">
      {typeof label === "string" && <span className="design-input__label">{label}</span>}
      <span className="design-input__box design-select">{typeof value === "string" ? value : texts(options)[0] ?? ""}<span aria-hidden="true">▾</span></span>
    </span>
  ),
  Toggle: ({ label, on, kind }) => (
    <span className="design-toggle">
      <span className={classes(kind === "checkbox" ? "design-checkbox" : "design-switch", on === true && "design-toggle--on")} aria-hidden="true" />
      <span>{String(label)}</span>
    </span>
  ),
  NavBar: function NavBar({ title, items, active, links }) {
    const follow = useFollow();
    return (
      <nav className="design-navbar" aria-label={String(title)}>
        <strong>{String(title)}</strong>
        <span className="design-navbar__links">{texts(items).map((item) => (
          <span key={item} className={classes(item === active && "design-active")} {...follow(linkOf(links, item))}>{item}</span>
        ))}</span>
      </nav>
    );
  },
  Tabs: function Tabs({ items, active, links }) {
    const follow = useFollow();
    return (
      <span className="design-tabs">{texts(items).map((item) => (
        <span key={item} className={classes("design-tabs__tab", item === active && "design-active")} {...follow(linkOf(links, item))}>{item}</span>
      ))}</span>
    );
  },
  List: function List({ items, dividers }) {
    const follow = useFollow();
    return (
      <ul className={classes("design-list", dividers !== false && "design-list--dividers")}>
        {(Array.isArray(items) ? items as readonly { readonly title?: unknown; readonly detail?: unknown; readonly goesTo?: unknown }[] : []).map((row, index) => (
          <li key={index} {...follow(row.goesTo)}><span>{String(row.title ?? "")}</span>{typeof row.detail === "string" && row.detail !== "" && <small>{row.detail}</small>}</li>
        ))}
      </ul>
    );
  },
  Sidebar: ({ width, background, padding, gap, content: Content }) => Content === undefined ? null : (
    <Content className={classes("design-sidebar", `design-sidebar--${String(width)}`, `design-bg--${String(background)}`)}
      style={{ ...units("--design-pad", padding), ...units("--design-gap", gap) }} />
  ),
  // ADR-390: drawn in place, or over the screen's first view with the rest dimmed; at the bottom it is a sheet along the screen's edge.
  Modal: ({ title, size, overlay, placement, content: Content }) => (
    <div className={classes("design-modal", overlay === true && "design-modal--overlay", placement === "bottom" && "design-modal--sheet")}>
      <div className={classes("design-modal__panel", `design-modal--${String(size)}`)} role="dialog" aria-label={String(title)}>
        {placement === "bottom" && <span className="design-modal__grip" aria-hidden="true" />}
        <div className="design-modal__head"><strong>{String(title)}</strong><DesignIcon name="close" className="design-modal__close" /></div>
        {Content !== undefined && <Content className="design-modal__body" />}
      </div>
    </div>
  ),
  Table: ({ columns, rows, striped }) => {
    const heads = texts(columns);
    return (
      <table className={classes("design-table", striped === true && "design-table--striped")}>
        <thead><tr>{heads.map((head) => <th key={head}>{head}</th>)}</tr></thead>
        <tbody>{(Array.isArray(rows) ? rows as readonly unknown[] : []).map((row, index) => {
          // Puck holds a row as one field per column; the design, as a list of cells.
          const cells = Array.isArray(row) ? row as readonly string[] : heads.map((_, column) => String((row as Record<string, unknown> | null)?.[cellKey(column)] ?? ""));
          return <tr key={index}>{heads.map((head, column) => <td key={head}>{cells[column] ?? ""}</td>)}</tr>;
        })}</tbody>
      </table>
    );
  },
  Chart: ({ kind, title, values, labels, color: tone }) => {
    const numbers = (Array.isArray(values) ? values as readonly unknown[] : []).map((value) => typeof value === "number" ? value
      : Number((value as { value?: unknown } | null)?.value ?? 0)).map((value) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0)));
    const names = texts(labels);
    return (
      <div className={classes("design-chart", `design-chart--${String(tone)}`)} role="img" aria-label={typeof title === "string" ? title : `${String(kind)} chart`}>
        {typeof title === "string" && <span className="design-chart__title">{title}</span>}
        <svg className="design-chart__plot" viewBox="0 0 100 40" preserveAspectRatio={kind === "pie" ? "xMidYMid meet" : "none"} aria-hidden="true">
          <ChartMarks kind={String(kind)} values={numbers} />
        </svg>
        {names.length > 0 && kind !== "pie" && <div className="design-chart__labels">{numbers.map((_, index) => <span key={index}>{names[index] ?? ""}</span>)}</div>}
      </div>
    );
  },
  Avatar: ({ name, size, shape }) => (
    <span className={classes("design-avatar", `design-avatar--${String(size)}`, shape === "square" && "design-avatar--square")} role="img" aria-label={String(name)}>
      {initials(String(name))}
    </span>
  ),
  Icon: ({ name, size, color: tone }) => (
    <span className={classes("design-icon", `design-icon--${String(size)}`, `design-color--${String(tone)}`)} role="img" aria-label={String(name)}>
      <DesignIcon name={String(name)} />
    </span>
  ),
  Alert: ({ tone, title, text }) => (
    <div className={classes("design-alert", `design-tone--${String(tone)}`)} role="note">
      <DesignIcon name={tone === "positive" ? "check" : tone === "info" ? "info" : "warning"} className="design-alert__icon" />
      <div>{typeof title === "string" && <strong className="design-alert__title">{title}</strong>}<p>{String(text)}</p></div>
    </div>
  ),
  Form: function Form({ title, submit, cancel, goesTo: target, content: Content }) {
    const follow = useFollow();
    return (
      <div className="design-form">
        {typeof title === "string" && <div className="design-form__title">{title}</div>}
        {Content !== undefined && <Content className="design-form__fields" />}
        {(typeof submit === "string" || typeof cancel === "string") && (
          <div className="design-form__actions">
            {typeof cancel === "string" && <span className="design-button design-button--quiet design-button--medium">{cancel}</span>}
            {typeof submit === "string" && <span className="design-button design-button--primary design-button--medium" {...follow(target)}>{submit}</span>}
          </div>
        )}
      </div>
    );
  },
  Radio: ({ label, options, value, direction }) => (
    <div className="design-radio" role="radiogroup" aria-label={typeof label === "string" ? label : undefined}>
      {typeof label === "string" && <span className="design-input__label">{label}</span>}
      <span className={classes("design-radio__options", direction === "row" && "design-radio__options--row")}>
        {texts(options).map((option) => (
          <span key={option} className="design-radio__option"><span className={classes("design-radio__dot", option === value && "design-radio__dot--on")} aria-hidden="true" />{option}</span>
        ))}
      </span>
    </div>
  ),
  Slider: ({ label, value }) => (
    <div className="design-slider">
      {typeof label === "string" && <span className="design-input__label">{label}</span>}
      <span className="design-slider__track" role="slider" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(value)} style={units("--design-value", `${Number(value)}%`)}>
        <span className="design-slider__fill" /><span className="design-slider__knob" />
      </span>
    </div>
  ),
  Link: function Link({ text, goesTo: target }) {
    const follow = useFollow();
    return <span className="design-link" {...follow(target)}>{String(text)}</span>;
  },
  Breadcrumbs: function Breadcrumbs({ items, links }) {
    const follow = useFollow();
    const places = texts(items);
    return (
      <nav className="design-breadcrumbs" aria-label="Breadcrumbs">
        {places.map((place, index) => (
          <span key={place} className="design-breadcrumbs__place">
            {index > 0 && <span className="design-breadcrumbs__sep" aria-hidden="true">/</span>}
            <span className={classes(index === places.length - 1 && "design-breadcrumbs__current")} {...follow(linkOf(links, place))}>{place}</span>
          </span>
        ))}
      </nav>
    );
  },
  Pagination: ({ pages, current }) => {
    const total = Number(pages), now = Number(current);
    return (
      <nav className="design-pagination" aria-label="Pages">
        <span className="design-pagination__page" aria-hidden="true">‹</span>
        {pagesShown(total, now).map((page, index) => page === "gap"
          ? <span key={`gap-${index}`} className="design-pagination__gap">…</span>
          : <span key={page} className={classes("design-pagination__page", page === now && "design-active")}>{page}</span>)}
        <span className="design-pagination__page" aria-hidden="true">›</span>
      </nav>
    );
  },
  Steps: ({ items, current }) => {
    const steps = texts(items);
    const at = Math.max(0, steps.indexOf(String(current)));
    return (
      <ol className="design-steps">
        {steps.map((step, index) => (
          <li key={step} className={classes("design-steps__step", index < at && "design-steps__step--done", index === at && "design-active")}>
            <span className="design-steps__mark">{index < at ? "✓" : index + 1}</span><span>{step}</span>
          </li>
        ))}
      </ol>
    );
  },
  Accordion: ({ items, open }) => (
    <div className="design-accordion">
      {(Array.isArray(items) ? items as readonly { readonly title?: unknown; readonly detail?: unknown }[] : []).map((row, index) => {
        const shown = Number(open) === index + 1;
        return (
          <div key={index} className={classes("design-accordion__row", shown && "design-accordion__row--open")}>
            <div className="design-accordion__head"><span>{String(row.title ?? "")}</span><DesignIcon name={shown ? "chevron-down" : "chevron-right"} className="design-accordion__chevron" /></div>
            {shown && typeof row.detail === "string" && row.detail !== "" && <p className="design-accordion__detail">{row.detail}</p>}
          </div>
        );
      })}
    </div>
  ),
  Component: function Component({ use, set }) {
    const components = useContext(DesignComponentsContext);
    const part = typeof use === "string" ? components.get(use) : undefined;
    // ADR-390: the component as this place shows it, with the settings of its place.
    const settings = JSON.stringify(designSettings(set) ?? null);
    const blocks = useMemo(() => part === undefined ? [] : designPlacedBlocks(part.content, JSON.parse(settings) ?? undefined), [part, settings]);
    if (part === undefined) {
      return <div className="design-component design-component--missing" role="note">{typeof use === "string" && use !== "" ? `The component ${use} is not in this design.` : "Choose a component."}</div>;
    }
    return <div className="design-component" data-component={part.id}>{designStaticBlocks(blocks)}</div>;
  },
  // ADR-390: a drawn map, never a real one: streets, a park and water, the pin, an optional route to it and the place's label.
  Map: ({ label, ratio, route }) => (
    <div className={classes("design-map", `design-ratio--${String(ratio).replace(":", "x")}`)} role="img" aria-label={typeof label === "string" ? `Map of ${label}` : "Map"}>
      <svg className="design-map__art" viewBox="0 0 160 90" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <rect className="design-map__park" x="8" y="26" width="26" height="16" rx="3" />
        <rect className="design-map__park" x="116" y="54" width="32" height="12" rx="3" />
        <path className="design-map__water" d="M128 0c-4 10 6 16 2 26s-10 12-6 20h36V0z" />
        <path className="design-map__road" d="M0 20h160M0 72h160M40 0v90M110 0v90" />
        <path className="design-map__road design-map__road--main" d="M0 46h160M70 0v90" />
        {route === true && <><path className="design-map__route" d="M54 72h16V46h18" /><circle className="design-map__start" cx="54" cy="72" r="3" /></>}
        <path className="design-map__pin" d="M88 46c-1.5-3-8-9-8-15a8 8 0 0 1 16 0c0 6-6.5 12-8 15z" />
        <circle className="design-map__pin-dot" cx="88" cy="31" r="3" />
      </svg>
      {typeof label === "string" && <span className="design-map__label"><DesignIcon name="map-pin" className="design-map__label-icon" /><span>{label}</span></span>}
    </div>
  ),
  // ADR-390: stars from 0 to 5 in halves, then the number and the count.
  Rating: ({ value, count, size }) => {
    const stars = Math.max(0, Math.min(5, Number(value) || 0));
    return (
      <span className={classes("design-rating", `design-rating--${String(size)}`)} role="img"
        aria-label={`${stars} of 5 stars${typeof count === "string" ? `, ${count}` : ""}`}>
        <span className="design-rating__stars" aria-hidden="true">{[0, 1, 2, 3, 4].map((index) => (
          <svg key={index} className="design-rating__star" viewBox="0 0 24 24">
            <path className={stars >= index + 1 ? "design-rating__fill" : "design-rating__empty"} d={STAR} />
            {stars === index + 0.5 && <path className="design-rating__fill" d={HALF_STAR} />}
          </svg>
        ))}</span>
        <strong className="design-rating__value" aria-hidden="true">{String(value)}</strong>
        {typeof count === "string" && <span className="design-rating__count" aria-hidden="true">{count}</span>}
      </span>
    );
  },
};

/** ADR-389 stage B: a container's blocks drawn outside Puck, one slot per list of blocks so a redraw keeps what it drew. */
const STATIC_SLOTS = new WeakMap<readonly ProjectDesignBlock[], Slot>();
function staticSlot(blocks: readonly ProjectDesignBlock[]): Slot {
  let slot = STATIC_SLOTS.get(blocks);
  if (slot === undefined) {
    slot = function StaticSlot({ className, style } = {}) { return <div className={className} style={style}>{designStaticBlocks(blocks)}</div>; };
    STATIC_SLOTS.set(blocks, slot);
  }
  return slot;
}

/** ADR-389 stage B: blocks drawn as the canvas draws them, with their defaults, where a Component block places a component. */
export function designStaticBlocks(blocks: readonly ProjectDesignBlock[]): ReactNode[] {
  return blocks.flatMap((block) => {
    const spec = specOf(block.type);
    const renderer = spec === undefined ? undefined : DESIGN_RENDERERS[block.type] as (props: RenderProps) => ReactNode;
    if (spec === undefined || renderer === undefined) return [];
    const [shown] = toPuckBlocks([spec.container ? { ...block, props: { ...block.props, content: [] } } as ProjectDesignBlock : block]);
    const props: RenderProps = spec.container
      ? { ...shown!.props, content: staticSlot((block.props as { readonly content?: readonly ProjectDesignBlock[] }).content ?? []) } : shown!.props;
    return [createElement(renderer, { key: block.props.id, ...props })];
  });
}
