/** A single revision's decisions, notes and saved viewpoints. Only an explicit human action can approve or request work. */
import { useEffect, useState } from "react";
import { reviewFormat } from "../client/artifact-review.js";
import type { ReviewAction, ReviewAnchor, ReviewAsset, ReviewCandidate, ReviewCategory, ReviewLibrary, ReviewPoint,
  ReviewRevision, ReviewSelection, ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { REVIEW_CATEGORIES } from "@orchestra/schemas/wire/artifact-review";

export const categories: Record<ReviewCategory, string> = { character: "Characters", environment: "Environments",
  vehicle: "Vehicles", prop: "Props", animation: "Animations", illustration: "Illustrations",
  sprite: "Sprites", sound: "Sound effects", music: "Music", voice: "Voice", video: "Videos", studio: "Studio recipes", other: "Other" };

export type Message = {
  text: string; image?: Blob; attachmentId?: string;
  storyboard?: { identity: string; label: string };
};
export type SaveReview = (action: ReviewAction, message?: Message) => Promise<ReviewLibrary | undefined>;
export type ReviewDraft = { note: string; frame?: string; point?: ReviewPoint; anchor?: ReviewAnchor; image?: Blob; share?: boolean };

/** The submission fields alone identify one sealed file, regardless of library metadata. */
export function reviewSource({ workItemId, submissionId, outputRevision, path }: ReviewSource): ReviewSource {
  return { workItemId, submissionId, outputRevision, path };
}

/** The service names the exact local version. Never infer availability from an Output file or the newest draft. */
export function oneShotVersion(asset: ReviewAsset): ReviewRevision | undefined {
  const revision = asset.oneShotRevision;
  if (revision === undefined || asset.approvedRevision !== undefined || asset.rejectedRevisions?.includes(revision)) return undefined;
  return asset.revisions.find(candidate => candidate.revision === revision);
}

/** The collaboration route bounds message content in UTF-16 code units. */
export const APPROVAL_MESSAGE_LIMIT = 64 * 1024;

/** Pin selections from visible revision numbers, including when approving several different assets at once. */
export function approvalMessage(assets: readonly ReviewAsset[], selections: readonly ReviewSelection[]): Message {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const describe = (includeNames: boolean) => "I approved " + selections.map(({ assetId, revision }) => {
    const asset = byId.get(assetId)!;
    const name = asset.kind === "studio" ? "Studio recipe " + JSON.stringify(asset.name) : asset.name;
    return (includeNames ? name + " " : "") + "v" + revision + " (" + assetId + ")";
  }).join(", ") + " for this project. Use these exact reviewed versions in the work already requested. " +
    "Check review_assets for the approved revisions and bind them with reviewedAssets on dependent Tasks. Keep any other holds in place.";
  // Preserve every ID and revision even when the names would exceed the Chat limit.
  const text = describe(true);
  return { text: text.length <= APPROVAL_MESSAGE_LIMIT ? text : describe(false) };
}

/** Display saved media positions in seconds or as percentages measured from the top left. */
export function anchorLabel(anchor: ReviewAnchor) {
  return anchor.kind === "time" ? anchor.seconds.toFixed(2) + "s" :
    Math.round(anchor.x * 100) + "% across, " + Math.round(anchor.y * 100) + "% down";
}

/** Treat asset labels and provider-authored node names as quoted data in the human's review request. */
export function revisionMessage(asset: ReviewAsset, revision: number, draft: ReviewDraft): Message {
  const selected = draft.point ? " · " + JSON.stringify(draft.point.objectId) :
    draft.anchor ? " · " + (draft.frame ?? anchorLabel(draft.anchor)) : "";
  return { text: "Please revise " + JSON.stringify(asset.name) + " v" + revision + selected + ". " +
    (asset.approvedRevision ? "Keep the approved asset unchanged. " : "Keep the source version unchanged. ") +
    "Use the saved feedback and source for asset " + asset.id +
    " (reviewedAssets with purpose revision) and return a new version for review.\n\n" + draft.note.trim(),
    ...(draft.share && draft.image ? { image: draft.image } : {}) };
}

function NoteImage({ image }: { image: Blob }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const value = URL.createObjectURL(image);
    setUrl(value);
    return () => URL.revokeObjectURL(value);
  }, [image]);
  return url ? <img className="ar-snapshot" alt="View selected for feedback" src={url} /> : null;
}

/** Let the human decide which deliverables are versions of the same asset. Never infer a replacement from a filename. */
export function RegisterAsset({ candidate, assets, save, open, studioTitle }: {
  studioTitle?: string;
  candidate: ReviewCandidate; assets: readonly ReviewAsset[]; save: SaveReview; open: (selection: ReviewSelection) => void;
}) {
  const kind = reviewFormat(candidate.path)!.kind;
  const matching = assets.filter(asset => asset.kind === kind);
  const basename = candidate.path.split("/").at(-1)?.replace(/\.[^.]+$/u, "") ?? "";
  const [name, setName] = useState((studioTitle || (/^(?:asset|model|scene|art|audio|video)$/iu.test(basename) ? candidate.title : basename)).replace(/\s+/gu, " ").trim().slice(0, 80));
  const [category, setCategory] = useState<ReviewCategory>(kind === "studio" ? "studio" : kind === "audio" ? "sound" : kind === "image" ? "illustration" : kind === "video" ? "video" : "prop");
  const [existing, setExisting] = useState("");
  const duplicate = !existing && assets.some(asset => asset.name.toLowerCase() === name.trim().toLowerCase());
  const submit = async () => {
    const source = reviewSource(candidate);
    const state = await save(existing ? { action: "revise", assetId: existing, source }
      : { action: "register", category, name: name.trim(), source });
    const asset = state?.assets.find(a => existing ? a.id === existing : a.name === name.trim());
    const revision = asset?.revisions.find(v => v.path === source.path && v.outputRevision === source.outputRevision &&
      v.submissionId === source.submissionId && v.workItemId === source.workItemId);
    if (asset && revision) open({ assetId: asset.id, revision: revision.revision });
  };
  return <form className="ar-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <h2>Save to library</h2>
    <p>{candidate.title}</p>
    {kind === "studio" ? <small>Save this recipe to leave feedback and compare versions.</small> : <small>{candidate.path}</small>}
    {kind === "video" && <small>Save for review to mark frames{candidate.recipe && " and edit the storyboard"}. This leaves approvals unchanged.</small>}
    {matching.length > 0 && <label>Save as<select value={existing} onChange={e => setExisting(e.target.value)}>
      <option value="">New asset</option>
      {matching.map(asset => <option key={asset.id} value={asset.id}>New version of {asset.name}</option>)}
    </select></label>}
    {!existing ? <>
      <label>Asset name<input maxLength={80} required value={name} onChange={e => setName(e.target.value)} /></label>
      {duplicate && <p role="alert">This name is in use. Choose a new version above or change the name.</p>}
      {kind !== "studio" && <label>Category<select value={category} onChange={e => setCategory(e.target.value as ReviewCategory)}>
        {REVIEW_CATEGORIES.filter(key => key !== "studio").map(key => <option key={key} value={key}>{categories[key]}</option>)}
      </select></label>}
    </> : <small>Saving a draft keeps any existing approval in place.</small>}
    <button className="ar-primary" disabled={!!duplicate || (!existing && !name.trim())}>{existing ? "Save new version" : "Save for review"}</button>
  </form>;
}

/** Feedback is always bound to the shown version. A pin can also be inspected against the next draft. */
export function ReviewPanel({ asset, revision, save, draft, change, focus, locate, open, canShare, ready }: {
  asset: ReviewAsset; revision: ReviewRevision; save: SaveReview; draft: ReviewDraft; change: (draft: ReviewDraft) => void;
  focus: (point: ReviewPoint) => void; locate: (anchor: ReviewAnchor) => void;
  open: (selection: ReviewSelection) => void; canShare: boolean; ready: boolean;
}) {
  const current = revision.revision;
  const selected = { assetId: asset.id, revision: current };
  const approved = asset.approvedRevision === current;
  const local = oneShotVersion(asset)?.revision === current;
  const rejected = asset.rejectedRevisions?.includes(current);
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState(false);
  const notes = [...asset.feedback].reverse();
  const feedback = (draft.frame ? draft.frame + " · " : "") + draft.note.trim();
  const send = async (request: boolean) => {
    const next = await save({ action: "feedback", ...selected, text: feedback, ...(draft.point && { point: draft.point }),
      ...(draft.anchor && { anchor: draft.anchor }) },
      request ? revisionMessage(asset, current, draft) : undefined);
    if (next) change({ note: "" });
  };
  return <div className="ar-form">
    <h2>Feedback</h2>
    {!notes.length && <small>{asset.kind === "studio" ? "Describe what to change in this recipe, including the section or item." :
      asset.kind === "model3d" ? "Pick a part or a camera view to anchor your note." :
      asset.kind === "image" ? "Select a spot on the image to pin your note." : "Pause at a moment and choose Mark time to pin your note."}</small>}
    {(history ? notes : notes.slice(0, 3)).map(({ revision: v, point, anchor, text, createdAt }, index) =>
      <article className="ar-note" key={createdAt + index}>
        {point ? <button type="button" className="ar-anchor" onClick={() => focus({ ...point })}>
          <span>{notes.length - index}</span>{point.objectId === "@scene" ? "View" : point.objectId} · v{v}
          {point.clip && " · " + point.clip + " " + (point.time ?? 0).toFixed(1) + "s"}
        </button> : anchor ? <button type="button" className="ar-anchor" onClick={() => locate({ ...anchor })}>
          <span>{notes.length - index}</span>{anchorLabel(anchor)} · v{v}
        </button> : <small>Whole asset · v{v}</small>}
        <p>{text}</p>
      </article>)}
    {notes.length > 3 && <button type="button" onClick={() => setHistory(!history)}>{history ? "Show recent notes" : "Show all " + notes.length + " notes"}</button>}
    <label>Comment on {draft.point ? draft.point.objectId === "@scene" ? "view" : draft.point.objectId : draft.anchor ? draft.frame ?? anchorLabel(draft.anchor) : asset.name} · v{current}
      <textarea rows={3} maxLength={draft.frame ? 2000 - draft.frame.length - 3 : 2000} placeholder="What should change?" value={draft.note}
        onChange={e => change({ ...draft, note: e.target.value })} />
    </label>
    {(draft.point || draft.anchor) && <button type="button" className="ar-link" onClick={() => change({ note: draft.note })}>Remove selection</button>}
    {draft.image && canShare && <>
      <NoteImage image={draft.image} />
      <label className="ar-check"><input type="checkbox" checked={draft.share === true}
        onChange={e => change({ ...draft, share: e.target.checked })} />Attach view to change request</label>
    </>}
    {feedback.length > 2000 && <small role="alert">Shorten the note to include the frame number.</small>}
    <div className="ar-row">
      <button type="button" disabled={!draft.note.trim() || feedback.length > 2000} onClick={() => void send(false)}>Save note</button>
      <button type="button" disabled={!draft.note.trim() || feedback.length > 2000} onClick={() => void send(true)}>Request changes</button>
    </div>
    <div className="ar-use">
      {local && <div className="ar-local-use">
        <b>One shot · Available locally</b>
        <small>New Tasks can use v{current} in this private project. Approve it to keep this version for future Tasks in either mode.</small>
      </div>}
      {asset.kind === "studio" && <small>Approval lets Tasks reuse this recipe. It does not approve the exported files.</small>}
      {approved ? <strong>✓ Approved · v{current}</strong> : rejected ? <small>Rejected · v{current}</small> : <>
        <button type="button" disabled={!ready || !!draft.note.trim()} className="ar-primary" onClick={() =>
          void save({ action: "approve", selections: [selected] }, approvalMessage([asset], [selected]))}>Approve v{current}</button>
        {confirm ? <div className="ar-row">
          <small>{local ? "Exclude this version from new Tasks? Existing work keeps its copy." :
            "Keep this draft in history and exclude it from implementation?"}</small>
          <button type="button" onClick={() => setConfirm(false)}>Cancel</button>
          <button type="button" disabled={!!draft.note.trim()} onClick={() =>
            void save({ action: "reject", ...selected })}>Confirm rejection</button>
        </div> : <button type="button" disabled={!!draft.note.trim()} onClick={() => setConfirm(true)}>Reject draft</button>}
        {asset.approvedRevision && <small>v{asset.approvedRevision} stays approved until you choose a replacement.</small>}
      </>}
      <small>Requests and approvals notify the Manager in Chat. Save note adds feedback without sending a message.</small>
      {(rejected || current !== asset.revisions.at(-1)?.revision) && <button type="button" onClick={async () => {
        const next = await save({ action: "restore", ...selected });
        const restored = next?.assets.find(value => value.id === asset.id)?.revisions.at(-1);
        if (restored) open({ assetId: asset.id, revision: restored.revision });
      }}>Restore v{current} as a new draft</button>}
      <small>{revision.verifiedOutput && "Verified Task Output · "}{asset.kind === "studio" || revision.recipe ? "Editable recipe saved" : "Export only"} · SHA-256 {revision.sha256.slice(0, 12)}</small>
    </div>
  </div>;
}
