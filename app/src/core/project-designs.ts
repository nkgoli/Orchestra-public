/**
 * ADR-360/UI-175: project designs as Design mode lists, reads, saves and removes them. The wire contracts are the only DTOs. ADR-389
 * stage B: the pictures designs show and the components their screens share. ADR-390: the pictures in a screen's bars and in the
 * settings of a placed component count too.
 */
export type { MessageDesignFocus, ProjectDesignSummary } from "@orchestra/schemas/wire";
export type { ProjectDesignBlock, ProjectDesignComponent, ProjectDesignListItem, ProjectDesignRevision, ProjectDesignScreen, ProjectDesignTemplateEntry,
  ProjectDesignTemplatesView, ProjectDesignThemeEntry, ProjectDesignThemesView, ProjectDesignTokens, ProjectDesignView } from "@orchestra/schemas/wire/design";
import type { MessageDesignFocus } from "@orchestra/schemas/wire";
import type { ProjectDesignTemplatesView, ProjectDesignThemesView, ProjectDesignView } from "@orchestra/schemas/wire/design";

/**
 * A design as Design mode sends it: its document, without the revision, author and history the service adds. ADR-389 adds the
 * wireframe look, and stage B the components its screens share. ADR-404: an HTML design names its format and keeps its stylesheet.
 * ADR-484: the theme its look started from and the themes the Agent suggested travel with it, so a save keeps them.
 */
export type ProjectDesignDocument = Pick<ProjectDesignView, "format" | "title" | "summary" | "wireframe" | "tokens" | "theme" | "themeSuggestions" | "css" | "screens"
  | "components">;

/** ADR-484: what Design mode's Themes asks the service to filter the catalog by; each a value the catalog view lists. */
export interface DesignThemeFilter {
  readonly mode?: "light" | "dark";
  readonly mood?: string;
  readonly fits?: string;
  readonly color?: string;
}

/** ADR-404: a link to an HTML design for the isolated design view: the revision and screen it shows, until it expires. */
export interface ProjectDesignViewLink {
  readonly url: string;
  readonly expiresAtMs: number;
  readonly revision: number;
  readonly screen?: string;
  readonly width: number;
}

/** ADR-389 stage B: a picture the project holds that an Image block can show: its reference, its name and where it came from. */
export interface DesignImageChoice {
  readonly image: string;
  readonly title: string;
  readonly from: "input" | "deliverable";
}

/** Authenticated design reads and the human's changes: saving the whole design at the revision edited, and removing one (UI-157). */
export interface ProjectDesignsPort {
  /** One design at its latest revision, or at an earlier one the human opened; either names its saved revisions. */
  read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDesignView>;
  /** Saves the whole design as the next revision; expected revision 0 makes a new one. Resolves with the design as stored. */
  save(projectId: string, name: string, expectedRevision: number, design: ProjectDesignDocument, idempotencyKey: string): Promise<ProjectDesignView>;
  /** Removes it at the revision shown; resolves with the removal's revision. */
  remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number>;
  /** ADR-389 stage B: one picture a design shows, as the human may see it, by its design image reference. */
  image?(projectId: string, image: string, signal: AbortSignal): Promise<Blob>;
  /** ADR-389 stage B: the pictures an Image block can show: the human's image Inputs and the images Tasks delivered. */
  images?(projectId: string, signal: AbortSignal): Promise<readonly DesignImageChoice[]>;
  /** ADR-404: a link for the isolated design view to one screen of an HTML design at a revision; it is never stored or shown. */
  viewLink?(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<ProjectDesignViewLink>;
  /** ADR-404: one screen as Orchestra draws it, for when the isolated design view is not available. */
  screenImage?(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<Blob>;
  /** ADR-498: an HTML screen's elements, placed on that screen's picture, so the human can point at one. */
  screenElements?(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal):
    Promise<import("./pointing.js").DesignScreenElements>;
  /** ADR-484: the theme catalog for a design at its latest revision: its suggested themes with why, and the catalog filtered as asked. */
  themes?(projectId: string, name: string, filter: DesignThemeFilter, signal: AbortSignal): Promise<ProjectDesignThemesView>;
  /** ADR-484: applies a catalog theme to the design at the revision shown, as its next revision; resolves with the design as stored. */
  applyTheme?(projectId: string, name: string, expectedRevision: number, theme: string, idempotencyKey: string): Promise<ProjectDesignView>;
  /** ADR-485: the design templates a new design starts from, in the order the service lists them. */
  templates?(projectId: string, signal: AbortSignal): Promise<ProjectDesignTemplatesView>;
  /** ADR-485: a picture of a template's named screen or its cover. */
  templateImage?(projectId: string, template: string, signal: AbortSignal, screen?: string): Promise<Blob>;
  /** ADR-485: starts a new design from a template, titled as given; resolves with the design as stored. */
  createFromTemplate?(projectId: string, name: string, template: string, title: string, idempotencyKey: string): Promise<ProjectDesignView>;
}

/** The design of a document as Design mode keeps it: its view's document fields only. */
export function projectDesignDocument(view: ProjectDesignView): ProjectDesignDocument {
  return { ...(view.format === undefined ? {} : { format: view.format }), title: view.title, ...(view.summary === undefined ? {} : { summary: view.summary }),
    ...(view.wireframe === true ? { wireframe: true } : {}), tokens: view.tokens, ...(view.theme === undefined ? {} : { theme: view.theme }),
    ...(view.themeSuggestions === undefined ? {} : { themeSuggestions: view.themeSuggestions }), ...(view.css === undefined ? {} : { css: view.css }), screens: view.screens,
    ...(view.components === undefined || view.components.length === 0 ? {} : { components: view.components }) };
}

/** ADR-389 stage B: where a design image reference is read: an Input by its artifact id, a delivered file by its Task's deliverable and path. */
export function designImageAddress(image: string): { readonly id: string; readonly path?: string } {
  const delivered = /^deliverable:([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})\/(.+)$/u.exec(image);
  return delivered === null ? { id: image } : { id: `deliverable:${delivered[1]!}`, path: delivered[2]! };
}

type DesignBlock = ProjectDesignView["screens"][number]["content"][number];

/** ADR-390: a screen's blocks in drawing order: its top bar, its content and its bottom bar. */
function screenParts(screen: ProjectDesignDocument["screens"][number]): readonly (readonly DesignBlock[])[] {
  return [screen.top ?? [], screen.content, screen.bottom ?? []];
}

/** ADR-389 stage B: the images these screens show, with those of the components they place, each once. */
export function designScreenImages(document: Pick<ProjectDesignDocument, "components">, screens: ProjectDesignDocument["screens"]): string[] {
  const used = new Set<string>();
  const visit = (blocks: readonly DesignBlock[]): void => {
    for (const block of blocks) {
      const props = block.props as { readonly use?: unknown; readonly content?: readonly DesignBlock[] };
      if (block.type === "Component" && typeof props.use === "string") used.add(props.use);
      visit(props.content ?? []);
    }
  };
  for (const screen of screens) for (const blocks of screenParts(screen)) visit(blocks);
  return designImages({ screens, components: (document.components ?? []).filter(({ id }) => used.has(id)) });
}

/**
 * ADR-389 stage B: the images a design shows, on its screens and in its components, each once; ADR-390: in bars and placement settings too;
 * ADR-403: behind Stacks and Cards as well as in Images.
 */
export function designImages(document: Pick<ProjectDesignDocument, "screens" | "components">): string[] {
  const found = new Set<string>();
  const visit = (blocks: readonly DesignBlock[]): void => {
    for (const block of blocks) {
      const props = block.props as { readonly image?: unknown; readonly set?: Readonly<Record<string, { readonly image?: unknown }>>; readonly content?: readonly DesignBlock[] };
      if (block.type !== "Component" && typeof props.image === "string") found.add(props.image);
      if (block.type === "Component") for (const changes of Object.values(props.set ?? {})) if (typeof changes.image === "string") found.add(changes.image);
      visit(props.content ?? []);
    }
  };
  for (const screen of document.screens) for (const blocks of screenParts(screen)) visit(blocks);
  for (const component of document.components ?? []) visit(component.content);
  return [...found];
}

/**
 * ADR-360 step 2: the design the human has in view in Design mode, offered to the message box so
 * the Agent knows what the human is talking about.
 */
export interface DesignInView {
  /** The design and screen, so a left-out design comes back when the human moves to another screen. */
  readonly key: string;
  /** What the message box shows: the design, the screen and the selected block. */
  readonly label: string;
  /** ADR-498: what it is when not a design, such as "the part of the app" pointed at in the Preview, for the message box's words. */
  readonly subject?: string;
  /** Do not automatically re-include a private image after the human excluded it. */
  readonly privateImage?: true;
  /**
   * Saves the human's unsaved edits so the Agent reads what they see, then names the design in view; or says why it could not.
   * ADR-498: the Preview names the running app's page and the element pointed at in it instead.
   */
  prepare(): Promise<{ readonly frame: File; readonly sent: () => void } | { readonly focus: MessageDesignFocus } | { readonly preview: import("./pointing.js").MessagePreviewFocus } | { readonly refused: string }>;
}
