/**
 * ADR-366 decision 2: the design view listener. It serves the render page on its own loopback port,
 * apart from the API, under capability URLs bound to one design revision. A URL serves only the
 * page, its assets and that revision, and it expires. Nothing is logged, and every response forbids
 * caching, sniffing, framing and referrers. ADR-389 stage B: it also serves the images that revision
 * shows, read before the grant, at `image?ref=<reference>`, and no others. ADR-404: an HTML design's
 * grant serves each screen as its own page at `?screen=<id>`, its stylesheet and the bundled fonts,
 * built once when granted, under a policy that runs no script and loads nothing from elsewhere.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PROJECT_DESIGN_DEFAULT_TOKENS, projectDesignHtmlServed } from "../../domain/index.js";
import { lucideIconShapes } from "./lucide-icons.js";
import type { DesignRenderImage, DesignRenderView, DesignViewGrant, DesignViewGrantsPort } from "../../ports/index.js";

/** The page's policy: scripts, styles, fonts and requests from its own origin only (ADR-028's strictness). */
const PAGE_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/**
 * ADR-404: an HTML design's policy. No script runs, nothing outside the grant loads, and forms, popups and navigation of other windows
 * are off. Style attributes are allowed in this document only, which holds nothing to steal; the sandbox keeps its origin so fonts load.
 */
const HTML_POLICY = "default-src 'none'; script-src 'none'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self'; font-src 'self'; "
  + "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin";
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const ASSET = /^assets\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(js|css|woff2|woff|svg|png)$/u;
/** ADR-404: an HTML design's grant serves the bundled fonts and their stylesheet, and none of the render page's scripts. */
const HTML_ASSET = /^assets\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}\.(css|woff2|woff)$/u;
const TYPES: Readonly<Record<string, string>> = {
  js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2", woff: "font/woff", svg: "image/svg+xml", png: "image/png",
};
/** At most this many live grants; the oldest goes first. */
const MAX_GRANTS = 64;
/** ADR-389 stage B: the image formats a grant serves; ADR-488: WebP too. */
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface DesignViewServerOptions {
  /** The built render page: `design-render.html` and its `assets/`. */
  readonly pageRoot: string;
  readonly clock: { now(): number };
  /** A fresh capability; 32 random bytes in base64url by default. */
  readonly token?: () => string;
  /** Settles once the runtime pack holding the page is verified; a rejection makes the page unavailable. */
  readonly ready?: () => Promise<void>;
}

interface Grant {
  readonly document: Buffer;
  readonly expiresAtMs: number;
  /** ADR-389 stage B: the revision's images by reference. */
  readonly images: ReadonlyMap<string, DesignRenderImage>;
  /** ADR-404: an HTML design's pages by screen, the screen served without one named, and its stylesheet. */
  readonly html?: { readonly pages: ReadonlyMap<string, Buffer>; readonly first?: string; readonly stylesheet: Buffer };
}

/** The loopback listener and its grants. It starts on the first grant and stops with `close`. */
export class DesignViewServer implements DesignViewGrantsPort {
  readonly #options: DesignViewServerOptions;
  readonly #grants = new Map<string, Grant>();
  readonly #files = new Map<string, Promise<Buffer | undefined>>();
  #listening: Promise<{ readonly server: Server; readonly origin: string }> | undefined;

  /** Keep the page root, clock and capability source; nothing listens yet. */
  constructor(options: DesignViewServerOptions) {
    this.#options = options;
  }

  /** A URL serving the page for this revision until it expires or is revoked. */
  async grant(input: { readonly view: DesignRenderView; readonly ttlMs: number; readonly images?: ReadonlyMap<string, DesignRenderImage> }): Promise<DesignViewGrant> {
    if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs < 1) throw new Error("DESIGN_VIEW_GRANT_INVALID");
    try { await this.#options.ready?.(); } catch { throw new Error("DESIGN_RENDER_PAGE_UNAVAILABLE"); }
    if (await this.#file("design-render.html") === undefined) throw new Error("DESIGN_RENDER_PAGE_UNAVAILABLE");
    const { origin } = await this.#listen();
    this.#prune();
    while (this.#grants.size >= MAX_GRANTS) this.#grants.delete(this.#grants.keys().next().value!);
    const token = (this.#options.token ?? (() => randomBytes(32).toString("base64url")))();
    if (!TOKEN.test(token)) throw new Error("DESIGN_VIEW_GRANT_INVALID");
    const expiresAtMs = this.#options.clock.now() + input.ttlMs;
    const images = new Map([...(input.images ?? new Map<string, DesignRenderImage>())].filter(([, image]) => IMAGE_TYPES.has(image.mediaType)));
    this.#grants.set(token, { document: Buffer.from(JSON.stringify(input.view)), expiresAtMs, images, ...(input.view.format === "html" ? { html: htmlPages(input.view, images) } : {}) });
    return { url: `${origin}/d/${token}/`, expiresAtMs, revoke: () => { this.#grants.delete(token); } };
  }

  /** Stops listening and ends every grant. */
  async close(): Promise<void> {
    this.#grants.clear();
    const listening = this.#listening;
    this.#listening = undefined;
    if (listening === undefined) return;
    const { server } = await listening;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Starts the listener on an ephemeral loopback port once. */
  #listen(): Promise<{ readonly server: Server; readonly origin: string }> {
    this.#listening ??= new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.#serve(request, response).catch(() => {
          if (!response.headersSent) send(response, 500);
          else response.destroy();
        });
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("DESIGN_VIEW_LISTENER_UNAVAILABLE"));
          return;
        }
        server.unref();
        resolve({ server, origin: `http://127.0.0.1:${address.port}` });
      });
    });
    return this.#listening;
  }

  /** Answers one request: the page, an asset or the revision under a live grant, and nothing else. */
  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "GET" && request.method !== "HEAD") return send(response, 405);
    const { origin } = await this.#listen();
    // A page reached through another host name is refused, so a rebinding name cannot read a grant.
    if (request.headers.host !== origin.slice("http://".length)) return send(response, 421);
    const url = request.url ?? "";
    const at = url.indexOf("?");
    const match = /^\/d\/([^/]+)\/(.*)$/u.exec(at < 0 ? url : url.slice(0, at));
    const query = at < 0 ? "" : url.slice(at + 1);
    if (match === null || !TOKEN.test(match[1]!)) return send(response, 404);
    this.#prune();
    const grant = this.#grants.get(match[1]!);
    if (grant === undefined) return send(response, 404);
    const rest = match[2]!;
    if (grant.html !== undefined) return this.#serveHtml(request, response, grant, grant.html, rest, query);
    if (rest === "") return this.#sendFile(request, response, "design-render.html", "text/html; charset=utf-8");
    if (rest === "document.json") return send(response, 200, "application/json; charset=utf-8", request.method === "HEAD" ? undefined : grant.document);
    if (rest === "image") {
      // Only an image this revision shows, by the reference its Image block names.
      const reference = new URLSearchParams(query).get("ref");
      const image = reference === null ? undefined : grant.images.get(reference);
      if (image === undefined) return send(response, 404);
      return send(response, 200, image.mediaType, request.method === "HEAD" ? undefined : Buffer.from(image.content));
    }
    const asset = ASSET.exec(rest);
    if (asset === null) return send(response, 404);
    return this.#sendFile(request, response, rest, TYPES[asset[1]!]!);
  }

  /**
   * ADR-404: answers within an HTML design's grant: a screen's page (the first without `screen`), its stylesheet, an image it shows
   * or a bundled font, each under the HTML design's policy, and nothing else.
   */
  async #serveHtml(request: IncomingMessage, response: ServerResponse, grant: Grant, html: NonNullable<Grant["html"]>, rest: string, query: string): Promise<void> {
    const head = request.method === "HEAD";
    if (rest === "") {
      const page = html.pages.get(new URLSearchParams(query).get("screen") ?? html.first ?? "");
      if (page === undefined) return send(response, 404, undefined, undefined, HTML_POLICY);
      return send(response, 200, "text/html; charset=utf-8", head ? undefined : page, HTML_POLICY);
    }
    if (rest === "design.css") return send(response, 200, "text/css; charset=utf-8", head ? undefined : html.stylesheet, HTML_POLICY);
    if (rest === "image") {
      const reference = new URLSearchParams(query).get("ref");
      const image = reference === null ? undefined : grant.images.get(reference);
      if (image === undefined) return send(response, 404, undefined, undefined, HTML_POLICY);
      return send(response, 200, image.mediaType, head ? undefined : Buffer.from(image.content), HTML_POLICY);
    }
    const asset = HTML_ASSET.exec(rest);
    if (asset === null) return send(response, 404, undefined, undefined, HTML_POLICY);
    const bytes = await this.#file(rest);
    if (bytes === undefined) return send(response, 404, undefined, undefined, HTML_POLICY);
    return send(response, 200, TYPES[asset[1]!]!, head ? undefined : bytes, HTML_POLICY);
  }

  /** Sends one of the page's files, read once. */
  async #sendFile(request: IncomingMessage, response: ServerResponse, name: string, type: string): Promise<void> {
    const bytes = await this.#file(name);
    if (bytes === undefined) return send(response, 404);
    return send(response, 200, type, request.method === "HEAD" ? undefined : bytes);
  }

  /** One of the page's files, cached; undefined when it is not there. */
  #file(name: string): Promise<Buffer | undefined> {
    let file = this.#files.get(name);
    if (file === undefined) {
      file = readFile(join(this.#options.pageRoot, ...name.split("/"))).catch((error: NodeJS.ErrnoException) => {
        // A missing file may appear after a later build; only what was read is kept.
        this.#files.delete(name);
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      this.#files.set(name, file);
    }
    return file;
  }

  /** Drops expired grants. */
  #prune(): void {
    const now = this.#options.clock.now();
    for (const [token, grant] of this.#grants) if (grant.expiresAtMs <= now) this.#grants.delete(token);
  }
}

/** ADR-404: an HTML design's pages and stylesheet, built once when granted, with links to its screens and the images the grant holds. */
function htmlPages(view: DesignRenderView, images: ReadonlyMap<string, DesignRenderImage>): NonNullable<Grant["html"]> {
  const screens = view.screens ?? [];
  const served = projectDesignHtmlServed({ tokens: view.tokens ?? PROJECT_DESIGN_DEFAULT_TOKENS, ...(view.css === undefined ? {} : { css: view.css }), screens },
    new Set(images.keys()), lucideIconShapes);
  return { pages: new Map([...served.pages].map(([id, page]) => [id, Buffer.from(page)])), ...(screens[0] === undefined ? {} : { first: screens[0].id }),
    stylesheet: Buffer.from(served.stylesheet) };
}

/** Writes a response with the listener's headers, under the render page's policy unless another is named. */
function send(response: ServerResponse, status: number, type?: string, body?: Buffer, policy = PAGE_POLICY): void {
  response.writeHead(status, {
    "Content-Security-Policy": policy,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    ...(type === undefined ? {} : { "Content-Type": type }),
    ...(body === undefined ? {} : { "Content-Length": String(body.byteLength) }),
  });
  response.end(body);
}
