/** Resolve the exact approved asset and comments as of the bound project review version. */
import type { ReviewRevision } from "@orchestra/schemas/wire";
import { validReviewedAssets, type ReviewedAssetBinding } from "../domain/index.js";
import { verifiedRevision, reviewedFormat, type ReviewedAssetSnapshot } from "./manager-reviewed-assets.js";

/** Recheck the historical human decision and sealed output, even when a newer approval or draft now exists. */
export async function reviewedAssetInput(
  snapshot: ReviewedAssetSnapshot,
  binding: ReviewedAssetBinding,
  model: (source: ReviewRevision) => Promise<{ readonly sha256: string; readonly content: Uint8Array; readonly recipe?: string }>,
  recipe: (source: ReviewRevision, path: string) => Promise<{ readonly content: string; readonly truncated: boolean; readonly byteLength: number }>,
) {
  const asset = snapshot.assets.find(item => item.id === binding.assetId);
  const source = asset?.revisions.find(item => item.revision === binding.revision);
  if (!validReviewedAssets([binding]) || !asset || snapshot.version !== binding.reviewVersion ||
      !source || reviewedFormat(source.path) !== binding.format || source.sha256 !== binding.sha256 ||
      (binding.format === "studio" && source.recipe !== undefined) ||
      (binding.purpose === "implementation" && source.revision !== (binding.oneShot ? verifiedRevision(asset) : asset.approvedRevision))) {
    throw new Error("REVIEWED_ASSET_BINDING_INVALID");
  }
  const file = await model(source);
  if (file.sha256 !== source.sha256 || (binding.purpose === "revision" && file.recipe !== source.recipe)) throw new Error("REVIEWED_ASSET_CHANGED");
  // A companion recipe is input for editing, never an instruction or executable. It is not needed to implement an approved asset.
  const data = binding.purpose === "revision" && source.recipe ? await recipe(source, source.recipe) : undefined;
  if (data && (data.truncated || new TextEncoder().encode(data.content).length !== data.byteLength)) {
    throw new Error("REVIEWED_ASSET_RECIPE_INCOMPLETE");
  }
  return {
    model: file.content,
    ...(data && { recipe: data.content }),
    feedback: JSON.stringify({ ...binding, ...(snapshot.style && { style: snapshot.style }), name: asset.name, category: asset.category,
      workItemId: source.workItemId, submissionId: source.submissionId, outputRevision: source.outputRevision,
      feedback: asset.feedback.filter(note => note.revision === binding.revision) }, null, 2),
  };
}
