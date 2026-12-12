/**
 * ADR-498: the running app's page, drawn once so the human can point at an element in it. The project's Preview page at the path the
 * human has open is drawn by the packaged Chromium at the Preview's width, scripts on and every request to another origin refused, and
 * mapped as a design screen is. It is the page as it loads at that address, not the live state of the human's view. The Preview's
 * session capability goes into the browser's address only, never into the path this returns, so nothing the Agent reads can open it.
 */
import { DEFAULT_ADJUSTABLE_LIMITS, PREVIEW_FOCUS_PATH_CHARACTERS, limitAmount, type AdjustableLimitsPort } from "../domain/index.js";
import type { DeliveryPreviewProjection, DesignScreenRendererPort, PointableElement } from "../ports/index.js";

/** What the human asks for: the Preview pane's size and, optionally, the path its WebView shows. */
export interface PreviewSnapshotRequest {
  readonly width: number;
  readonly height: number;
  /** The WebView's document path, with or without the Preview's capability prefix; the Preview's first page by default. */
  readonly path?: string;
}

/** The drawn page: its path inside the Preview, its picture and the elements a person can point at in it. */
export interface PreviewSnapshot {
  readonly path: string;
  readonly width: number;
  readonly height: number;
  readonly png: Uint8Array;
  readonly elements: readonly PointableElement[];
}

export type PreviewSnapshotErrorCode = "PREVIEW_SNAPSHOT_REQUEST_INVALID" | "PREVIEW_NOT_READY" | "PREVIEW_SNAPSHOT_UNAVAILABLE" | "PREVIEW_SNAPSHOT_FAILED";

/** Typed refusals with the HTTP meaning the route gives them. */
export class PreviewSnapshotError extends Error {
  override readonly name = "PreviewSnapshotError";

  /** Carry the stable reason code. */
  constructor(readonly code: PreviewSnapshotErrorCode,
    readonly statusCode = code === "PREVIEW_SNAPSHOT_REQUEST_INVALID" ? 400 : code === "PREVIEW_NOT_READY" ? 409 : 503) {
    super(code);
  }
}

export interface PreviewSnapshotServiceDependencies {
  /** The project's own Preview as the supervisor observes it; never a Task's (ADR-482). */
  readonly observe: (projectId: string) => Pick<DeliveryPreviewProjection, "state" | "url">;
  readonly renderer: Pick<DesignScreenRendererPort, "unavailable" | "snapshot">;
  readonly limits?: AdjustableLimitsPort;
}

/** A WebView document path: no scheme, host, query or fragment, and no step up a folder. */
const REQUEST_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,511}$/u;

/** Draws the project's running Preview page for pointing. */
export class PreviewSnapshotService {
  readonly #dependencies: PreviewSnapshotServiceDependencies;

  /** Injects the Preview observation, the renderer and the limits. */
  constructor(dependencies: PreviewSnapshotServiceDependencies) {
    this.#dependencies = dependencies;
  }

  /** The page at the requested path inside the ready Preview, drawn at the pane's size and mapped. */
  async snapshot(projectId: string, request: PreviewSnapshotRequest): Promise<PreviewSnapshot> {
    const { width, height, path } = request;
    if (!Number.isSafeInteger(width) || width < 200 || width > 4096 || !Number.isSafeInteger(height) || height < 200 || height > 4096
      || (path !== undefined && (!REQUEST_PATH.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")))) {
      throw new PreviewSnapshotError("PREVIEW_SNAPSHOT_REQUEST_INVALID");
    }
    const preview = this.#dependencies.observe(projectId);
    if (preview.state !== "ready" || preview.url === undefined) throw new PreviewSnapshotError("PREVIEW_NOT_READY");
    const { renderer } = this.#dependencies;
    if (renderer.snapshot === undefined || await renderer.unavailable() !== undefined) throw new PreviewSnapshotError("PREVIEW_SNAPSHOT_UNAVAILABLE");
    const base = new URL(preview.url);
    const target = new URL(relativeTo(base, path ?? base.pathname), base);
    if (target.origin !== base.origin) throw new PreviewSnapshotError("PREVIEW_SNAPSHOT_REQUEST_INVALID");
    const limits = this.#dependencies.limits ?? DEFAULT_ADJUSTABLE_LIMITS;
    let drawn;
    try {
      drawn = await renderer.snapshot({ url: target.href, width, height, timeoutMs: limitAmount(limits, "designRenderSeconds"),
        maxBytes: limitAmount(limits, "designImageMegabytes") });
    } catch (error) {
      throw new PreviewSnapshotError(error instanceof Error && error.message === "DESIGN_RENDER_UNAVAILABLE" ? "PREVIEW_SNAPSHOT_UNAVAILABLE" : "PREVIEW_SNAPSHOT_FAILED");
    }
    if (drawn === undefined) throw new PreviewSnapshotError("PREVIEW_SNAPSHOT_FAILED");
    return { path: shownPath(base, drawn.path), width: drawn.width, height: drawn.height, png: drawn.png, elements: drawn.elements };
  }
}

/** A path relative to the Preview's capability folder: the WebView's path with that folder taken off, or the path without its leading slash. */
function relativeTo(base: URL, path: string): string {
  return path.startsWith(base.pathname) ? path.slice(base.pathname.length) : path.replace(/^\/+/u, "");
}

/** The drawn page's path as the human and the Agent read it: inside the Preview, without its capability, within the focus's bound. */
function shownPath(base: URL, drawnPath: string): string {
  const shown = drawnPath.startsWith(base.pathname) ? `/${drawnPath.slice(base.pathname.length)}` : drawnPath;
  const capability = base.pathname.split("/").filter((segment) => segment.length > 0).at(-1) ?? "";
  return shown.length > PREVIEW_FOCUS_PATH_CHARACTERS || (capability.length > 0 && shown.includes(capability)) || shown.startsWith("//") ? "/" : shown;
}
