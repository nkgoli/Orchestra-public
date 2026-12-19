/** Shared, provider-independent project review records. File identity always includes sealed Task provenance. */
export type Vec3 = readonly [number, number, number];
export interface ReviewPoint {
  readonly objectId: string;
  readonly position: Vec3;
  readonly camera: Vec3;
  readonly target: Vec3;
  readonly clip?: string;
  readonly time?: number;
  readonly material?: string;
  readonly view?: string;
  readonly light?: "Studio" | "Daylight" | "Sunset";
}
export type ReviewKind = "model3d" | "image" | "audio" | "video" | "studio";
/** Pixel-independent point or offset in seconds on the inspected revision. */
export type ReviewAnchor = { readonly kind: "image"; readonly x: number; readonly y: number }
  | { readonly kind: "time"; readonly seconds: number };
export interface ReviewStyle { readonly visual: string; readonly audio: string }
export type ReviewCategory = "character" | "environment" | "vehicle" | "prop" | "animation" | "illustration" | "sprite" | "sound" | "music" | "voice" | "video" | "studio" | "other";
export declare const REVIEW_CATEGORIES: readonly ReviewCategory[];
export interface ReviewSource {
  readonly workItemId: string;
  readonly submissionId: string;
  readonly outputRevision: string;
  readonly path: string;
}
export interface ReviewCandidate extends ReviewSource {
  readonly title: string;
  readonly thumbnail?: string;
  readonly recipe?: string;
}
export interface ReviewRevision extends ReviewSource {
  /** Digest-checked final Task Output. This is not a human decision. */
  readonly verifiedOutput?: true;
  readonly revision: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly thumbnail?: string;
  readonly recipe?: string;
}
export interface ReviewFeedback {
  readonly revision: number;
  readonly text: string;
  readonly point?: ReviewPoint;
  readonly anchor?: ReviewAnchor;
  readonly createdAt: string;
}
export interface ReviewAsset {
  /** Computed for the current mode and review policy, never part of approval history. */
  readonly oneShotRevision?: number;
  readonly id: string;
  readonly name: string;
  readonly kind: ReviewKind;
  readonly rejectedRevisions?: readonly number[];
  readonly category: ReviewCategory;
  readonly revisions: readonly ReviewRevision[];
  readonly approvedRevision?: number;
  readonly feedback: readonly ReviewFeedback[];
}
export interface ReviewLibrary {
  readonly version: number;
  readonly style?: ReviewStyle;
  readonly assets: readonly ReviewAsset[];
  readonly candidates: readonly ReviewCandidate[];
  /** Delivery links for the library only, independent of the loaded Work history. */
  readonly phaseLinks?: readonly { readonly workItemId: string; readonly stageId: string; readonly planTaskId?: string }[];
  readonly truncated?: boolean;
}
export interface ReviewSelection { readonly assetId: string; readonly revision: number }
export type ReviewAction =
  | { readonly action: "register"; readonly source: ReviewSource; readonly name: string; readonly category: ReviewCategory }
  | { readonly action: "revise"; readonly source: ReviewSource; readonly assetId: string }
  | ({ readonly action: "feedback"; readonly text: string; readonly point?: ReviewPoint; readonly anchor?: ReviewAnchor } & ReviewSelection)
  | { readonly action: "style"; readonly style: ReviewStyle }
  | ({ readonly action: "reject" } & ReviewSelection)
  | { readonly action: "approve"; readonly selections: readonly ReviewSelection[] }
  | ({ readonly action: "restore" } & ReviewSelection);
export type ReviewCommand = ReviewAction & { readonly expectedVersion: number; readonly clientRef: string };

import type { StudioRecipe } from "./studio-recipe.v1.js";
export type { StudioRecipe };
/** Maximum byte size of the pretty-printed source, before decoding. */
export declare const STUDIO_RECIPE_BYTES: number;
/** Restrict review reads to an exact Studio source filename. */
export declare function isStudioRecipePath(path: string): boolean;
/** Look up the corresponding sibling for a known export, preserving the sealed directory. */
export declare function studioRecipeForFile(path: string): string | undefined;
/** Validate complete, bounded UTF-8 Studio inputs before displaying or handing them off. */
export declare function parseStudioRecipe(bytes: Uint8Array): StudioRecipe;
/** Require all declared exports in the same manifest as the recipe. */
export declare function studioFiles(recipe: StudioRecipe): readonly string[];
