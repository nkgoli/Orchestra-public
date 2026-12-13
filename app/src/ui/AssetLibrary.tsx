/** Project library and incoming Task models. Only visible thumbnails are read, never an entire model collection. */
import { useEffect, useRef, useState } from "react";
import { REVIEW_CATEGORIES, type ReviewAsset, type ReviewCandidate, type ReviewLibrary,
  type ReviewRevision, type ReviewSelection, type ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import type { ArtifactReviewPort } from "../client/artifact-review.js";
import { approvalMessage, categories, type SaveReview } from "./ArtifactReviewPanel.js";

/** Stable key for one file, even if filenames recur across successive Tasks. */
export function fileKey(file: ReviewSource) {
  return JSON.stringify([file.workItemId, file.submissionId, file.outputRevision, file.path]);
}

function Thumbnail({ file, client }: { file: ReviewRevision | ReviewCandidate; client: ArtifactReviewPort }) {
  const element = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState("");
  const path = file.thumbnail;
  const key = fileKey(file);
  useEffect(() => {
    setUrl("");
    if (!path || !element.current) return;
    const controller = new AbortController();
    let created = "";
    const show = () => {
      void client.file({ ...file, path }, controller.signal).then(data => {
        if (controller.signal.aborted) return;
        created = URL.createObjectURL(new Blob([data], { type: /\.png$/iu.test(path) ? "image/png" : "image/jpeg" }));
        setUrl(created);
      }).catch(() => { /* A missing optional still never blocks opening the model. */ });
    };
    const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); show(); }
    }) : undefined;
    if (observer) observer.observe(element.current);
    else show();
    return () => { controller.abort(); observer?.disconnect(); if (created) URL.revokeObjectURL(created); };
  }, [client, key, path]);
  return <span className="ar-thumb" ref={element}>{url ? <img alt="" src={url} /> : <span>GLB</span>}</span>;
}

/** Select the latest draft explicitly for each asset. A refresh never shifts a pending selection to a different revision. */
export function AssetLibrary({ library, client, open, inspect, save, request }: {
  library: ReviewLibrary; client: ArtifactReviewPort; open: (value: ReviewSelection) => void;
  inspect: (value: ReviewCandidate) => void; save: SaveReview; request: (brief: string) => Promise<boolean>;
}) {
  const [selected, setSelected] = useState<ReviewSelection[]>([]);
  const [category, setCategory] = useState("");
  const [creating, setCreating] = useState(false);
  const [brief, setBrief] = useState("");
  const [confirm, setConfirm] = useState(false);
  const visible = library.assets.filter(asset => !category || asset.category === category);
  const title = (s: ReviewSelection) => library.assets.find(a => a.id === s.assetId)?.name + " v" + s.revision;
  const choose = (asset: ReviewAsset, revision: number) => {
    setConfirm(false);
    setSelected(items => items.find(item => item.assetId === asset.id) ? items.filter(item => item.assetId !== asset.id)
      : [...items, { assetId: asset.id, revision }]);
  };
  const empty = !library.candidates.length && !library.assets.length;
  return <div className="ar-library">
    <div className="ar-row">
      <h2>3D assets</h2>
      <span className="ar-grow" />
      {!!library.assets.length && <select aria-label="Asset category" value={category} onChange={e => setCategory(e.target.value)}>
        <option value="">All categories</option>
        {REVIEW_CATEGORIES.map(value => <option value={value} key={value}>{categories[value]}</option>)}
      </select>}
      {!empty && <button type="button" onClick={() => setCreating(!creating)}>{creating ? "Cancel" : "New asset"}</button>}
    </div>
    {(creating || empty) && <form className="ar-brief" onSubmit={async e => {
      e.preventDefault();
      if (brief.trim() && await request(brief.trim())) { setBrief(""); setCreating(false); }
    }}>
      <h2>What would you like to see in 3D?</h2>
      <p>Describe a character, prop or scene for the Manager. Review it here before game implementation.</p>
      <textarea rows={3} aria-label="3D asset brief" placeholder="A little yellow scout robot with a glowing visor and a backpack…"
        value={brief} maxLength={1600} onChange={e => setBrief(e.target.value)} />
      <button className="ar-primary" disabled={!brief.trim()}>Ask the Manager</button>
      <small>Use a configured 3D provider in Settings → MCP. Self-contained GLB files from Task Output also appear here.</small>
    </form>}
    {!!selected.length && <div className="ar-batch">
      <div className="ar-row">
        <strong>{selected.length} selected</strong>
        <button type="button" onClick={() => { setSelected([]); setConfirm(false); }}>Clear</button>
        <button type="button" className="ar-primary" onClick={async () => {
          if (!confirm) { setConfirm(true); return; }
          if (await save({ action: "approve", selections: selected }, approvalMessage(library.assets, selected))) setSelected([]);
          setConfirm(false);
        }}>{confirm ? "Confirm and notify Manager" : "Approve collection"}</button>
      </div>
      {confirm && <p>Approve {selected.map(title).join(", ")} for game use? These become the versions for new Tasks.</p>}
    </div>}
    {!!library.assets.length && <>
      {!visible.length && <p>No assets in this category.</p>}
      <div className="ar-gallery">
        {visible.map(asset => {
          const latest = asset.revisions.at(-1)!;
          const approved = asset.approvedRevision === latest.revision;
          const chosen = selected.find(s => s.assetId === asset.id);
          return <article className="ar-tile" key={asset.id}>
            <button type="button" onClick={() => open({ assetId: asset.id, revision: latest.revision })}>
              <Thumbnail file={latest} client={client} />
              <strong>{asset.name}</strong><small>{categories[asset.category]} · v{latest.revision}</small>
            </button>
            {approved ? <span className="ar-approved">✓ Approved for game</span> :
              <label className="ar-check"><input type="checkbox" checked={!!chosen} onChange={() => choose(asset, latest.revision)} />
                {chosen ? "Selected v" + chosen.revision : asset.approvedRevision ? "Draft · v" + asset.approvedRevision + " in use" : "Ready for review"}</label>}
          </article>;
        })}
      </div>
    </>}
    {!!library.candidates.length && <>
      <h2>From Task Output</h2>
      <p>Open a delivery to save a new asset or add a revision.</p>
      <div className="ar-gallery">
        {library.candidates.map(file => <article className="ar-tile" key={fileKey(file)}>
          <button type="button" onClick={() => inspect(file)}>
            <Thumbnail file={file} client={client} />
            <strong>{file.title}</strong><small>{file.path}</small>
          </button>
        </article>)}
      </div>
    </>}
    {library.truncated && <small>Some older deliveries are outside this list. Open the Task’s delivery in Chat to review its model.</small>}
  </div>;
}
