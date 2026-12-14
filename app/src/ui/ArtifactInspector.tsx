/** Compare immutable versions at the same camera pose. Never show one file beneath another revision's controls. */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { ReviewAnchor, ReviewAsset, ReviewCandidate, ReviewLibrary, ReviewPoint, ReviewRevision, ReviewSelection } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat, type ArtifactReviewPort } from "../client/artifact-review.js";
import { RegisterAsset, ReviewPanel, oneShotVersion, type ReviewDraft, type SaveReview } from "./ArtifactReviewPanel.js";
import type { BoardDraft } from "./video-storyboard.js";
import { fileKey } from "./AssetLibrary.js";

const StudioReview = lazy(() => import("./StudioReview.js"));
const ReviewMedia = lazy(() => import("./ReviewMedia.js"));
const AssetViewport = lazy(() => import("./AssetViewport.js"));
type Subject = { asset: ReviewAsset; file: ReviewRevision } | { asset?: undefined; file: ReviewCandidate };
type Preview = { key: string; model: ArrayBuffer; comparison?: ArrayBuffer; companions: { name: string; model: ArrayBuffer }[] };

async function readModel(client: ArtifactReviewPort, file: ReviewRevision | ReviewCandidate, signal: AbortSignal) {
  const data = await client.file(file, signal);
  if ("sha256" in file) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    if (Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("") !== file.sha256)
      throw new Error("This file no longer matches its saved revision.");
  }
  signal.throwIfAborted();
  return data;
}

/** A saved part can be restored even on a newer model. Original feedback always stays on the original version. */
export function ArtifactInspector({ subject, library, save, client, open, canShare, drafts, storyboards }: {
  storyboards?: Map<string, BoardDraft>;
  subject: Subject; library: ReviewLibrary; save: SaveReview; client: ArtifactReviewPort;
  open: (selection: ReviewSelection) => void; canShare: boolean; drafts: Map<string, ReviewDraft>;
}) {
  const { asset, file } = subject;
  const kind = reviewFormat(file.path)!.kind;
  const localBoards = useRef(new Map<string, BoardDraft>());
  const [marker, setMarker] = useState<ReviewAnchor>();
  const [compare, setCompare] = useState(0);
  const [beside, setBeside] = useState<string[]>([]);
  const [focus, setFocus] = useState<ReviewPoint | null>();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [ready, setReady] = useState("");
  const [studioTitle, setStudioTitle] = useState("");
  const [retry, setRetry] = useState(0);
  const other = asset?.revisions.find(v => v.revision === compare);
  const local = asset && oneShotVersion(asset);
  const choices = library.assets.flatMap(a => {
    if (kind !== "model3d" || a.kind !== "model3d" || a.id === asset?.id) return [];
    const version = a.revisions.find(v => v.revision === a.approvedRevision) ?? oneShotVersion(a);
    return version ? [{ id: a.id, name: a.name, file: version, local: version.revision !== a.approvedRevision }] : [];
  });
  const group = choices.filter(a => beside.includes(a.id));
  const key = JSON.stringify([fileKey(file), other && fileKey(other), ...group.map(c => fileKey(c.file))]);
  const identity = JSON.stringify([asset?.id, "revision" in file && file.revision, fileKey(file)]);
  const [draft, setDraft] = useState<ReviewDraft>(() => drafts.get(identity) ?? { note: "" });
  const current = useRef(key);
  current.current = key;
  const change = (next: ReviewDraft) => {
    if (draft.point && !next.point) setFocus(null);
    if (draft.anchor && !next.anchor) setMarker(undefined);
    setDraft(next);
    if (next.note || next.point || next.anchor) drafts.set(identity, next);
    else drafts.delete(identity);
  };

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setError("");
    setReady("");
    setPreview(undefined);
    void (async () => {
      const model = await readModel(client, file, signal);
      const comparison = other ? await readModel(client, other, signal) : undefined;
      const companions = [];
      for (const item of group) companions.push({ name: item.name, model: await readModel(client, item.file, signal) });
      if (!signal.aborted) setPreview({ key, model, ...(comparison && { comparison }), companions });
    })().catch(reason => {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : "Could not read this version.");
    });
    return () => controller.abort();
    // File identities are stable across decisions even though each returns fresh library objects.
  }, [key, client, retry]);

  return <div className="ar-inspector">
    <div className="ar-scene">
      <div className="ar-row ar-tools">
        <h2>{asset?.name ?? (kind === "studio" ? "Studio preview" : "Incoming asset")}</h2>
        {subject.asset && <>
          <select aria-label="Review version" value={subject.file.revision}
            onChange={e => open({ assetId: subject.asset.id, revision: Number(e.target.value) })}>
            {[...subject.asset.revisions].reverse().map(v => <option key={v.revision} value={v.revision}>
              v{v.revision}{v.revision === subject.asset.approvedRevision ? " · Approved" : subject.asset.rejectedRevisions?.includes(v.revision) ? " · Rejected" :
                v.revision === local?.revision ? " · One shot · Available locally" : ""} · {new Date(v.createdAt).toLocaleDateString()}
            </option>)}
          </select>
          {subject.asset.revisions.length > 1 && <select aria-label="Compare versions" value={compare}
            onChange={e => setCompare(Number(e.target.value))}>
            <option value={0}>Compare…</option>
            {subject.asset.revisions.filter(v => v.revision !== subject.file.revision).map(v =>
              <option key={v.revision} value={v.revision}>Compare with v{v.revision}</option>)}
          </select>}
        </>}
        {!!choices.length && <details className="ar-beside">
          <summary>Game context{beside.length > 0 && " (" + beside.length + ")"}</summary>
          <div><small>Place up to 3 {choices.some(a => a.local) ? "available" : "approved"} assets alongside this model at their original scale.</small>
            {choices.map(a => <label className="ar-check" key={a.id}>
              <input type="checkbox" checked={beside.includes(a.id)} disabled={!beside.includes(a.id) && beside.length >= 3}
                onChange={() => {
                  // The new stage opens in Game view. Don't replay an earlier Studio note over that choice.
                  setFocus(undefined);
                  setBeside(ids => ids.includes(a.id) ? ids.filter(id => id !== a.id) : [...ids, a.id]);
                }} />
              {a.name} · v{a.file.revision}{a.local && " · One shot"}
            </label>)}
          </div>
        </details>}
      </div>
      {error ? <div role="alert" className="ar-warning">{error} <button type="button" onClick={() => setRetry(r => r + 1)}>Retry</button></div>
        : preview?.key !== key ? <p role="status">Loading asset…</p> :
        kind === "studio" ? <Suspense fallback={<p role="status">Opening Studio preview…</p>}>
          <StudioReview key={key}
            main={{ bytes: preview.model, label: subject.asset ? "Reviewing v" + subject.file.revision : "Draft" }}
            reference={other && preview.comparison ? { bytes: preview.comparison, label: "Reference v" + other.revision } : undefined}
            onReady={recipe => {
              if (current.current !== key) return;
              setStudioTitle(recipe.arguments.title);
              setReady(key);
            }}
            onError={() => { if (current.current === key) setReady(""); }} />
        </Suspense> :
        kind !== "model3d" ? <Suspense fallback={<p role="status">Opening preview…</p>}>
          <ReviewMedia key={key} sprite={asset?.category === "sprite"}
            motion={kind === "video" && subject.asset ? { source: subject.file, assetId: subject.asset.id, assets: library.assets,
              identity, drafts: storyboards ?? localBoards.current, saveReview: save, client } : undefined}
            main={{ path: file.path, bytes: preview.model, label: subject.asset ? "Reviewing v" + subject.file.revision : file.path }}
            reference={other && preview.comparison ? { path: other.path, bytes: preview.comparison, label: "Reference v" + other.revision } : undefined}
            onReady={() => setReady(key)} onError={() => setReady("")} anchor={marker ?? draft.anchor}
            save={asset ? (anchor, frame) => {
              if (current.current !== key) return;
              setMarker(undefined);
              change({ note: drafts.get(identity)?.note ?? "", anchor, frame });
            } : undefined} />
        </Suspense> :
        <Suspense fallback={<p role="status">Opening 3D viewer…</p>}>
          <AssetViewport key={key} model={preview.model} companions={preview.companions}
            {...(other && subject.asset && { labels: { reference: other.revision, reviewing: subject.file.revision } })}
            {...(preview.comparison && { comparison: preview.comparison })} {...(focus !== undefined && { focus })}
            onReady={() => setReady(key)} onError={() => setReady("")}
            onPick={(point, image) => {
              if (current.current !== key) return;
              setFocus(undefined);
              change({ note: drafts.get(identity)?.note ?? "", point, ...(image && { image }) });
            }} />
        </Suspense>}
    </div>
    <aside aria-label="Asset review">
      {subject.asset ? <ReviewPanel asset={subject.asset} revision={subject.file} save={save} draft={draft} change={change}
        focus={setFocus} locate={setMarker} open={open} ready={ready === key} canShare={canShare} /> :
        kind === "studio" && ready !== key ? <p className="ar-form">Review the recipe before saving it.</p> :
        <RegisterAsset candidate={subject.file} studioTitle={studioTitle} assets={library.assets} open={open} save={save} />}
    </aside>
  </div>;
}
