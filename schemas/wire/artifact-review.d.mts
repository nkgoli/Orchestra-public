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
export type ReviewCategory = "character" | "environment" | "vehicle" | "prop" | "animation" | "other";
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
  readonly createdAt: string;
}
export interface ReviewAsset {
  readonly id: string;
  readonly name: string;
  readonly kind: "model3d";
  readonly category: ReviewCategory;
  readonly revisions: readonly ReviewRevision[];
  readonly approvedRevision?: number;
  readonly feedback: readonly ReviewFeedback[];
}
export interface ReviewLibrary {
  readonly version: number;
  readonly assets: readonly ReviewAsset[];
  readonly candidates: readonly ReviewCandidate[];
  readonly truncated?: boolean;
}
export interface ReviewSelection { readonly assetId: string; readonly revision: number }
export type ReviewAction =
  | { readonly action: "register"; readonly source: ReviewSource; readonly name: string; readonly category: ReviewCategory }
  | { readonly action: "revise"; readonly source: ReviewSource; readonly assetId: string }
  | ({ readonly action: "feedback"; readonly text: string; readonly point?: ReviewPoint } & ReviewSelection)
  | { readonly action: "approve"; readonly selections: readonly ReviewSelection[] }
  | ({ readonly action: "restore" } & ReviewSelection);
export type ReviewCommand = ReviewAction & { readonly expectedVersion: number; readonly clientRef: string };
