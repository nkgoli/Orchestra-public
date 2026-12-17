/** Immutable creative assets. The Manager picks asset revisions. Only the review ledger supplies their digests. */
export const reviewedMediaFormats = ["png", "jpg", "jpeg", "wav", "ogg", "mp4", "studio"] as const;
export interface ReviewedAssetBinding {
  /** Absent for the original GLB contract, preserving existing Task inputs on retry. */
  readonly format?: typeof reviewedMediaFormats[number];
  readonly assetId: string;
  readonly revision: number;
  readonly purpose: "implementation" | "revision";
  readonly sha256: string;
  /** Ledger revision at delegation, keeping retries independent of comments on later drafts. */
  readonly reviewVersion: number;
  /** Only local implementation Tasks install content-addressed project files. */
  readonly projectPath?: string;
  readonly oneShot?: true;
}

/** Never use a submitted filename as a project path. Studio recipes stay private. */
export function reviewedProjectPath(binding: Pick<ReviewedAssetBinding, "format" | "sha256">): string | undefined {
  const ext = binding.format ?? "glb";
  if (!/^[a-f0-9]{64}$/u.test(binding.sha256) || ext === "studio" ||
      (binding.format !== undefined && !reviewedMediaFormats.includes(binding.format))) return undefined;
  const folder = ext === "glb" ? "models" : ext === "mp4" ? "video" :
    (ext === "wav" || ext === "ogg") ? "audio" : "textures";
  return `assets/${folder}/${binding.sha256}.${ext}`;
}

/** Maximum number of inputs on a Task that does not install every file in the checkout. */
export const MAX_REVIEWED_INPUTS = 16;

/** Verify stored pins before deriving any local file names or executing a restored Task. */
export function validReviewedAssets(value: unknown): value is readonly ReviewedAssetBinding[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 64 &&
    (value.length <= MAX_REVIEWED_INPUTS || value.every(item => typeof item?.projectPath === "string")) &&
    value.every(item => item !== null && typeof item === "object" &&
      (item.format === undefined || reviewedMediaFormats.includes(item.format)) &&
      typeof item.assetId === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(item.assetId) &&
      Number.isSafeInteger(item.revision) && item.revision > 0 &&
      Number.isSafeInteger(item.reviewVersion) && item.reviewVersion > 0 &&
      typeof item.sha256 === "string" && /^[a-f0-9]{64}$/u.test(item.sha256) &&
      (item.projectPath === undefined || (item.purpose === "implementation" && item.projectPath === reviewedProjectPath(item))) &&
      (item.oneShot === undefined || (item.oneShot === true && item.projectPath !== undefined)) &&
      (item.purpose === "implementation" || item.purpose === "revision")) &&
    new Set(value.map(item => item.assetId)).size === value.length;
}
