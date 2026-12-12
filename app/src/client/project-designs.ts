/**
 * ADR-360/UI-175: authenticated loopback client for project designs. Reads and saves are parsed by the shared wire contract; the
 * service validates every design. ADR-389 stage B: the pictures designs show, read through the human's artifact routes. ADR-404: the
 * isolated design view's links to an HTML design and its screens as Orchestra draws them. ADR-485: the design templates, a picture of
 * each, and a new design started from one.
 */
import { parseDesignScreenElements } from "./pointing.js";
import type { DesignScreenElements } from "../core/pointing.js";
import { parseProjectDesignTemplatesView, parseProjectDesignThemesView, parseProjectDesignView } from "@orchestra/schemas/wire/design";
import { parseProjectArtifactList, parseProjectArtifactRead } from "@orchestra/schemas/wire/artifacts";
import type { ConnectionBootstrap } from "../shell/ports.js";
import { designImageAddress, type DesignImageChoice, type DesignThemeFilter, type ProjectDesignDocument, type ProjectDesignsPort, type ProjectDesignTemplatesView,
  type ProjectDesignThemesView, type ProjectDesignView, type ProjectDesignViewLink } from "../core/project-designs.js";
import { serviceRequestFailure } from "./service-request-error.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/u;
/** ADR-484: a theme filter's value, as the service lists them. */
const THEME_WORD = /^[a-z][a-z-]{0,23}$/u;
/** ADR-404: the design view listener's capability on loopback, on one screen; the native view admits nothing else either. */
const DESIGN_VIEW_URL = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/d\/[A-Za-z0-9_-]{43}\/\?screen=([a-z0-9][a-z0-9-]{0,39})$/u;
/** The largest screen picture read for Design mode (designImageMegabytes, ADR-366). */
const MAX_SCREEN_IMAGE_BYTES = 64 * 1_048_576;
/** ADR-389 stage B: a design image reference, as the service admits it. */
// ADR-488: WebP pictures too, as the service admits them.
const IMAGE = /^(?:input:[a-f0-9]{64}|deliverable:[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}\/(?:(?!\.\.?\/)[^\s\u0000-\u001f\u007f\\/](?:[^\u0000-\u001f\u007f\\/]*[^\s\u0000-\u001f\u007f\\/])?\/)*[^\s\u0000-\u001f\u007f\\/][^\u0000-\u001f\u007f\\/]*\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Gg][Ii][Ff]|[Ww][Ee][Bb][Pp]))$/u;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/iu;
const PICTURE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** The largest picture read for a design; the service applies the human's media size within it. */
const MAX_PICTURE_BYTES = 128 * 1_048_576;
/** A page of the artifact list, and the deliverables whose files are looked through for pictures. */
const MAX_LIST_BYTES = 4 * 1_048_576;
const MAX_DELIVERABLES = 12;

/** Reads a design to draw it, saves the human's edit as its next revision, and removes one at the revision the human saw. */
export class ProjectDesignClient implements ProjectDesignsPort {
  readonly #base: URL;
  readonly #session: string;
  readonly #fetch: typeof fetch;

  /** Capture the supplied service base, session authorization and injectable fetch transport. */
  constructor(bootstrap: ConnectionBootstrap, fetchImplementation: typeof fetch = globalThis.fetch.bind(globalThis)) {
    this.#base = new URL(bootstrap.serviceBaseUrl);
    this.#session = bootstrap.sessionAuthorization;
    this.#fetch = fetchImplementation;
  }

  /** Read one design, at its latest revision or an earlier one, and require the view of the design and revision asked for. */
  async read(projectId: string, name: string, signal: AbortSignal, revision?: number): Promise<ProjectDesignView> {
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("GET", `${designPath(projectId, name)}${revision === undefined ? "" : `?revision=${revision}`}`, undefined, signal);
    const body = await response.json() as { readonly design?: unknown } | null;
    const design = parseProjectDesignView(body?.design);
    if (design.name !== name || (revision !== undefined && design.revision !== revision)) throw new Error("PROJECT_DESIGN_INVALID");
    return design;
  }

  /** Save the whole design at the revision edited and require the stored design back at the next revision. */
  async save(projectId: string, name: string, expectedRevision: number, design: ProjectDesignDocument, idempotencyKey: string): Promise<ProjectDesignView> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("POST", designPath(projectId, name), { expectedRevision, design, idempotencyKey });
    const value = await response.json() as { readonly accepted?: unknown; readonly design?: unknown } | null;
    if (value?.accepted !== true) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    const saved = parseProjectDesignView(value.design);
    if (saved.name !== name || saved.revision <= expectedRevision) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    return saved;
  }

  /** Remove one design at the revision shown and require the service's acceptance. */
  async remove(projectId: string, name: string, expectedRevision: number, idempotencyKey: string): Promise<number> {
    const response = await this.#request("POST", `${designPath(projectId, name)}/remove`, { expectedRevision, idempotencyKey });
    const value = await response.json() as { readonly accepted?: unknown; readonly revision?: unknown } | null;
    if (value?.accepted !== true || !Number.isSafeInteger(value.revision)) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    return value.revision as number;
  }

  /** ADR-484: the theme catalog for one design, filtered by the service as asked, and require the view of that design. */
  async themes(projectId: string, name: string, filter: DesignThemeFilter, signal: AbortSignal): Promise<ProjectDesignThemesView> {
    const query = new URLSearchParams();
    for (const key of ["mode", "mood", "fits", "color"] as const) {
      const value = filter[key];
      if (value === undefined) continue;
      if (!THEME_WORD.test(value)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
      query.set(key, value);
    }
    const response = await this.#request("GET", `${designPath(projectId, name)}/themes${query.size === 0 ? "" : `?${query}`}`, undefined, signal);
    const body = await response.json() as { readonly catalog?: unknown } | null;
    const catalog = parseProjectDesignThemesView(body?.catalog);
    if (catalog.design !== name) throw new Error("PROJECT_DESIGN_INVALID");
    return catalog;
  }

  /** ADR-484: apply a catalog theme at the revision shown and require the stored design back at the next revision. */
  async applyTheme(projectId: string, name: string, expectedRevision: number, theme: string, idempotencyKey: string): Promise<ProjectDesignView> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !NAME.test(theme)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("POST", `${designPath(projectId, name)}/theme`, { theme, expectedRevision, idempotencyKey });
    const value = await response.json() as { readonly accepted?: unknown; readonly design?: unknown } | null;
    if (value?.accepted !== true) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    const saved = parseProjectDesignView(value.design);
    if (saved.name !== name || saved.revision <= expectedRevision) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    return saved;
  }

  /** ADR-485: the design templates New design lists, as the wire contract checks them. */
  async templates(projectId: string, signal: AbortSignal): Promise<ProjectDesignTemplatesView> {
    const response = await this.#request("GET", `${projectPath(projectId)}/design-templates`, undefined, signal);
    const body = await response.json() as { readonly catalog?: unknown } | null;
    return parseProjectDesignTemplatesView(body?.catalog);
  }

  /** ADR-485: a template screen as a bounded PNG. Omitting the screen requests the cover. */
  async templateImage(projectId: string, template: string, signal: AbortSignal, screen?: string): Promise<Blob> {
    if (!NAME.test(template) || (screen !== undefined && !NAME.test(screen))) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const query = screen === undefined ? "" : `?screen=${encodeURIComponent(screen)}`;
    return screenPicture(await this.#request("GET", `${projectPath(projectId)}/design-templates/${template}/image${query}`, undefined, signal, "image/png"));
  }

  /** ADR-485: start a new design from a template, titled as given, and require the stored design back. */
  async createFromTemplate(projectId: string, name: string, template: string, title: string, idempotencyKey: string): Promise<ProjectDesignView> {
    if (!NAME.test(template) || title.trim() === "" || title.length > 80) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("POST", `${designPath(projectId, name)}/template`, { template, title, idempotencyKey });
    const value = await response.json() as { readonly accepted?: unknown; readonly design?: unknown } | null;
    if (value?.accepted !== true) throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    const saved = parseProjectDesignView(value.design);
    if (saved.name !== name || saved.format !== "html") throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    return saved;
  }

  /** ADR-389 stage B: one picture a design shows, read as the human's artifact preview reads it: a PNG, JPEG, GIF or WebP within bounds. */
  async image(projectId: string, image: string, signal: AbortSignal): Promise<Blob> {
    if (!IDENTIFIER.test(projectId) || image.length > 400 || !IMAGE.test(image)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const { id, path } = designImageAddress(image);
    const query = new URLSearchParams({ id, ...(path === undefined ? {} : { path }) });
    const response = await this.#request("GET", `/projects/${encodeURIComponent(projectId)}/artifacts/media?${query}`, undefined, signal, "image/png, image/jpeg, image/gif, image/webp");
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (type === undefined || !PICTURE_TYPES.includes(type) || declared > MAX_PICTURE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("PROJECT_DESIGN_IMAGE_INVALID");
    }
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_PICTURE_BYTES) throw new Error("PROJECT_DESIGN_IMAGE_INVALID");
    return new Blob([bytes], { type });
  }

  /** ADR-389 stage B: the pictures an Image can show: the human's image Inputs, then the images in the newest deliverables. */
  async images(projectId: string, signal: AbortSignal): Promise<readonly DesignImageChoice[]> {
    if (!IDENTIFIER.test(projectId)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const base = `/projects/${encodeURIComponent(projectId)}/artifacts`;
    const list = async (type: "input" | "deliverable", media?: "image") => {
      const response = await this.#request("GET", `${base}?${new URLSearchParams({ type, ...(media === undefined ? {} : { media }) })}`, undefined, signal);
      if (Number(response.headers.get("content-length") ?? "0") > MAX_LIST_BYTES) throw new Error("PROJECT_DESIGN_IMAGES_INVALID");
      return parseProjectArtifactList(await response.json(), type).artifacts;
    };
    const inputs = (await list("input", "image")).filter(({ mediaType }) => mediaType !== undefined && PICTURE_TYPES.includes(mediaType.toLowerCase()))
      .map((artifact): DesignImageChoice => ({ image: artifact.id, title: artifact.title, from: "input" }));
    const delivered: DesignImageChoice[] = [];
    for (const deliverable of (await list("deliverable")).slice(0, MAX_DELIVERABLES)) {
      const response = await this.#request("GET", `${base}/read?${new URLSearchParams({ id: deliverable.id })}`, undefined, signal);
      const read = parseProjectArtifactRead(await response.json(), deliverable.id);
      for (const path of read.files ?? []) {
        const image = `${deliverable.id}/${path}`;
        if (IMAGE_FILE.test(path) && image.length <= 400 && IMAGE.test(image)) delivered.push({ image, title: path.split("/").at(-1)!, from: "deliverable" });
      }
    }
    return [...inputs, ...delivered].filter((choice) => IMAGE.test(choice.image));
  }

  /**
   * ADR-404: a link for the isolated design view to one screen of an HTML design at the revision shown. The link is a capability: it
   * goes to the native view only, and is never stored, logged or shown.
   */
  async viewLink(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<ProjectDesignViewLink> {
    if (!Number.isSafeInteger(request.revision) || request.revision < 1 || !NAME.test(request.screen)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("POST", `${designPath(projectId, name)}/view`, { revision: request.revision, screen: request.screen }, signal);
    const value = await response.json() as Record<string, unknown> | null;
    const url = typeof value?.["url"] === "string" ? value["url"] : "";
    const expiresAtMs = typeof value?.["expiresAt"] === "string" ? Date.parse(value["expiresAt"]) : Number.NaN;
    const width = value?.["width"];
    if (DESIGN_VIEW_URL.exec(url)?.[1] !== request.screen || value?.["revision"] !== request.revision || value?.["screen"] !== request.screen
      || !Number.isFinite(expiresAtMs) || !Number.isSafeInteger(width) || (width as number) < 1 || (width as number) > 4_096) {
      throw new Error("PROJECT_DESIGN_INVALID_RESPONSE");
    }
    return { url, expiresAtMs, revision: request.revision, screen: request.screen, width: width as number };
  }

  /** ADR-404: one screen as Orchestra draws it, a PNG within bounds, for when the isolated design view is not available. */
  async screenImage(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal): Promise<Blob> {
    if (!Number.isSafeInteger(request.revision) || request.revision < 1 || !NAME.test(request.screen)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    return screenPicture(await this.#request("GET", `${designPath(projectId, name)}/screens/${request.screen}/image?revision=${request.revision}`, undefined, signal,
      "image/png"));
  }

  /** ADR-498: an HTML screen's elements at a revision, read strictly so a malformed map never reaches the picker. */
  async screenElements(projectId: string, name: string, request: { readonly revision: number; readonly screen: string }, signal: AbortSignal):
    Promise<DesignScreenElements> {
    if (!Number.isSafeInteger(request.revision) || request.revision < 1 || !NAME.test(request.screen)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
    const response = await this.#request("GET", `${designPath(projectId, name)}/screens/${request.screen}/elements?revision=${request.revision}`, undefined, signal);
    const body = await response.json() as { readonly elements?: unknown } | null;
    return parseDesignScreenElements(body?.elements);
  }

  /** Send one authenticated request, refusing redirects and caching; a refusal keeps only its design code. */
  async #request(method: "GET" | "POST", path: string, body?: Record<string, unknown>, signal?: AbortSignal, accept = "application/json"): Promise<Response> {
    const response = await this.#fetch(new URL(path, this.#base), {
      method,
      headers: {
        Accept: accept,
        "X-Orchestra-Session": this.#session,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!response.ok) throw serviceRequestFailure(response, response.status === 404 ? "DESIGN_NOT_FOUND" : await refusalCode(response));
    return response;
  }
}

/** Build a validated design path. */
function designPath(projectId: string, name: string): string {
  if (!NAME.test(name)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
  return `${projectPath(projectId)}/designs/${name}`;
}

/** Build a validated project path. */
function projectPath(projectId: string): string {
  if (!IDENTIFIER.test(projectId)) throw new Error("PROJECT_DESIGN_TARGET_INVALID");
  return `/projects/${encodeURIComponent(projectId)}`;
}

/** A screen as Orchestra drew it: a PNG within the picture bound, or a refusal that reads nothing more. */
async function screenPicture(response: Response): Promise<Blob> {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "image/png" || Number(response.headers.get("content-length") ?? "0") > MAX_SCREEN_IMAGE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("PROJECT_DESIGN_IMAGE_INVALID");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SCREEN_IMAGE_BYTES) throw new Error("PROJECT_DESIGN_IMAGE_INVALID");
  return new Blob([bytes], { type });
}

/**
 * The design's own typed refusal, such as DESIGN_REVISION_CONFLICT, names the failure. Only that
 * code family is admitted; any other code, title or detail in the error body is never relayed
 * into the app or its diagnostics.
 */
async function refusalCode(response: Response): Promise<string> {
  try {
    const body = await response.text();
    const code = body.length > 4096 ? undefined : (JSON.parse(body) as { readonly code?: unknown } | null)?.code;
    if (typeof code === "string" && /^DESIGN_[A-Z_]{2,48}$/u.test(code)) return code;
  } catch {
    // An unreadable body keeps the generic refusal.
  }
  return "PROJECT_DESIGN_REFUSED";
}
