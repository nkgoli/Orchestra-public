/** Match explicit Manager asset selections to project-local immutable review records, never to a title or a moving Output head. */
import type { ReviewAsset, ReviewLibrary } from "@orchestra/schemas/wire";
import type { projectWorkPlan } from "./work-plan-projection.js";
import { MAX_REVIEWED_INPUTS, reviewedMediaFormats, reviewedProjectPath, validReviewedAssets, type ProjectPlanState, type TaskGitContract, type ReviewedAssetBinding } from "../domain/index.js";
import { reviewKind } from "./artifact-review-ledger.js";
import { managerToolFailure, managerToolObject } from "./manager-mcp-commands.js";

export type ReviewedAssetSnapshot = Pick<ReviewLibrary, "version" | "assets" | "style"> & {
  /** Persisted journey selection, attached only to the internal Manager projection. */
  readonly mode?: "oneShot" | "guided" | undefined;
};
type Assignment = { readonly artifactPolicy?: string; readonly action: string; readonly kind: string; readonly remoteExecution?: unknown; readonly git?: TaskGitContract };

/** Private use is never an approval. Keep the existing human choice through subsequent drafts. */
export function verifiedRevision(asset: ReviewAsset): number | undefined {
  const latest = asset.revisions.at(-1);
  if (!latest?.verifiedOutput || asset.kind === "studio" || asset.approvedRevision !== undefined ||
      asset.rejectedRevisions?.length || asset.feedback.length) return undefined;
  return latest.revision;
}

// Legacy plans carry asset decisions as prose. These checks can only withhold convenience, never grant approval.
const assetTerms = /\b(?:assets?|artwork|media|models?|materials?|textures?|sounds?|music|audio|images?|videos?|sprites?|illustrations?|revisions?)\b/iu;
const decisionTerms = /\b(?:unapproved|approv\w*|review\w*|confirm\w*|accept\w*|consent|sign[ -]?off|permission|hold|wait|ask (?:me )?before)\b/iu;

// Review also names the private viewer. Disregard an invitation for feedback
// only when there is no prerequisite, and still check the rest of the rule.
const feedbackViewer = /\b(?:use|open|offer|provide|show|in|via|through) (?:the )?(?:private )?review(?: panel| view| screen)? (?:for|to (?:collect|gather|get|leave|give|share|provide)) (?:optional )?feedback\b/giu;
// A privacy-only sentence can name the review alongside the playable build.
// Match the entire sentence so "wait for review" and mixed restrictions still hold.
function reviewPrivacy(part: string): boolean {
  const subjects = /^keep (.+) private$/iu.exec(part)?.[1];
  return !!subjects && subjects.split(/ and /iu).every(subject =>
    /^(?:the )?(?:review|(?:playable )?(?:build|preview|game|demo))$/iu.test(subject));
}
const optionalReview = /\b(?:optional|non[- ]blocking|available for(?: private)?) review\b/giu;
const reviewPrerequisite = /\b(?:before|until|unless|without|first|prior to|only after|must|mandatory|prerequisite|pending|await|(?:not |non[- ]?)optional|requir\w*)\b/iu;

// A plan entry can combine asset instructions with restrictions on other operations.
// Exclude only complete clauses whose entire list is known. A mixed list or a
// separate "Wait for my permission" must still count as a possible asset hold.
const projectOperations = new Set([
  "push", "pushing", "remote push", "publish", "publishing", "publication", "deploy", "deployment", "public deployment", "release",
  "charge", "charges", "spend", "spending", "spend money", "spending money", "permission changes", "change permissions",
  "changing permissions", "destructive actions", "take destructive actions", "taking destructive actions",
]);

function onlyProjectOperations(text: string): boolean {
  // A request to ask before changing tools or obtaining new permissions
  // concerns those operations alone. A mixed list must still hold the assets.
  const ask = /^ask (?:me )?before (.+)$/iu.exec(text)?.[1];
  if (ask) {
    return ask.split(/, *(?:(?:and|or) )?| (?:and|or) /iu).every(action =>
      projectOperations.has(action.toLowerCase()) ||
      /^(?:a tool substitution|(?:changing|switching) tools|an action that (?:needs|requires) new permission)$/iu.test(action));
  }
  const actions = text.replace(/^(?:no|never|do not|don['’]t) /iu, "")
    .replace(/ (?:requires?|needs?|without) (?:my |human |explicit )?(?:approval|permission|consent)$/iu, "");
  return actions.split(/, *(?:(?:and|or) )?| (?:and|or) /iu).every(action => projectOperations.has(action.toLowerCase()));
}

/** Interpret each legacy rule consistently for private use and the review shortcut.
 * Only an unambiguous waiver removes a hold. "Do not use unapproved assets" and
 * "Do not skip asset approval" are restrictions, even though both contain "not".
 */
function requiresAssetReview(rule: string): boolean {
  if (!assetTerms.test(rule)) return false;
  // In an Output file list, "review images" can name exported files. Keep
  // imperative reviews, prerequisites and every separate approval clause.
  const files = reviewPrerequisite.test(rule) ? rule : rule.replace(
    /((?:^|[.!?;\n])\s*(?:keep|save|store|retain|include|deliver) (?:(?:[\w, -]|\.(?=\w)){0,120}\b(?:exports|sources|renders|recipes|files),? and )?)review (images|sheets)(?= (?:in|under|to) (?:the )?(?:project )?output(?: folder)?(?:[.!?;\n]|$))/giu,
    "$1$2",
  );
  const parts = files.split(/[.!?;\n]/u).map(part => part.trim().replace(/\s+/gu, " "))
    .filter(part => !onlyProjectOperations(part) && !reviewPrivacy(part));
  const prerequisite = parts.some(part => reviewPrerequisite.test(part));
  return parts.some(text => {
    const part = prerequisite ? text : text.replace(feedbackViewer, "").replace(optionalReview, "");
    // "No permission changes" can also sit beside a licensing rule. Keep other
    // uses of permission, including conditions like "until my permission changes".
    if (!decisionTerms.test(part.replace(/\bno permission changes\b/giu, ""))) return false;
    // A separate instruction like "Wait for my approval" still refers to these assets.
    if (!assetTerms.test(part)) return true;
    const clause = part.replace(assetTerms, "asset")
      .replace(/\b(?:human |manual |explicit )?(?:approvals?|reviews?|sign[ -]?off)\b/iu, "approval");
    return !/^no asset approval (?:is )?(?:needed|required|necessary)$/iu.test(clause) &&
      !/^(?:do not|don['’]t) require asset approval$/iu.test(clause) &&
      !/^asset approval (?:is )?(?:optional|waived|unnecessary|not (?:needed|required|necessary))$/iu.test(clause);
  });
}

type ReviewPlan = Pick<ProjectPlanState, "guardrails"> & Partial<Pick<ProjectPlanState, "decisions" | "stages">>;

// A gate controls completion of its own phase. A final playable review must not
// withhold the inputs needed to build it, even when that phase becomes active.
function stageHoldsAssets(stage: ProjectPlanState["stages"][number]): boolean {
  if (stage.completion) return false;
  if (stage.tasks.some(task => task.owner === "you" && !task.done && assetTerms.test(task.title + " " + task.doneWhen))) return true;
  if (!stage.explicitReview) return false;
  // A partial record cannot establish the scope of an explicit approval.
  if (!stage.title || !stage.doneWhen) return true;
  // An asset title supplies the subject for rules like "Wait for my approval".
  // A final build review must not turn an unrelated model check into a hold.
  const context = assetTerms.test(stage.title) ? stage.title + ". " : "";
  return requiresAssetReview(stage.title) ||
    [stage.goal, ...stage.doneWhen].some(rule => requiresAssetReview(context + rule)) ||
    stage.tasks.some(task => task.owner === "team" && requiresAssetReview(context + task.title + " " + task.doneWhen));
}

function hasAssetRestriction(plan: ReviewPlan): boolean {
  return plan.guardrails.some(requiresAssetReview) ||
    // Receipt prefixes describe past decisions. The title can still contain an asset restriction.
    plan.decisions?.some(d => d.by === "human" && !d.byDefault &&
      requiresAssetReview(d.text.replace(/^(?:Approved Phase \d+|Accepted the change):\s+/u, ""))) ||
    !!plan.stages?.some(stageHoldsAssets);
}

/**
 * Older plans recorded approval requirements in prose. Surface a review shortcut only
 * when unfinished work also calls for those assets. This hint never grants authority,
 * creates a timed human wait, or prevents the Manager from starting independent work.
 */
export function planNeedsAssetReview(plan: NonNullable<ReturnType<typeof projectWorkPlan>>,
  source?: ReviewPlan): boolean {
  if (!plan.accepted || plan.waitingOnYou.length) return false;
  // The work view shows just ten recent decisions. An earlier human restriction still applies.
  if (!hasAssetRestriction(source ?? plan)) return false;
  return plan.phases.some(phase => phase.status === "active" && phase.nodes.some(node => {
    if (node.owner === "you" || node.execution?.state !== "notStarted") return false;
    const text = node.title + " " + node.doneWhen;
    return assetTerms.test(text) || (/\bapproved\b/iu.test(text) &&
      /\b(?:bind|integrate|install|import|incorporate|attach)\b/iu.test(node.title));
  }));
}

/** Count reviewable first approvals, excluding replacements, rejected drafts and Studio recipes. */
export function pendingAssetCount(snapshot: ReviewedAssetSnapshot): number {
  return snapshot.assets.filter(asset => {
    const latest = asset.revisions.at(-1);
    return latest && asset.kind !== "studio" && asset.approvedRevision === undefined &&
      asset.oneShotRevision === undefined && !asset.rejectedRevisions?.includes(latest.revision);
  }).length;
}

/** Both the Manager and desktop see the same effective, revocable permission for local use. */
export function availableReviewAssets<T extends ReviewedAssetSnapshot>(snapshot: T, mode: string | undefined, plan?: ProjectPlanState): T {
  const automatic = mode === "oneShot" && (!plan || !hasAssetRestriction(plan));
  return { ...snapshot, assets: snapshot.assets.map(({ oneShotRevision: _old, ...asset }) => {
    const revision = automatic && verifiedRevision(asset);
    return revision ? { ...asset, oneShotRevision: revision } : asset;
  }) };
}

function canInstall(task: Assignment): boolean {
  return task.action === "work" && task.artifactPolicy === "workspaceChanges" && task.remoteExecution === undefined &&
    task.git?.operation === "work" && task.git.targetRef === undefined && task.git.historyPolicy !== "rewrite";
}

/** Choose the contract before pinning. A standalone Output that can already carry
 * the requested approved inputs stays Output. Never infer permission from the brief. */
export function assetAssignment<T extends Assignment>(snapshot: ReviewedAssetSnapshot, task: T, args: Record<string, unknown>) {
  const selection = args.reviewedAssets;
  if (snapshot.mode !== "oneShot" || task.kind !== "implementation" || task.artifactPolicy !== "projectOutput" ||
      args.publishToProject || args.remoteExecution !== undefined || !Array.isArray(selection) ||
      !selection.length || selection.length > 64) return task;
  const workspace = { ...task, artifactPolicy: "workspaceChanges" as const };
  if (!canInstall(workspace)) return task;

  // The projection only grants oneShotRevision to an unapproved draft. A fully
  // approved set can also require the checkout when it exceeds the input limit.
  let needsCheckout = selection.length > MAX_REVIEWED_INPUTS;
  for (const raw of selection) {
    const entry = managerToolObject(raw);
    const asset = snapshot.assets.find(item => item.id === entry.assetId);
    if (!asset || asset.kind === "studio" || (entry.purpose !== undefined && entry.purpose !== "implementation")) return task;
    // Let pinReviewedAssets identify any held or stale revision in a mixed selection.
    if (asset.oneShotRevision !== undefined && asset.oneShotRevision === entry.revision) needsCheckout = true;
  }
  return needsCheckout ? workspace : task;
}

/** Only an explicitly named producer can supply implicit files. A Manager's narrower selection wins. */
export function dependencyAssets(snapshot: ReviewedAssetSnapshot, task: Assignment & { readonly taskDependencyWorkItemIds?: readonly string[] }) {
  const ids = new Set(task.taskDependencyWorkItemIds);
  if (!ids.size || !canInstall(task) || task.kind !== "implementation") return [];
  return snapshot.assets.flatMap(asset => {
    const revision = asset.approvedRevision ?? asset.oneShotRevision;
    const source = asset.revisions.find(item => item.revision === revision);
    return source && asset.kind !== "studio" && ids.has(source.workItemId)
      ? [{ assetId: asset.id, revision: source.revision }] : [];
  });
}

const unavailable = () => managerToolFailure("MANAGER_TOOL_ASSET_NOT_FOUND", 404,
  "Read review_assets for the current project. Name an exact assetId and revision in this project.");
const invalid = () => managerToolFailure("MANAGER_TOOL_ASSET_SELECTION_INVALID", 400,
  "Use up to 64 distinct review_assets entries for project files or 16 for other local assignments. Editing an existing draft requires a design Task with projectOutput and purpose revision. Nothing was filed.");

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
  if (!Array.isArray(selection) || !selection.length || selection.length > 64 || assignment.action !== "work" ||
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
    const format = reviewedFormat(revision.path);
    const projectPath = purpose === "implementation" && canInstall(assignment) && !args.publishToProject
      ? reviewedProjectPath({ ...revision, ...(format && { format }) }) : undefined;
    const oneShot = purpose === "implementation" && asset.approvedRevision !== revision.revision;
    const eligible = oneShot && asset.oneShotRevision === revision.revision && verifiedRevision(asset) === revision.revision;
    if (eligible && !projectPath) {
      throw managerToolFailure("MANAGER_TOOL_ASSET_SELECTION_INVALID", 400,
        "This revision is available for private use. For local integration use an implementation Task with workspaceChanges in the project checkout, without publication or history rewriting. Keep publication separate. No Tasks were filed.");
    }
    // A newer verified export can arrive between review_assets and filing. Refuse stale
    // bytes and let the Manager reselect explicitly without inventing an approval gate.
    if (oneShot && asset.oneShotRevision !== undefined && asset.oneShotRevision > revision.revision &&
        verifiedRevision(asset) === asset.oneShotRevision) {
      throw managerToolFailure("MANAGER_TOOL_ASSET_SELECTION_INVALID", 409,
        "The private revision has changed. No Tasks were filed. Read review_assets again and use the current oneShotRevision with a new requestId if it still meets the brief. Never silently replace a requested version.");
    }
    if (oneShot && !eligible) {
      throw managerToolFailure("MANAGER_TOOL_ASSET_APPROVAL_REQUIRED", 409,
        `Asset ${asset.id} v${revision.revision} is not approved for implementation. No Tasks were filed. Show the human the asset in Design. Wait for approval, then read review_assets and file with a new requestId. File independent work separately. Never substitute a draft.`);
    }
    return { ...(projectPath && { projectPath }), ...(oneShot && { oneShot: true as const }), assetId: asset.id, revision: revision.revision, ...(format && { format }), sha256: revision.sha256, purpose,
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
      ...(asset.oneShotRevision && { oneShotRevision: asset.oneShotRevision }),
      latestRevision: asset.revisions.at(-1)?.revision, approvedRevision: asset.approvedRevision ?? null,
    })), guidance: "Select only the needed files via reviewedAssets. For integration use a local implementation Task with workspaceChanges. Use approvedRevision or, for private local implementation, use oneShotRevision without waiting for approval. This does not approve or publish the files. Orchestra installs them in assets/ for the owner to commit. Other revisions need review in Assets. Never ask for ZIPs or re-uploads of saved Output." };
  }
  const asset = snapshot.assets.find(item => item.id === args.assetId);
  const revision = args.revision === undefined ? asset?.revisions.at(-1) : asset?.revisions.find(item => item.revision === args.revision);
  if (!asset || !revision) throw unavailable();
  return { ...(snapshot.style && { style: snapshot.style }), assetId: asset.id, name: asset.name, kind: asset.kind, category: asset.category, revision: revision.revision,
    ...(asset.oneShotRevision && { oneShotRevision: asset.oneShotRevision }),
    approvedRevision: asset.approvedRevision ?? null, approved: revision.revision === asset.approvedRevision,
    ...(asset.rejectedRevisions?.includes(revision.revision) && { rejected: true }),
    editableRecipe: asset.kind === "studio" || !!revision.recipe, sha256: revision.sha256, workItemId: revision.workItemId,
    feedback: asset.feedback.filter(note => note.revision === revision.revision) };
}
