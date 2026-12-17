/**
 * ADR-360 design fixtures for app tests: a scripted design port and views as the service reads them, with no service or network.
 * ADR-389 stage B: scripted pictures by design image reference, the pictures the Picture field offers, and a storefront whose
 * screens share components. ADR-390: a phone app with pinned bars, settings per placement, an overlay sheet, a map and ratings.
 * ADR-403: a roaster's landing page in a full, expressive look. ADR-404: a bakery written in HTML and CSS, its design view links and
 * screen pictures, and a scripted isolated design view. ADR-484: a scripted theme catalog for a design, and themes applied as the
 * service applies them. ADR-485: scripted design templates, their pictures, and designs started from them as the service copies them.
 * ADR-498: scripted element maps of HTML screens, as the service places them on each screen's picture.
 */

import type { DesignImageChoice, DesignThemeFilter, ProjectDesignDocument, ProjectDesignSummary, ProjectDesignTemplateEntry, ProjectDesignTemplatesView,
  ProjectDesignThemeEntry, ProjectDesignThemesView, ProjectDesignView, ProjectDesignViewLink, ProjectDesignsPort } from "../../app/src/core/project-designs.js";
import type { DeliveryPreviewWebviewBounds, DesignViewScreenEvent, DesignViewWebviewPort } from "../../app/src/shell/ports.js";

/** Deterministic UI fake: records reads, saves and removals; scripted views, failures and refusals. */
export class FakeProjectDesigns implements ProjectDesignsPort {
  /** Each read, with the earlier revision asked for when there was one. */
  readonly reads: { readonly projectId: string; readonly name: string; readonly revision?: number }[] = [];
  readonly saves: { readonly projectId: string; readonly name: string; readonly expectedRevision: number; readonly design: ProjectDesignDocument;
    readonly idempotencyKey: string }[] = [];
  readonly removals: { readonly projectId: string; readonly name: string; readonly expectedRevision: number; readonly idempotencyKey: string }[] = [];
  /** A save's or removal's refusal code, if it should be refused. */
  refusal?: string;
  /** A read that should fail, by design name. */
  readonly failing = new Set<string>();
  /** ADR-389 stage B: the pictures the project holds, by design image reference; one left out cannot be read. */
  readonly pictures = new Map<string, Blob>();
  /** Each picture read, by reference. */
  readonly pictureReads: string[] = [];
  /** The pictures the Picture field offers, or a failure to list them. */
  choices: readonly DesignImageChoice[] | "failed" = [];
  /** How often the choices were listed. */
  choiceReads = 0;
  /** ADR-404: each design view link asked for, and the refusal code to answer with, such as DESIGN_RENDER_UNAVAILABLE. */
  readonly viewLinks: { readonly projectId: string; readonly name: string; readonly revision: number; readonly screen: string }[] = [];
  viewLinkRefusal?: string;
  /** When the links handed out expire; far ahead unless a test sets it. */
  linkExpiresAtMs = Date.UTC(2100, 0, 1);
  /** ADR-404: the screens as pictures by `<name>/<screen>@<revision>`; one left out cannot be drawn. */
  readonly screenPictures = new Map<string, Blob>();
  readonly screenPictureReads: string[] = [];
  /** The refusal every screen picture answers with, such as DESIGN_RENDER_UNAVAILABLE. */
  screenPictureRefusal?: string;
  /** ADR-498: each HTML screen's element map by `<name>/<screen>@<revision>`; one left out cannot be mapped. Each map read, by key. */
  readonly screenElementMaps = new Map<string, import("../../app/src/core/pointing.js").DesignScreenElements>();
  readonly screenElementReads: string[] = [];
  /** ADR-484: the catalog each design's Themes reads, by design name; a design left out cannot be read. */
  readonly themeCatalogs = new Map<string, ProjectDesignThemesView>();
  /** Each catalog read, with the filter asked for. */
  readonly themeReads: { readonly projectId: string; readonly name: string; readonly filter: DesignThemeFilter }[] = [];
  /** Each theme applied, and the refusal code to answer with, such as DESIGN_REVISION_CONFLICT. */
  readonly themeApplications: { readonly projectId: string; readonly name: string; readonly expectedRevision: number; readonly theme: string;
    readonly idempotencyKey: string }[] = [];
  themeRefusal?: string;
  /** ADR-485: the templates New design lists, or a failure to list them, and how often they were read. */
  templateCatalog: ProjectDesignTemplatesView | "failed" = { templates: [] };
  templateReads = 0;
  /** ADR-485: each template's picture by id; one left out cannot be drawn. Each picture read, by template id. */
  readonly templatePictures = new Map<string, Blob>();
  readonly templatePictureReads: string[] = [];
  /** ADR-485: the document the service copies from each template, by id; a template left out is unknown. */
  readonly templateDocuments = new Map<string, ProjectDesignDocument>();
  /** ADR-485: each design started from a template, and the refusal code to answer with, such as DESIGN_LIMIT_REACHED. */
  readonly templateStarts: { readonly projectId: string; readonly name: string; readonly template: string; readonly title: string;
    readonly idempotencyKey: string }[] = [];
  templateRefusal?: string;

  /** Retain the views by name, and earlier revisions as `<name>@<revision>`; a save stores the next revision under the name. */
  constructor(readonly views: Map<string, ProjectDesignView> = new Map()) {}

  /** Return the scripted view, at its latest or an earlier revision, or fail as a missing or unreadable design does. */
  async read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDesignView> {
    this.reads.push({ projectId, name, ...(revision === undefined ? {} : { revision }) });
    if (signal.aborted) throw new Error("ABORTED");
    if (this.failing.has(name)) throw new Error("PROJECT_DESIGN_REFUSED");
    const view = this.views.get(revision === undefined ? name : `${name}@${revision}`);
    if (view === undefined) throw new Error("DESIGN_NOT_FOUND");
    return structuredClone(view);
  }

  /** Record the save, then refuse it with the scripted code or keep it as the next revision, saved by the human. */
  async save(projectId: string, name: string, expectedRevision: number, design: ProjectDesignDocument, idempotencyKey: string): Promise<ProjectDesignView> {
    this.saves.push({ projectId, name, expectedRevision, design: structuredClone(design), idempotencyKey });
    if (this.refusal !== undefined) throw new Error(this.refusal);
    const previous = this.views.get(name);
    if ((previous?.revision ?? 0) !== expectedRevision) throw new Error("DESIGN_REVISION_CONFLICT");
    const saved: ProjectDesignView = { name, revision: expectedRevision + 1, ...structuredClone(design), savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human",
      history: [{ revision: expectedRevision + 1, title: design.title, savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human" }, ...(previous?.history ?? [])] };
    if (previous !== undefined) this.views.set(`${name}@${previous.revision}`, previous);
    this.views.set(name, saved);
    const { history: _history, ...view } = saved;
    return structuredClone(view);
  }

  /** ADR-389 stage B: one picture by its reference, or the refusal the service gives one it cannot show. */
  async image(_projectId: string, image: string, signal: AbortSignal): Promise<Blob> {
    this.pictureReads.push(image);
    if (signal.aborted) throw new Error("ABORTED");
    const picture = this.pictures.get(image);
    if (picture === undefined) throw new Error("PROJECT_DESIGN_REFUSED");
    return picture;
  }

  /** ADR-389 stage B: the scripted pictures to choose from. */
  async images(_projectId: string, signal: AbortSignal): Promise<readonly DesignImageChoice[]> {
    this.choiceReads += 1;
    if (signal.aborted) throw new Error("ABORTED");
    if (this.choices === "failed") throw new Error("PROJECT_DESIGN_REFUSED");
    return structuredClone(this.choices);
  }

  /** Record the removal, then accept it or refuse it with the scripted code. */
  async remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number> {
    this.removals.push({ projectId, name, expectedRevision, idempotencyKey });
    if (this.refusal !== undefined) throw new Error(this.refusal);
    this.views.delete(name);
    return expectedRevision + 1;
  }

  /** ADR-404: a design view link with a fresh capability for each request, on the screen asked for, or the scripted refusal. */
  async viewLink(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<ProjectDesignViewLink> {
    this.viewLinks.push({ projectId, name, ...request });
    if (signal.aborted) throw new Error("ABORTED");
    if (this.viewLinkRefusal !== undefined) throw new Error(this.viewLinkRefusal);
    const token = `${String(this.viewLinks.length).padStart(3, "0")}${"t".repeat(40)}`;
    return { url: `http://127.0.0.1:43210/d/${token}/?screen=${request.screen}`, expiresAtMs: this.linkExpiresAtMs, revision: request.revision,
      screen: request.screen, width: 390 };
  }

  /** ADR-404: one screen's scripted picture, or the refusal the service gives a screen it cannot draw. */
  async screenImage(_projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<Blob> {
    const key = `${name}/${request.screen}@${request.revision}`;
    this.screenPictureReads.push(key);
    if (signal.aborted) throw new Error("ABORTED");
    if (this.screenPictureRefusal !== undefined) throw new Error(this.screenPictureRefusal);
    const picture = this.screenPictures.get(key);
    if (picture === undefined) throw new Error("DESIGN_RENDER_FAILED");
    return picture;
  }

  /** ADR-498: one HTML screen's scripted element map, or the refusal the service gives a screen it cannot map. */
  async screenElements(_projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal):
    Promise<import("../../app/src/core/pointing.js").DesignScreenElements> {
    const key = `${name}/${request.screen}@${request.revision}`;
    this.screenElementReads.push(key);
    if (signal.aborted) throw new Error("ABORTED");
    const map = this.screenElementMaps.get(key);
    if (map === undefined) throw new Error("DESIGN_RENDER_FAILED");
    return structuredClone(map);
  }

  /** ADR-484: the scripted catalog for the design at its latest revision; the service filters, so the fake records the filter. */
  async themes(projectId: string, name: string, filter: DesignThemeFilter, signal: AbortSignal): Promise<ProjectDesignThemesView> {
    this.themeReads.push({ projectId, name, filter: structuredClone(filter) });
    if (signal.aborted) throw new Error("ABORTED");
    const catalog = this.themeCatalogs.get(name);
    if (catalog === undefined) throw new Error("PROJECT_DESIGN_REFUSED");
    const view = this.views.get(name);
    const started = catalog.themes.find(({ id }) => id === view?.theme) ?? catalog.suggestions.find(({ theme }) => theme.id === view?.theme)?.theme;
    const { theme: _theme, ...rest } = catalog;
    return structuredClone({ ...rest, revision: view?.revision ?? catalog.revision, ...(started === undefined ? {} : { theme: started }) });
  }

  /** ADR-484: records the theme applied, then refuses it with the scripted code or keeps it as the next revision, saved by the human. */
  async applyTheme(projectId: string, name: string, expectedRevision: number, theme: string, idempotencyKey: string): Promise<ProjectDesignView> {
    this.themeApplications.push({ projectId, name, expectedRevision, theme, idempotencyKey });
    if (this.themeRefusal !== undefined) throw new Error(this.themeRefusal);
    const previous = this.views.get(name);
    if (previous === undefined) throw new Error("DESIGN_NOT_FOUND");
    if (previous.revision !== expectedRevision) throw new Error("DESIGN_REVISION_CONFLICT");
    const catalog = this.themeCatalogs.get(name);
    const entry = [...(catalog?.themes ?? []), ...(catalog?.suggestions ?? []).map(({ theme: suggested }) => suggested)].find(({ id }) => id === theme);
    if (entry === undefined) throw new Error("DESIGN_THEME_UNKNOWN");
    const saved: ProjectDesignView = { ...structuredClone(previous), revision: expectedRevision + 1, tokens: structuredClone(entry.tokens), theme,
      savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human",
      history: [{ revision: expectedRevision + 1, title: previous.title, savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human" }, ...(previous.history ?? [])] };
    this.views.set(`${name}@${previous.revision}`, previous);
    this.views.set(name, saved);
    const { history: _history, ...view } = saved;
    return structuredClone(view);
  }

  /** ADR-485: the scripted templates, or the refusal a failed read gives. */
  async templates(_projectId: string, signal: AbortSignal): Promise<ProjectDesignTemplatesView> {
    this.templateReads += 1;
    if (signal.aborted) throw new Error("ABORTED");
    if (this.templateCatalog === "failed") throw new Error("PROJECT_DESIGN_REFUSED");
    return structuredClone(this.templateCatalog);
  }

  /** ADR-485: one template's scripted picture, or the refusal the service gives one it cannot draw. */
  async templateImage(_projectId: string, template: string, signal: AbortSignal, screen?: string): Promise<Blob> {
    const key = screen === undefined ? template : `${template}/${screen}`;
    this.templatePictureReads.push(key);
    if (signal.aborted) throw new Error("ABORTED");
    const picture = this.templatePictures.get(key);
    if (picture === undefined) throw new Error("DESIGN_RENDER_FAILED");
    return picture;
  }

  /** ADR-485: records the start, then refuses it with the scripted code or keeps the template's document under its title as revision 1, saved by the human. */
  async createFromTemplate(projectId: string, name: string, template: string, title: string, idempotencyKey: string): Promise<ProjectDesignView> {
    this.templateStarts.push({ projectId, name, template, title, idempotencyKey });
    if (this.templateRefusal !== undefined) throw new Error(this.templateRefusal);
    if (this.views.has(name)) throw new Error("DESIGN_REVISION_CONFLICT");
    const document = this.templateDocuments.get(template);
    if (document === undefined) throw new Error("DESIGN_TEMPLATE_UNKNOWN");
    const saved: ProjectDesignView = { name, revision: 1, ...structuredClone(document), title, savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human",
      history: [{ revision: 1, title, savedAt: "2026-10-06T12:00:00.000Z", savedBy: "human" }] };
    this.views.set(name, saved);
    const { history: _history, ...view } = saved;
    return structuredClone(view);
  }
}

/** ADR-485: one template as the service lists it, for the given kind of product. */
export function designTemplateEntry(id: string, name: string, overrides: Partial<ProjectDesignTemplateEntry> = {}): ProjectDesignTemplateEntry {
  return { id, name, summary: `A ${name.toLowerCase()} to start from.`, fits: ["dashboards"], device: "desktop", theme: "nord", themeName: "Nord",
    screens: [{ id: "home", title: "Home" }, { id: "detail", title: "Detail" }, { id: "settings", title: "Settings" }], ...overrides };
}

/** ADR-484: one catalog theme as the service carries it, in the given colours, fonts and mode. */
export function designThemeEntry(id: string, name: string, overrides: Partial<ProjectDesignThemeEntry> = {}): ProjectDesignThemeEntry {
  return { id, name, source: "daisyui", mode: "light", mood: ["calm", "minimal"], fits: ["dashboards"], color: "blue", corners: "soft",
    tokens: { colors: { primary: "#5e81ac", background: "#eceff4", surface: "#e5e9f0", text: "#2e3440", muted: "#646974", accent: "#88c0d0", danger: "#bf616a" },
      font: "ibm-plex-sans", radius: 8, spacing: 8 },
    contrast: { text: 10.2, muted: 4.5 }, ...overrides };
}

/** ADR-484: a design's Themes as the service reads it: two suggestions with why, and three catalog themes, one of them dark. */
export function designThemesView(name: string, revision: number, overrides: Partial<ProjectDesignThemesView> = {}): ProjectDesignThemesView {
  const nord = designThemeEntry("nord", "Nord");
  const synthwave = designThemeEntry("synthwave", "Synthwave", { mode: "dark", mood: ["retro", "dramatic"], fits: ["games", "marketing"], color: "pink",
    corners: "round", tokens: { colors: { primary: "#f861b4", background: "#09002f", surface: "#120b3d", text: "#a1b1ff", muted: "#6f7abf", accent: "#ff8904",
      danger: "#ec8c78" }, font: "space-grotesk", headingFont: "bebas-neue", scale: "expressive", radius: 16, spacing: 8 }, contrast: { text: 8.9, muted: 4.5 } });
  const cupcake = designThemeEntry("cupcake", "Cupcake", { mood: ["playful", "soft"], fits: ["learning", "shops"], color: "teal", corners: "round",
    tokens: { colors: { primary: "#44ebd3", background: "#faf7f5", surface: "#efeae6", text: "#291334", muted: "#74647b", accent: "#ffd6a7", danger: "#fe1c55" },
      font: "rounded", radius: 16, spacing: 8 }, contrast: { text: 14.2, muted: 4.5 } });
  return { design: name, revision, suggestions: [{ theme: synthwave, reason: "Neon retro for an arcade feel." }, { theme: nord, reason: "Calm and clear." }],
    themes: [cupcake, nord, synthwave], total: 107, filters: { moods: ["calm", "minimal", "playful", "retro"], fits: ["dashboards", "games", "shops"],
      colors: ["blue", "pink", "teal"] }, sources: ["daisyUI 5.8.3 (MIT)", "tweakcn a3b47b37cba9 (Apache-2.0)"], ...overrides };
}

/** ADR-404: a scripted isolated design view: records what the app opens, lays out and closes, and reports the screens a test loads. */
export class FakeDesignViewWebview implements DesignViewWebviewPort {
  readonly opens: { readonly projectId: string; readonly sessionGeneration: number; readonly url: string; readonly bounds: DeliveryPreviewWebviewBounds;
    readonly zoom: number }[] = [];
  readonly layouts: { readonly projectId: string; readonly sessionGeneration: number; readonly bounds: DeliveryPreviewWebviewBounds; readonly zoom: number;
    readonly visible: boolean }[] = [];
  readonly closes: string[] = [];
  readonly obscured: boolean[] = [];
  /** An open's refusal, such as DESIGN_VIEW_WEBVIEW_CREATE_FAILED. */
  openRefusal?: string;
  readonly #listeners = new Set<(event: DesignViewScreenEvent) => void>();

  /** Record the open, or refuse it. */
  async open(request: FakeDesignViewWebview["opens"][number]): Promise<void> {
    this.opens.push(structuredClone(request));
    if (this.openRefusal !== undefined) throw new Error(this.openRefusal);
  }

  /** Record the layout. */
  async layout(request: FakeDesignViewWebview["layouts"][number]): Promise<void> {
    this.layouts.push(structuredClone(request));
  }

  /** Record the shell's obscuring gate. */
  async setShellObscured(obscured: boolean): Promise<void> {
    this.obscured.push(obscured);
  }

  /** Record the close. */
  async close(projectId: string): Promise<void> {
    this.closes.push(projectId);
  }

  /** Deliver reports until unsubscribed. */
  subscribeScreens(listener: (event: DesignViewScreenEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** As the native view does when a page loads: report its screen to every subscriber. */
  report(event: DesignViewScreenEvent): void {
    for (const listener of [...this.#listeners]) listener(event);
  }

  /** The session the latest open used, to report pages for it. */
  get session(): number | undefined {
    return this.opens.at(-1)?.sessionGeneration;
  }
}

const tokens = { colors: { primary: "#f97316", background: "#0b1020", surface: "#151b2e", text: "#f8fafc", muted: "#94a3b8", accent: "#f59e0b", danger: "#dc2626" },
  font: "rounded" as const, radius: 12, spacing: 8 };

/** A game's title screen and HUD on its dark look, at revision 3 by the Agent, as the service reads it. */
export function emberfallView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "emberfall", revision: 3, title: "Emberfall screens", summary: "The title screen and the in-game HUD.", tokens,
    screens: [
      { id: "title", title: "Title screen", content: [
        { type: "Stack", props: { id: "title-stack", gap: 4, padding: 12, align: "center", content: [
          { type: "Heading", props: { id: "game-name", text: "Emberfall", align: "center", color: "primary" } },
          { type: "Text", props: { id: "tagline", text: "A cozy dungeon for short evenings.", color: "muted", align: "center" } },
          { type: "Button", props: { id: "play", label: "Play", size: "large" } },
        ] } },
      ] },
      { id: "hud", title: "In-game HUD", device: "tablet", content: [
        { type: "Stack", props: { id: "hud-bar", direction: "row", justify: "between", padding: 3, background: "surface", content: [
          { type: "Stat", props: { id: "score", label: "Score", value: "1,200" } },
          { type: "Progress", props: { id: "health", label: "Health", value: 72, color: "danger" } },
        ] } },
        { type: "Tabs", props: { id: "views", items: ["Map", "Bag"], active: "Map" } },
      ] },
    ],
    savedAt: "2026-10-06T10:00:00.000Z", savedBy: "agent",
    history: [{ revision: 3, title: "Emberfall screens", savedAt: "2026-10-06T10:00:00.000Z", savedBy: "agent" },
      { revision: 2, title: "Emberfall, the human's", savedAt: "2026-10-06T09:30:00.000Z", savedBy: "human" },
      { revision: 1, title: "Emberfall, first", savedAt: "2026-10-06T09:00:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/** An app's sign-in screen on a phone, at revision 1 by the human. */
export function signInView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "sign-in", revision: 1, title: "Sign in",
    tokens: { colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b", danger: "#dc2626" },
      font: "sans", radius: 8, spacing: 8 },
    screens: [{ id: "sign-in", title: "Sign in", device: "phone", content: [
      { type: "NavBar", props: { id: "nav", title: "Ledger", items: ["Help"] } },
      { type: "Card", props: { id: "form", padding: 6, elevated: true, content: [
        { type: "Input", props: { id: "email", label: "Email", placeholder: "you@example.com", kind: "email" } },
        { type: "Select", props: { id: "role", label: "Role", options: ["Owner", "Viewer"], value: "Viewer" } },
        { type: "List", props: { id: "tips", items: [{ title: "Forgot it?", detail: "Reset by email" }], dividers: false } },
        { type: "Button", props: { id: "submit", label: "Sign in", fullWidth: true } },
      ] } },
    ] }],
    savedAt: "2026-10-06T11:00:00.000Z", savedBy: "human",
    history: [{ revision: 1, title: "Sign in", savedAt: "2026-10-06T11:00:00.000Z", savedBy: "human" }],
    ...overrides,
  };
}

/**
 * ADR-389: a shop drawn as a wireframe with the grown catalog, at revision 2 by a subagent: the overview links to the orders and
 * the payment screen, the orders lead back, and the payment form goes to a receipt screen not designed yet.
 */
export function shopView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "shop", revision: 2, title: "Shop admin", summary: "The overview, the orders and payment.", wireframe: true,
    tokens: { colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b", danger: "#dc2626" },
      font: "sans", radius: 8, spacing: 8 },
    screens: [
      { id: "overview", title: "Overview", content: [
        { type: "NavBar", props: { id: "top", title: "Shop admin", items: ["Overview", "Orders"], active: "Overview", links: [{ item: "Orders", goesTo: "orders" }] } },
        { type: "Stack", props: { id: "body", direction: "row", gap: 0, content: [
          { type: "Sidebar", props: { id: "side", width: "narrow", content: [
            { type: "Avatar", props: { id: "me", name: "Ada Lovelace", size: "small" } },
            { type: "Link", props: { id: "to-orders", text: "Orders", goesTo: "orders" } },
            { type: "Icon", props: { id: "help", name: "help", size: "small", color: "muted" } },
          ] } },
          { type: "Stack", props: { id: "main", padding: 6, gap: 4, content: [
            { type: "Alert", props: { id: "stock", tone: "warning", title: "Low stock", text: "Three products have fewer than five left." } },
            { type: "Card", props: { id: "sales", goesTo: "orders", content: [{ type: "Stat", props: { id: "revenue", label: "Revenue", value: "$12,400" } }] } },
            { type: "Chart", props: { id: "weekly", kind: "line", title: "Sales this week", values: [30, 45, 40, 60, 75, 70, 90],
              labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] } },
            { type: "Button", props: { id: "pay-now", label: "Take a payment", icon: "cart", goesTo: "pay" } },
          ] } },
        ] } },
      ] },
      { id: "orders", title: "Orders", content: [
        { type: "Breadcrumbs", props: { id: "trail", items: ["Overview", "Orders"], links: [{ item: "Overview", goesTo: "overview" }] } },
        { type: "Table", props: { id: "list", columns: ["Order", "Customer", "Total"], rows: [["#1042", "Grace Hopper", "$120"], ["#1043", "Alan Turing"], ["#1044"]],
          striped: true } },
        { type: "Pagination", props: { id: "pages", pages: 12, current: 2 } },
      ] },
      { id: "pay", title: "Pay", device: "phone", content: [
        { type: "Steps", props: { id: "progress", items: ["Cart", "Pay", "Done"], current: "Pay" } },
        { type: "List", props: { id: "items", items: [{ title: "Coffee beans", detail: "$18", goesTo: "overview" }, { title: "Filters", detail: "$4" }] } },
        { type: "Form", props: { id: "payment", title: "Payment", submit: "Pay $22", cancel: "Back", goesTo: "receipt", content: [
          { type: "Radio", props: { id: "method", label: "Pay with", options: ["Card", "Bank transfer"], value: "Card", direction: "row" } },
          { type: "Slider", props: { id: "tip", label: "Tip", value: 15 } },
        ] } },
        { type: "Accordion", props: { id: "details", items: [{ title: "Order details", detail: "Two items, delivered Friday" }, { title: "Returns" }], open: 1 } },
        { type: "Tabs", props: { id: "after", items: ["Receipt", "Track"], links: [{ item: "Track", goesTo: "orders" }] } },
        { type: "Modal", props: { id: "confirm", title: "Confirm payment", size: "small", content: [
          { type: "Text", props: { id: "confirm-text", text: "Pay $22 with your card?" } },
        ] } },
      ] },
    ],
    savedAt: "2026-10-11T10:00:00.000Z", savedBy: "subagent", savedByAgent: "designer.sub-1a2b3c",
    history: [{ revision: 2, title: "Shop admin", savedAt: "2026-10-11T10:00:00.000Z", savedBy: "subagent" },
      { revision: 1, title: "Shop admin", savedAt: "2026-10-11T09:00:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/** ADR-389 stage B: the storefront's pictures, as design image references. */
export const STOREFRONT_LOGO = "deliverable:task-brand/brand/logo.png";
export const STOREFRONT_PHOTO = `input:${"a".repeat(64)}`;

/**
 * ADR-389 stage B: a storefront whose shop and product screens share a header and a product card as components, showing the
 * delivered logo and a photo the human gave, at revision 1 by the Agent.
 */
export function storefrontView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "storefront", revision: 1, title: "Storefront",
    tokens: { colors: { primary: "#7c3aed", background: "#ffffff", surface: "#faf5ff", text: "#1f1530", muted: "#6b6280", accent: "#f59e0b", danger: "#dc2626" },
      font: "sans", radius: 8, spacing: 8 },
    screens: [
      { id: "shop", title: "Shop", content: [
        { type: "Component", props: { id: "top", use: "header" } },
        { type: "Grid", props: { id: "products", columns: 3, content: [
          { type: "Component", props: { id: "first", use: "product-card" } },
        ] } },
      ] },
      { id: "product", title: "Product", content: [
        { type: "Component", props: { id: "top", use: "header" } },
        { type: "Heading", props: { id: "name", text: "House blend" } },
        { type: "Button", props: { id: "add", label: "Add to cart", goesTo: "cart" } },
      ] },
      { id: "cart", title: "Cart", content: [
        { type: "List", props: { id: "lines", items: [{ title: "House blend", detail: "$18" }] } },
      ] },
    ],
    components: [
      { id: "header", title: "Header", content: [
        { type: "Stack", props: { id: "bar", direction: "row", justify: "between", content: [
          { type: "Image", props: { id: "logo", alt: "Shop logo", ratio: "1:1", image: STOREFRONT_LOGO } },
          { type: "NavBar", props: { id: "nav", title: "Beans & Co", items: ["Shop", "Cart"], links: [{ item: "Cart", goesTo: "cart" }] } },
        ] } },
      ] },
      { id: "product-card", title: "Product card", content: [
        { type: "Card", props: { id: "card", goesTo: "product", content: [
          { type: "Image", props: { id: "photo", alt: "Coffee beans", ratio: "4:3", image: STOREFRONT_PHOTO } },
          { type: "Text", props: { id: "price", text: "$18" } },
        ] } },
      ] },
    ],
    savedAt: "2026-10-11T12:00:00.000Z", savedBy: "agent",
    history: [{ revision: 1, title: "Storefront", savedAt: "2026-10-11T12:00:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/**
 * ADR-390: a food app on a phone, as the service reads it: each screen pins an app bar to its top and the shared tab bar to its bottom,
 * and the dish screen's tab bar highlights Order. Home scrolls a row of kitchens sideways, shows what was typed in its search, ratings
 * and the courier's route on a map; the dish screen draws its size picker over itself as a sheet. Revision 2, by the Agent.
 */
export function courierView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "courier", revision: 2, title: "Courier",
    tokens: { colors: { primary: "#2563eb", background: "#ffffff", surface: "#f8fafc", text: "#0f172a", muted: "#64748b", accent: "#f59e0b", danger: "#dc2626" },
      font: "sans", radius: 8, spacing: 8 },
    screens: [
      { id: "home", title: "Home", device: "phone",
        top: [{ type: "NavBar", props: { id: "app-bar", title: "Courier" } }],
        content: [
          { type: "Input", props: { id: "search", placeholder: "Search dishes", value: "ramen", kind: "search" } },
          { type: "Stack", props: { id: "kitchens", direction: "row", scroll: true, content: [
            { type: "Card", props: { id: "noodle-bar", goesTo: "dish", content: [
              { type: "Heading", props: { id: "noodle-name", text: "Noodle Bar", level: 4 } },
              { type: "Rating", props: { id: "noodle-stars", value: "4.5", count: "1,284 reviews", size: "small" } },
            ] } },
            { type: "Card", props: { id: "green-bowl", content: [
              { type: "Heading", props: { id: "green-name", text: "Green Bowl", level: 4 } },
              { type: "Rating", props: { id: "green-stars", value: "4" } },
            ] } },
          ] } },
          { type: "Map", props: { id: "courier", label: "12 Baker Street", ratio: "4:3", route: true } },
        ],
        bottom: [{ type: "Component", props: { id: "tab-bar", use: "tab-bar" } }] },
      { id: "dish", title: "Spicy beef noodles", device: "phone",
        top: [{ type: "Stack", props: { id: "back-bar", direction: "row", justify: "between", content: [
          { type: "Button", props: { id: "back", label: "Back", variant: "quiet", icon: "arrow-left", goesTo: "home" } },
          { type: "Icon", props: { id: "save", name: "bookmark" } },
        ] } }],
        content: [
          { type: "Heading", props: { id: "dish-name", text: "Spicy beef noodles", level: 2 } },
          { type: "Modal", props: { id: "size-sheet", title: "Choose a size", overlay: true, placement: "bottom", content: [
            { type: "Radio", props: { id: "size", options: ["Regular", "Large"], value: "Regular" } },
          ] } },
        ],
        bottom: [{ type: "Component", props: { id: "tab-bar", use: "tab-bar", set: { "t-home": { variant: "quiet" }, "t-dish": { variant: "primary" } } } }] },
    ],
    components: [
      { id: "tab-bar", title: "Tab bar", content: [
        { type: "Stack", props: { id: "tabs", direction: "row", padding: 1, justify: "between", content: [
          { type: "Button", props: { id: "t-home", label: "Home", size: "small", icon: "home", goesTo: "home" } },
          { type: "Button", props: { id: "t-dish", label: "Order", variant: "quiet", size: "small", icon: "bag", goesTo: "dish" } },
        ] } },
      ] },
    ],
    savedAt: "2026-10-11T13:00:00.000Z", savedBy: "agent",
    history: [{ revision: 2, title: "Courier", savedAt: "2026-10-11T13:00:00.000Z", savedBy: "agent" },
      { revision: 1, title: "Courier", savedAt: "2026-10-11T12:30:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/** ADR-403: the landing page's pictures, as design image references. */
export const LANDING_HERO = `input:${"b".repeat(64)}`;
export const LANDING_PHOTO = `input:${"c".repeat(64)}`;

/**
 * ADR-403: a coffee roaster's landing page as the service reads it, in a full look: a heading font and an expressive scale; a hero with
 * a picture behind hero-size type under the default dark tint, a gold eyebrow and a lead; uneven columns with an arched picture, a pull
 * quote and a caption; a dark band that warms into the primary under dots; a centred plans section whose cards have shadows, large
 * corners, an ember-to-gold gradient and a picture under a light tint; pill buttons. Revision 1, by the Agent.
 */
export function landingView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "landing", revision: 1, title: "Ember Roasters", summary: "The landing page in its full look.",
    tokens: { colors: { primary: "#b45309", background: "#fffbf5", surface: "#ffffff", text: "#1c1917", muted: "#78716c", accent: "#f59e0b", danger: "#dc2626" },
      font: "inter", headingFont: "playfair-display", scale: "expressive", radius: 14, spacing: 8 },
    screens: [
      { id: "home", title: "Home", content: [
        { type: "Stack", props: { id: "hero", gap: 4, padding: 12, justify: "end", image: LANDING_HERO, minHeight: "tall", content: [
          { type: "Text", props: { id: "hero-eyebrow", text: "Small-batch coffee", color: "accent", variant: "eyebrow" } },
          { type: "Heading", props: { id: "hero-title", text: "Roasted by hand, poured with care", size: "hero", weight: "black", tracking: "tight" } },
          { type: "Text", props: { id: "hero-lead", text: "Single-origin beans, roasted every Monday and at your door by Friday.", variant: "lead" } },
          { type: "Button", props: { id: "shop-now", label: "Shop the roast", size: "large", goesTo: "shop", corners: "pill" } },
        ] } },
        { type: "Stack", props: { id: "story", padding: 12, maxWidth: "wide", content: [
          { type: "Grid", props: { id: "story-grid", gap: 8, template: "1:2", align: "center", content: [
            { type: "Image", props: { id: "farmer", alt: "A farmer holding ripe coffee cherries", ratio: "3:4", image: LANDING_PHOTO, corners: "arch", shadow: "soft" } },
            { type: "Stack", props: { id: "story-copy", gap: 3, content: [
              { type: "Heading", props: { id: "story-title", text: "From one farm to your cup", level: 2, size: "large", uppercase: true, tracking: "wide" } },
              { type: "Text", props: { id: "story-quote", text: "We pay the farm first, then we roast.", variant: "quote" } },
              { type: "Text", props: { id: "story-caption", text: "Huila, Colombia: the 2026 harvest", variant: "caption" } },
            ] } },
          ] } },
        ] } },
        { type: "Stack", props: { id: "band", padding: 10, align: "center", background: "text", gradient: "primary", pattern: "dots", content: [
          { type: "Heading", props: { id: "band-title", text: "Join the Monday roast", level: 2, align: "center" } },
          { type: "Text", props: { id: "band-text", text: "A fresh bag every week; skip whenever you like.", color: "muted", align: "center" } },
          { type: "Button", props: { id: "join", label: "Subscribe", variant: "secondary", corners: "pill" } },
        ] } },
        { type: "Stack", props: { id: "plans-section", gap: 6, padding: 12, maxWidth: "wide", content: [
          { type: "Heading", props: { id: "plans-title", text: "Pick your plan", level: 2, align: "center" } },
          { type: "Grid", props: { id: "plans", columns: 3, gap: 4, content: [
            { type: "Card", props: { id: "plan-solo", shadow: "lifted", corners: "large", content: [
              { type: "Heading", props: { id: "solo-name", text: "Solo", level: 3 } },
              { type: "Text", props: { id: "solo-price", text: "$14 a week" } },
            ] } },
            { type: "Card", props: { id: "plan-house", background: "primary", gradient: "accent", shadow: "dramatic", corners: "large", content: [
              { type: "Heading", props: { id: "house-name", text: "House", level: 3 } },
              { type: "Text", props: { id: "house-price", text: "$24 a week", color: "muted" } },
            ] } },
            { type: "Card", props: { id: "plan-office", image: LANDING_PHOTO, tint: "light", corners: "square", content: [
              { type: "Heading", props: { id: "office-name", text: "Office", level: 3 } },
              { type: "Text", props: { id: "office-price", text: "$60 a week" } },
            ] } },
          ] } },
        ] } },
      ] },
      { id: "shop", title: "Shop", content: [
        { type: "Heading", props: { id: "shop-title", text: "This week's roast", size: "display" } },
      ] },
    ],
    savedAt: "2026-10-13T10:00:00.000Z", savedBy: "agent",
    history: [{ revision: 1, title: "Ember Roasters", savedAt: "2026-10-13T10:00:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/** ADR-404: words only the bakery's markup holds, so a test can tell the main window never drew it. */
export const BAKERY_MARKUP_MARK = "Sourdough baked at four every morning";

/** ADR-404: a bakery's phone screens written in HTML and CSS, linked to each other, at revision 2 by the Agent, as the service reads it. */
export function bakeryHtmlView(overrides: Partial<ProjectDesignView> = {}): ProjectDesignView {
  return {
    name: "bakery", revision: 2, format: "html", title: "Crumb & Co.", summary: "A neighbourhood bakery's ordering app.",
    tokens: { colors: { primary: "#9a3412", background: "#fff7ed", surface: "#ffffff", text: "#1c1917", muted: "#78716c", accent: "#f59e0b", danger: "#dc2626" },
      font: "inter", headingFont: "playfair-display", radius: 12, spacing: 8 },
    css: ".hero { padding: 32px 20px; background: linear-gradient(160deg, var(--design-primary), var(--design-accent)); color: #ffffff; }\n"
      + ".cta { display: inline-block; padding: 12px 20px; border-radius: 999px; background: var(--design-surface); color: var(--design-primary); }",
    screens: [
      { id: "home", title: "Home", device: "phone", content: [],
        html: `<section class="hero"><h1>Crumb &amp; Co.</h1><p>${BAKERY_MARKUP_MARK}.</p><a class="cta" href="screen:cart">Order for pickup</a></section>` },
      { id: "cart", title: "Cart", device: "phone", content: [],
        html: "<main><h1>Your order</h1><p>Country loaf × 1</p><a href=\"screen:home\">Keep browsing</a></main>" },
    ],
    savedAt: "2026-10-13T12:00:00.000Z", savedBy: "agent",
    history: [{ revision: 2, title: "Crumb & Co.", savedAt: "2026-10-13T12:00:00.000Z", savedBy: "agent" },
      { revision: 1, title: "Crumb & Co.", savedAt: "2026-10-13T11:00:00.000Z", savedBy: "agent" }],
    ...overrides,
  };
}

/** A design's entry in the cockpit's list, as the service projects it. */
export function designSummary(view: ProjectDesignView): ProjectDesignSummary {
  return { ...(view.pendingScreens?.length ? { pendingScreens: view.pendingScreens } : {}),
    name: view.name, title: view.title, screens: view.screens.length, revision: view.revision, savedAt: view.savedAt, savedBy: view.savedBy,
    ...(view.savedByAgent === undefined ? {} : { savedByAgent: view.savedByAgent }) };
}
