/**
 * ADR-366: images of design screens, and design view links for agents' own browsers. A screen is drawn
 * by the packaged Chromium at its device's width, once per revision, and kept; a kept image is read
 * back. The service never designs: it draws a recorded revision exactly as Design mode does. ADR-389
 * stage B: the images a revision shows are read from the project for each render and link, and a kept
 * image is drawn again when an image it shows changes. ADR-485: a design template's screen is drawn the
 * same way, on the template's own theme, as its picture in New design.
 */
import type { ProjectDesignView } from "@orchestra/schemas/wire";
import { DEFAULT_ADJUSTABLE_LIMITS, limitAmount, projectDesignImages, projectDesignScreenImages, projectDesignTemplate, projectDesignTemplateDocument, projectDesignTheme,
  type AdjustableLimitsPort, type ProjectDesignDocument, type ProjectDesignState } from "../domain/index.js";
import type { DesignRenderImage, DesignRenderView, DesignScreenRendererPort, DesignViewGrantsPort, PointableElementMap, ProjectDesignImageStorePort }
  from "../ports/index.js";
import { isPngImage } from "../ports/index.js";
import { projectDesignView } from "./project-design-view.js";

/**
 * Bumped whenever the render page or worker draws differently, so earlier images are drawn again. ADR-390 (2): screens draw at least
 * their device's height, with bars, overlays, maps, ratings and rows that scroll. ADR-403 (3): bundled fonts, gradients, pictures behind
 * blocks, shadows and light words on dark surfaces. Version 4 guarantees readable label ink on coloured theme fills. ADR-489 (5): a filled
 * drawing hides its parts behind its picture, and img slots cover their boxes. Version 6 redraws screens whose
 * Task pictures were previously missing because their references included the checkout's output/ prefix.
 */
export const DESIGN_RENDER_VERSION = 6;

/** The width each device draws at, as Design mode's frames do. */
export const DESIGN_DEVICE_WIDTHS = { desktop: 1280, tablet: 768, phone: 390 } as const;

/** ADR-404: the height an HTML design's screen fills at least, as a block screen's frame does on each device. */
export const DESIGN_DEVICE_HEIGHTS = { desktop: 800, tablet: 1024, phone: 844 } as const;

/** The render page's margins around a frame when it draws every screen: its own and the canvas's padding. */
const WHOLE_DESIGN_MARGINS = 64;

/** ADR-389 stage B: at most this many of a revision's images are read for one render or link; the others draw as placeholders. */
const DESIGN_RENDER_IMAGES = 24;

/** ADR-390: the render worker draws at most this many screens a run (its MAX_SHOTS), so a design of up to forty screens draws in runs. */
const DESIGN_RENDER_SHOTS = 12;

/** ADR-498: at most this many screens' element maps are kept in memory; the least recently read goes first. */
const DESIGN_ELEMENT_MAPS = 64;

/** ADR-389 stage B: reads the images a design shows, as the project's artifact catalog holds them. */
export interface ProjectDesignImageSource {
  /** Each image's current version, such as a delivered file's submission; an image the project no longer holds is left out. */
  versions(scope: { readonly tenantId: string; readonly projectId: string }, images: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** One image's bytes and type, or undefined when it cannot be read as a PNG, JPEG, GIF or (ADR-488) WebP. */
  read(scope: { readonly tenantId: string; readonly projectId: string }, image: string): Promise<DesignRenderImage | undefined>;
}

export type ProjectDesignDevice = keyof typeof DESIGN_DEVICE_WIDTHS;

/** One screen as an image or link names it. */
export interface ProjectDesignScreenRef {
  readonly id: string;
  readonly title: string;
  readonly device: ProjectDesignDevice;
  readonly width: number;
}

/** One screen's image, with the revision it shows and the design's other screens. */
export interface ProjectDesignImage {
  readonly name: string;
  readonly revision: number;
  readonly title: string;
  readonly screen: ProjectDesignScreenRef;
  readonly screens: readonly ProjectDesignScreenRef[];
  readonly mediaType: "image/png";
  readonly bytes: Uint8Array;
}

/** A design view link for an agent's own browser: one screen, or the whole design. */
export interface ProjectDesignTarget {
  readonly name: string;
  readonly revision: number;
  readonly title: string;
  readonly screen?: ProjectDesignScreenRef;
  readonly screens: readonly ProjectDesignScreenRef[];
  readonly protocol: "playwright-mcp";
  readonly browserEngine: "chromium";
  /** HTML grants disable page callbacks. The link carries the wait policy even with a cached tool catalog. */
  readonly pageScripts?: "disabled";
  readonly waitGuidance?: string;
  readonly url: string;
  readonly expiresAtMs: number;
  /** The viewport width to set before comparing. */
  readonly width: number;
}

/** ADR-498: one HTML screen's elements at a revision, placed on its picture. */
export interface ProjectDesignScreenElements extends PointableElementMap {
  readonly name: string;
  readonly revision: number;
  readonly screenId: string;
}

export type ProjectDesignImageErrorCode =
  | "DESIGN_NOT_FOUND" | "DESIGN_SCREEN_UNKNOWN" | "DESIGN_IMAGE_REQUEST_INVALID" | "DESIGN_RENDER_UNAVAILABLE" | "DESIGN_RENDER_FAILED"
  | "DESIGN_TEMPLATE_UNKNOWN" | "DESIGN_ELEMENTS_UNSUPPORTED";

/** Typed refusals with the HTTP meaning the routes give them. */
export class ProjectDesignImageError extends Error {
  /** Carry the stable reason code. */
  constructor(readonly code: ProjectDesignImageErrorCode,
    readonly statusCode = code === "DESIGN_NOT_FOUND" || code === "DESIGN_SCREEN_UNKNOWN" || code === "DESIGN_TEMPLATE_UNKNOWN" ? 404
      : code === "DESIGN_IMAGE_REQUEST_INVALID" ? 400 : code === "DESIGN_ELEMENTS_UNSUPPORTED" ? 409 : 503) {
    super(code);
    this.name = "ProjectDesignImageError";
  }
}

export interface ProjectDesignImageServiceDependencies {
  /** A design at its latest revision or an earlier one; undefined when it does not exist or is removed. */
  readonly read: (tenantId: string, projectId: string, name: string, revision?: number) => Promise<ProjectDesignState | undefined>;
  readonly renderer: DesignScreenRendererPort;
  readonly grants: DesignViewGrantsPort;
  readonly store: ProjectDesignImageStorePort;
  readonly limits?: AdjustableLimitsPort;
  /** ADR-389 stage B: the images designs show; without it, every image draws as its placeholder. */
  readonly images?: ProjectDesignImageSource;
}

/** What a caller names: a design, optionally a screen (by id or title) and a revision. */
export interface ProjectDesignImageRequest {
  readonly name: string;
  readonly screen?: string;
  readonly revision?: number;
}

type DesignWithDocument = ProjectDesignState & { readonly document: NonNullable<ProjectDesignState["document"]> };

/** Draws, keeps and reads design screens, and grants design view links. */
export class ProjectDesignImageService {
  readonly #dependencies: ProjectDesignImageServiceDependencies;
  /** Renders in flight per project and revision, so concurrent readers share one. */
  readonly #drawing = new Map<string, Promise<ReadonlyMap<string, Uint8Array>>>();
  /** ADR-498: element maps by project and screen key, newest read last, and maps in flight, so concurrent readers share one. */
  readonly #maps = new Map<string, PointableElementMap>();
  readonly #mapping = new Map<string, Promise<PointableElementMap>>();

  /** Injects the design reader, the renderer, the view listener, the image cache and the limits. */
  constructor(dependencies: ProjectDesignImageServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /**
   * One screen's PNG: kept, or drawn with the other screens of its run not yet kept. The first screen by default. ADR-390: a run is
   * twelve screens in the design's order, so a forty-screen design draws the run a caller asks for, never every screen at once.
   */
  async image(scope: { readonly tenantId: string; readonly projectId: string }, request: ProjectDesignImageRequest): Promise<ProjectDesignImage> {
    const { view, screens, document } = await this.#design(scope, request);
    const screen = pickScreen(screens, request.screen) ?? screens[0]!;
    const keys = await this.#keys(scope, view, document);
    const key = keys.get(screen.id)!;
    const kept = await this.#kept(scope.projectId, key);
    if (kept !== undefined) return image(view, screen, screens, kept);
    const drawn = await this.#draw(scope, view, document, runOf(screens, screen), keys);
    const bytes = drawn.get(screen.id) ?? await this.#kept(scope.projectId, key);
    if (bytes === undefined) throw new ProjectDesignImageError("DESIGN_RENDER_FAILED");
    return image(view, screen, screens, bytes);
  }

  /**
   * ADR-498: the elements of one HTML screen at its revision, drawn as its picture is (the same width, height and pictures), so each
   * element's box sits on the picture. Kept in memory under the picture's own key; a block design's screen has none to point at.
   */
  async elements(scope: { readonly tenantId: string; readonly projectId: string }, request: ProjectDesignImageRequest): Promise<ProjectDesignScreenElements> {
    const { view, screens, document } = await this.#design(scope, request);
    if (document.format !== "html") throw new ProjectDesignImageError("DESIGN_ELEMENTS_UNSUPPORTED");
    const screen = pickScreen(screens, request.screen) ?? screens[0]!;
    const key = `${scope.projectId}\n${(await this.#keys(scope, view, document)).get(screen.id)!}`;
    const result = (map: PointableElementMap): ProjectDesignScreenElements => ({ name: view.name, revision: view.revision, screenId: screen.id, ...map });
    const kept = this.#maps.get(key);
    if (kept !== undefined) {
      this.#maps.delete(key);
      this.#maps.set(key, kept);
      return result(kept);
    }
    let mapping = this.#mapping.get(key);
    if (mapping === undefined) {
      mapping = this.#map(scope, view, document, screen).finally(() => this.#mapping.delete(key));
      this.#mapping.set(key, mapping);
    }
    const map = await mapping;
    this.#maps.delete(key);
    this.#maps.set(key, map);
    while (this.#maps.size > DESIGN_ELEMENT_MAPS) this.#maps.delete(this.#maps.keys().next().value!);
    return result(map);
  }

  /** One screen's element map from the renderer, with the pictures it shows. */
  async #map(scope: { readonly tenantId: string; readonly projectId: string }, view: DesignRenderView, document: ProjectDesignDocument,
    screen: ProjectDesignScreenRef): Promise<PointableElementMap> {
    const { renderer } = this.#dependencies;
    if (renderer.elements === undefined || await renderer.unavailable() !== undefined) throw new ProjectDesignImageError("DESIGN_RENDER_UNAVAILABLE");
    const limits = this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    const shown = document.screens.find(({ id }) => id === screen.id);
    const pictures = await this.#read(scope, shown === undefined ? [] : projectDesignScreenImages(document, shown));
    let maps: ReadonlyMap<string, PointableElementMap>;
    try {
      maps = await renderer.elements({ view, shots: [{ screenId: screen.id, width: screen.width, height: DESIGN_DEVICE_HEIGHTS[screen.device] }],
        timeoutMs: limitAmount(limits, "designRenderSeconds"), ...(pictures.size === 0 ? {} : { images: pictures }) });
    } catch (error) {
      throw new ProjectDesignImageError(error instanceof Error && error.message === "DESIGN_RENDER_UNAVAILABLE" ? "DESIGN_RENDER_UNAVAILABLE" : "DESIGN_RENDER_FAILED");
    }
    const map = maps.get(screen.id);
    if (map === undefined) throw new ProjectDesignImageError("DESIGN_RENDER_FAILED");
    return map;
  }

  /**
   * A design view link for an agent's own browser, for one screen or the whole design, valid for `designTargetMinutes`. ADR-404: an HTML
   * design's screens are pages of their own, so a link without a screen opens its first; Design mode's isolated view uses the same link.
   */
  async target(scope: { readonly tenantId: string; readonly projectId: string }, request: ProjectDesignImageRequest): Promise<ProjectDesignTarget> {
    const { view, screens, document } = await this.#design(scope, request);
    const screen = request.screen === undefined ? document.format === "html" ? screens[0] : undefined : pickScreen(screens, request.screen);
    const limits = this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    const images = await this.#read(scope, projectDesignImages(document));
    let grant;
    try {
      grant = await this.#dependencies.grants.grant({ view, ttlMs: limitAmount(limits, "designTargetMinutes"), ...(images.size === 0 ? {} : { images }) });
    } catch {
      throw new ProjectDesignImageError("DESIGN_RENDER_UNAVAILABLE");
    }
    return {
      name: view.name, revision: view.revision, title: view.title, ...(screen === undefined ? {} : { screen }), screens,
      protocol: "playwright-mcp", browserEngine: "chromium",
      // Match the grant policy, regardless of whether the caller is designing or checking a build.
      ...(view.format === "html" ? {
        pageScripts: "disabled" as const,
        waitGuidance: "This HTML design disables page scripts. Avoid promises that wait for requestAnimationFrame or page timers. "
          + "After input, check the visible result with a locator or await page.waitForFunction(predicate, arg, { polling: 50, timeout: 3000 }) "
          + "using a synchronous state check. On timeout, inspect the current state before repeating any action.",
      } : {}),
      url: screen === undefined ? grant.url : `${grant.url}?screen=${encodeURIComponent(screen.id)}`, expiresAtMs: grant.expiresAtMs,
      width: screen?.width ?? Math.max(...screens.map(({ width }) => width)) + WHOLE_DESIGN_MARGINS,
    };
  }

  /**
   * ADR-485: one of a template's screens, the first by default, drawn on the template's own theme as its picture in New design. It is
   * kept with the project's design images under the renderer version, template digest and starting theme's tokens.
   */
  async templateImage(scope: { readonly tenantId: string; readonly projectId: string }, request: { readonly template: string; readonly screen?: string }):
    Promise<{ readonly template: string; readonly screen: ProjectDesignScreenRef; readonly mediaType: "image/png"; readonly bytes: Uint8Array }> {
    const template = projectDesignTemplate(request.template);
    if (template === undefined) throw new ProjectDesignImageError("DESIGN_TEMPLATE_UNKNOWN");
    const listed = request.screen === undefined ? template.screens[0] : template.screens.find(({ id }) => id === request.screen);
    if (listed === undefined) throw new ProjectDesignImageError("DESIGN_SCREEN_UNKNOWN");
    const screen: ProjectDesignScreenRef = { id: listed.id, title: listed.title, device: template.device, width: DESIGN_DEVICE_WIDTHS[template.device] };
    const theme = projectDesignTheme(template.theme);
    const key = `design-template-image:v${DESIGN_RENDER_VERSION}:${template.id}@${template.digest}#${screen.id}~${JSON.stringify(theme?.tokens)}`;
    const result = (bytes: Uint8Array) => ({ template: template.id, screen, mediaType: "image/png" as const, bytes });
    const kept = await this.#kept(scope.projectId, key);
    if (kept !== undefined) return result(kept);
    const document = projectDesignTemplateDocument(template.id);
    const view: DesignRenderView = { name: template.id, revision: 1, format: "html", tokens: document.tokens, ...(document.css === undefined ? {} : { css: document.css }),
      screens: document.screens.map(({ id, title, html }) => ({ id, title, ...(html === undefined ? {} : { html }) })) };
    const drawn = await this.#draw(scope, view, document, [screen], new Map([[screen.id, key]]));
    const bytes = drawn.get(screen.id) ?? await this.#kept(scope.projectId, key);
    if (bytes === undefined) throw new ProjectDesignImageError("DESIGN_RENDER_FAILED");
    return result(bytes);
  }

  /** The named design at its revision, with its screens; a named screen that is not there is refused. */
  async #design(scope: { readonly tenantId: string; readonly projectId: string }, request: ProjectDesignImageRequest):
    Promise<{ readonly view: ProjectDesignView; readonly screens: readonly ProjectDesignScreenRef[]; readonly document: ProjectDesignDocument }> {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(request.name) || (request.revision !== undefined && (!Number.isSafeInteger(request.revision) || request.revision < 1))
      || (request.screen !== undefined && (request.screen.trim().length === 0 || request.screen.length > 200))) {
      throw new ProjectDesignImageError("DESIGN_IMAGE_REQUEST_INVALID");
    }
    const state = await this.#dependencies.read(scope.tenantId, scope.projectId, request.name, request.revision);
    if (state?.document === undefined) throw new ProjectDesignImageError("DESIGN_NOT_FOUND");
    const view = projectDesignView(state as DesignWithDocument);
    const screens = view.screens.map((screen): ProjectDesignScreenRef => {
      const device = screen.device ?? "desktop";
      return { id: screen.id, title: screen.title, device, width: DESIGN_DEVICE_WIDTHS[device] };
    });
    if (screens.length === 0) throw new ProjectDesignImageError("DESIGN_SCREEN_UNKNOWN");
    if (request.screen !== undefined && pickScreen(screens, request.screen) === undefined) throw new ProjectDesignImageError("DESIGN_SCREEN_UNKNOWN");
    return { view, screens, document: state.document };
  }

  /**
   * ADR-389 stage B: each screen's cache key. A screen that shows images also names each image's
   * version, so a delivered image that changes is drawn again; one without images keeps its key.
   */
  async #keys(scope: { readonly tenantId: string; readonly projectId: string }, view: ProjectDesignView, document: ProjectDesignDocument):
    Promise<ReadonlyMap<string, string>> {
    const shown = new Map(document.screens.map((screen) => [screen.id, projectDesignScreenImages(document, screen)] as const));
    const named = [...new Set([...shown.values()].flat())];
    const versions = named.length === 0 || this.#dependencies.images === undefined ? new Map<string, string>()
      : await this.#dependencies.images.versions(scope, named).catch(() => new Map<string, string>());
    return new Map(document.screens.map((screen) => {
      const images = shown.get(screen.id)!;
      return [screen.id, imageKey(view, screen.id, images.length === 0 ? undefined : JSON.stringify(images.map((image) => [image, versions.get(image) ?? null])))] as const;
    }));
  }

  /** ADR-389 stage B: the images that can be read, by reference, up to the render's bound; an image that cannot be read is left out. */
  async #read(scope: { readonly tenantId: string; readonly projectId: string }, images: readonly string[]): Promise<ReadonlyMap<string, DesignRenderImage>> {
    const source = this.#dependencies.images;
    const read = new Map<string, DesignRenderImage>();
    if (source === undefined) return read;
    for (const image of images.slice(0, DESIGN_RENDER_IMAGES)) {
      const found = await source.read(scope, image).catch(() => undefined);
      if (found !== undefined) read.set(image, found);
    }
    return read;
  }

  /** Draws the run's screens not yet kept, sharing a render of the same run already in flight, and keeps what was drawn. */
  #draw(scope: { readonly tenantId: string; readonly projectId: string }, view: DesignRenderView, document: ProjectDesignDocument,
    screens: readonly ProjectDesignScreenRef[], keys: ReadonlyMap<string, string>): Promise<ReadonlyMap<string, Uint8Array>> {
    const flight = `${scope.projectId}\n${screens.map(({ id }) => keys.get(id)!).join("\n")}`;
    let drawing = this.#drawing.get(flight);
    if (drawing === undefined) {
      drawing = this.#render(scope, view, document, screens, keys).finally(() => this.#drawing.delete(flight));
      this.#drawing.set(flight, drawing);
    }
    return drawing;
  }

  /** One render of the screens missing from the cache, with the images they show; a failed screen is left out. */
  async #render(scope: { readonly tenantId: string; readonly projectId: string }, view: DesignRenderView, document: ProjectDesignDocument,
    screens: readonly ProjectDesignScreenRef[], keys: ReadonlyMap<string, string>): Promise<ReadonlyMap<string, Uint8Array>> {
    const { renderer, store } = this.#dependencies;
    const { projectId } = scope;
    if (await renderer.unavailable() !== undefined) throw new ProjectDesignImageError("DESIGN_RENDER_UNAVAILABLE");
    const missing: ProjectDesignScreenRef[] = [];
    for (const screen of screens) if (await this.#kept(projectId, keys.get(screen.id)!) === undefined) missing.push(screen);
    if (missing.length === 0) return new Map();
    const limits = this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    const maxBytes = limitAmount(limits, "designImageMegabytes");
    const shown = new Set(missing.map(({ id }) => id));
    const pictures = await this.#read(scope, [...new Set(document.screens.filter(({ id }) => shown.has(id)).flatMap((screen) => projectDesignScreenImages(document, screen)))]);
    let drawn: ReadonlyMap<string, Uint8Array>;
    try {
      drawn = await renderer.render({ view, shots: missing.map(({ id, width, device }) => ({ screenId: id, width,
        ...(document.format === "html" ? { height: DESIGN_DEVICE_HEIGHTS[device] } : {}) })),
        timeoutMs: limitAmount(limits, "designRenderSeconds"), maxBytes, ...(pictures.size === 0 ? {} : { images: pictures }) });
    } catch (error) {
      throw new ProjectDesignImageError(error instanceof Error && error.message === "DESIGN_RENDER_UNAVAILABLE" ? "DESIGN_RENDER_UNAVAILABLE" : "DESIGN_RENDER_FAILED");
    }
    const images = new Map<string, Uint8Array>();
    for (const screen of missing) {
      const bytes = drawn.get(screen.id);
      if (bytes === undefined || bytes.byteLength > maxBytes || !isPngImage(bytes)) continue;
      images.set(screen.id, bytes);
      // The images are a cache: one that cannot be kept is drawn again next time.
      await store.keep(projectId, keys.get(screen.id)!, bytes).catch(() => undefined);
    }
    return images;
  }

  /** A kept image, or undefined when there is none or it cannot be read. */
  async #kept(projectId: string, key: string): Promise<Uint8Array | undefined> {
    const bytes = await this.#dependencies.store.read(projectId, key).catch(() => undefined);
    return bytes !== undefined && isPngImage(bytes) ? bytes : undefined;
  }
}

/** ADR-390: the screens drawn in one run with this one: its twelve, in the design's order. */
function runOf(screens: readonly ProjectDesignScreenRef[], screen: ProjectDesignScreenRef): readonly ProjectDesignScreenRef[] {
  const start = Math.floor(screens.indexOf(screen) / DESIGN_RENDER_SHOTS) * DESIGN_RENDER_SHOTS;
  return screens.slice(start, start + DESIGN_RENDER_SHOTS);
}

/** A screen named by its id, or else by its title in any case. */
function pickScreen(screens: readonly ProjectDesignScreenRef[], named: string | undefined): ProjectDesignScreenRef | undefined {
  if (named === undefined) return undefined;
  const wanted = named.trim();
  return screens.find(({ id }) => id === wanted) ?? screens.find(({ title }) => title.toLowerCase() === wanted.toLowerCase());
}

/** The cache key: renderer version, design, revision and screen, and (ADR-389 stage B) the versions of the images the screen shows. */
function imageKey(view: ProjectDesignView, screenId: string, images?: string): string {
  return `design-image:v${DESIGN_RENDER_VERSION}:${view.name}@${view.revision}#${screenId}${images === undefined ? "" : `~${images}`}`;
}

/** The image result. */
function image(view: ProjectDesignView, screen: ProjectDesignScreenRef, screens: readonly ProjectDesignScreenRef[], bytes: Uint8Array): ProjectDesignImage {
  return { name: view.name, revision: view.revision, title: view.title, screen, screens, mediaType: "image/png", bytes };
}
