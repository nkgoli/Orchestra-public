/** Supply a sealed Task input without exposing the store or filesystem to the agent. */
import type { ReviewedAssetBinding } from "../domain/index.js";

/** Validate original Task Output custody and return the approved file, optional editable recipe and feedback snapshot. */
export type ReadReviewedAsset = (projectId: string, binding: ReviewedAssetBinding, batch?: object) => Promise<{
  readonly model: Uint8Array;
  readonly recipe?: string;
  readonly feedback: string;
}>;
