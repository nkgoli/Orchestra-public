/**
 * ADR-366: rendered design screens. A loopback listener serves the render page under capability
 * URLs bound to one design revision; the service draws each screen with the packaged Chromium and
 * keeps the images; agents open the same page in their own browser. ADR-389 stage B: a grant also
 * carries the images that revision shows, read from the project before the grant, and serves only
 * those.
 */
import type { ProjectDesignHtmlTokens } from "../domain/index.js";

/**
 * A design revision as the render page reads it: the design view the human's design read returns, sent whole. ADR-404: an HTML
 * design also names its format, tokens, stylesheet and screens' markup, which the listener serves as pages of their own.
 */
export interface DesignRenderView {
  readonly name: string;
  readonly revision: number;
  readonly format?: "html";
  readonly tokens?: ProjectDesignHtmlTokens;
  readonly css?: string;
  readonly screens?: readonly { readonly id: string; readonly title: string; readonly html?: string }[];
}

/** A capability URL for the render page, bound to one design revision, that expires. */
export interface DesignViewGrant {
  /** The page's URL; a screen's id goes in its `screen` query. */
  readonly url: string;
  readonly expiresAtMs: number;
  /** Ends the grant at once. */
  revoke(): void;
}

/** ADR-389 stage B: one image a design revision shows, as its Image blocks name it, with its bytes. */
export interface DesignRenderImage {
  readonly content: Uint8Array;
  readonly mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
}

/** Serves the render page on its own loopback listener, apart from the API (ADR-366 decision 2). */
export interface DesignViewGrantsPort {
  /** ADR-389 stage B: `images` are the revision's images by the reference its Image blocks name; the grant serves no others. */
  grant(input: { readonly view: DesignRenderView; readonly ttlMs: number; readonly images?: ReadonlyMap<string, DesignRenderImage> }): Promise<DesignViewGrant>;
}

/** One screen to draw: its id and the width its device draws at; ADR-404: an HTML screen also its device's height, which it fills at least. */
export interface DesignRenderShot {
  readonly screenId: string;
  readonly width: number;
  readonly height?: number;
}

/** Draws a design revision's screens as PNGs with the packaged Chromium (ADR-366 decision 3). */
export interface DesignScreenRendererPort {
  /** Why screens cannot be drawn here, such as a missing browser runtime; undefined when they can. */
  unavailable(): Promise<string | undefined>;
  /** Draws each shot of one revision; a screen that could not be drawn is left out of the result. */
  render(input: {
    readonly view: DesignRenderView;
    readonly shots: readonly DesignRenderShot[];
    readonly timeoutMs: number;
    readonly maxBytes: number;
    /** ADR-389 stage B: the images the revision shows, for its grant. */
    readonly images?: ReadonlyMap<string, DesignRenderImage>;
  }): Promise<ReadonlyMap<string, Uint8Array>>;
}

/** Rendered screens per project, under keys the service builds from the design, revision, screen and renderer version. */
export interface ProjectDesignImageStorePort {
  /** The image kept under this key, or undefined. */
  read(projectId: string, key: string): Promise<Uint8Array | undefined>;
  /** Keeps one image under this key, replacing nothing that is already there. */
  keep(projectId: string, key: string, bytes: Uint8Array): Promise<void>;
  /** Removes the project's images as part of explicit project deletion. */
  deleteProject(projectId: string): Promise<void>;
}

/** Whether these bytes start like a PNG. */
export function isPngImage(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.length > signature.length && signature.every((value, index) => bytes[index] === value);
}
