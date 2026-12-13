/** Match explicit Manager asset selections to project-local immutable review records, never to a title or a moving Output head. */
import type { ReviewLibrary } from "@orchestra/schemas/wire";
import { reviewedMediaFormats, validReviewedAssets, type ReviewedAssetBinding } from "../domain/index.js";
import { reviewKind } from "./artifact-review-ledger.js";
import { managerToolFailure, managerToolObject } from "./manager-mcp-commands.js";

export type ReviewedAssetSnapshot = Pick<ReviewLibrary, "version" | "assets" | "style">;
type Assignment = { readonly artifactPolicy?: string; readonly action: string; readonly kind: string; readonly remoteExecution?: unknown };

const unavailable = () => managerToolFailure("MANAGER_TOOL_ASSET_NOT_FOUND", 404,
  "Read review_assets for the current project. Name an exact assetId and revision in this project.");
const invalid = () => managerToolFailure("MANAGER_TOOL_ASSET_SELECTION_INVALID", 400,
  "Use one to sixteen distinct review_assets entries per local assignment. Editing an existing draft requires a design Task with projectOutput and purpose revision. Nothing was filed.");

/** Use the sealed path only to select a known file format. Never copy a path from an agent into the workspace. */
export function reviewedFormat(path: string): ReviewedAssetBinding["format"] {
  if (reviewKind(path) === "studio") return "studio";
  const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (extension === "glb") return undefined;
  const format = reviewedMediaFormats.find(candidate => candidate !== "studio" && candidate === extension);
  if (!format) throw invalid();
  return format;
}

/** Parse the explicit Manager selection once, on a new delegation. Do not trust supplied digests or approval flags. */
export function pinReviewedAssets(snapshot: ReviewedAssetSnapshot, assignment: Assignment, args: Record<string, unknown>): ReviewedAssetBinding[] {
  const selection = args.reviewedAssets;
  if (!Array.isArray(selection) || !selection.length || selection.length > 16 || assignment.action !== "work" ||
      assignment.remoteExecution !== undefined || args.remoteExecution !== undefined ||
      !["projectOutput", "workspaceChanges"].includes(assignment.artifactPolicy ?? "")) throw invalid();
  const bindings = selection.map(raw => {
    const entry = managerToolObject(raw);
    const purpose = entry.purpose === undefined ? "implementation" : entry.purpose;
    if (!Number.isSafeInteger(entry.revision) || typeof entry.assetId !== "string" ||
        Object.keys(entry).some(k => !["assetId", "revision", "purpose"].includes(k)) ||
        (purpose !== "implementation" && purpose !== "revision") || (purpose === "revision" &&
        (assignment.kind !== "design" || assignment.artifactPolicy !== "projectOutput" || args.publishToProject))) throw invalid();
    const asset = snapshot.assets.find(item => item.id === entry.assetId);
    const revision = asset?.revisions.find(item => item.revision === entry.revision);
    if (!asset || !revision) throw unavailable();
    if (purpose === "implementation" && asset.approvedRevision !== revision.revision) {
      throw managerToolFailure("MANAGER_TOOL_ASSET_APPROVAL_REQUIRED", 409,
        `Asset ${asset.id} v${revision.revision} is not approved for implementation. No Tasks were filed. Show the human the asset in Design. Wait for approval, then read review_assets and file with a new requestId. File independent work separately. Never substitute a draft.`);
    }
    const format = reviewedFormat(revision.path);
    return { assetId: asset.id, revision: revision.revision, ...(format && { format }), sha256: revision.sha256, purpose,
      reviewVersion: snapshot.version } satisfies ReviewedAssetBinding;
  });
  if (!validReviewedAssets(bindings)) throw invalid();
  return bindings;
}

/** List only asset identities and approval state. Resolve exact feedback, camera and mesh coordinates on demand. */
export function reviewedAssetDetails(snapshot: ReviewedAssetSnapshot, args: Record<string, unknown>) {
  if (args.assetId === undefined) {
    if (args.revision !== undefined) throw invalid();
    return { version: snapshot.version, ...(snapshot.style && { style: snapshot.style }), assets: snapshot.assets.map(asset => ({
      assetId: asset.id, name: asset.name, category: asset.category, kind: asset.kind,
      ...(asset.rejectedRevisions?.length && { rejectedRevisions: asset.rejectedRevisions }),
      latestRevision: asset.revisions.at(-1)?.revision, approvedRevision: asset.approvedRevision ?? null,
    })), guidance: "Only approvedRevision may be bound for implementation. A newer draft never replaces it. Read a named revision for human feedback. Use reviewedAssets on delegate_work." };
  }
  const asset = snapshot.assets.find(item => item.id === args.assetId);
  const revision = args.revision === undefined ? asset?.revisions.at(-1) : asset?.revisions.find(item => item.revision === args.revision);
  if (!asset || !revision) throw unavailable();
  return { ...(snapshot.style && { style: snapshot.style }), assetId: asset.id, name: asset.name, kind: asset.kind, category: asset.category, revision: revision.revision,
    approvedRevision: asset.approvedRevision ?? null, approved: revision.revision === asset.approvedRevision,
    ...(asset.rejectedRevisions?.includes(revision.revision) && { rejected: true }),
    editableRecipe: asset.kind === "studio" || !!revision.recipe, sha256: revision.sha256, workItemId: revision.workItemId,
    feedback: asset.feedback.filter(note => note.revision === revision.revision) };
}
