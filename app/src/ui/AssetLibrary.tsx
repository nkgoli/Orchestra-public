/** Project library and incoming media. Read thumbnails only when their tiles are visible. */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { REVIEW_CATEGORIES, type ReviewAsset, type ReviewCandidate, type ReviewKind, type ReviewLibrary, type ReviewStyle,
  type ReviewRevision, type ReviewSelection, type ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat, type ArtifactReviewPort } from "../client/artifact-review.js";
import { approvalMessage, categories, type SaveReview } from "./ArtifactReviewPanel.js";

const StudioCover = lazy(() => import("./StudioCover.js"));
const kinds: Record<ReviewKind, string> = { studio: "Studio", image: "Images", audio: "Audio", video: "Video", model3d: "3D models" };

function StyleForm({ style, save }: { style?: ReviewStyle; save: SaveReview }) {
  const [visual, setVisual] = useState(style?.visual ?? "");
  const [audio, setAudio] = useState(style?.audio ?? "");
  const changed = visual !== (style?.visual ?? "") || audio !== (style?.audio ?? "");
  return <details className="ar-style">
    <summary>Project style{(style?.visual || style?.audio) && <small> · Saved</small>}</summary>
    <form onSubmit={e => { e.preventDefault(); void save({ action: "style", style: { visual, audio } }); }}>
      <label>Visual direction<textarea maxLength={500} rows={3} value={visual}
        placeholder="Midnight blues, amber windows, paper-cut silhouettes" onChange={e => setVisual(e.target.value)} /></label>
      <label>Sound direction<textarea maxLength={500} rows={3} value={audio}
        placeholder="Soft bells and short echoes, no percussion" onChange={e => setAudio(e.target.value)} /></label>
      <div className="ar-row"><button type="submit" disabled={!changed}>Save style</button>
        <small>Agents can read these preferences when creating assets for this project.</small></div>
    </form>
  </details>;
}

/** Stable key for one file, even if filenames recur across successive Tasks. */
export function fileKey(file: ReviewSource) {
  return JSON.stringify([file.workItemId, file.submissionId, file.outputRevision, file.path]);
}

// Each read checks the sealed delivery and may decode a large image. Bound both stages together.
function thumbnailQueue() {
  const pending = new Set<() => Promise<void>>();
  let running = 0;
  function pump() {
    for (const job of pending) {
      if (running >= 2) break;
      pending.delete(job);
      running++;
      void job().catch(() => { /* A missing or invalid still leaves its file label visible. */ })
        .finally(() => { running--; pump(); });
    }
  }
  return (load: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    const job = () => load(controller.signal);
    pending.add(job);
    pump();
    return () => { pending.delete(job); controller.abort(); };
  };
}

function Thumbnail({ file, client, queue }: {
  file: ReviewRevision | ReviewCandidate; client: ArtifactReviewPort; queue: ReturnType<typeof thumbnailQueue>;
}) {
  const element = useRef<HTMLSpanElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const path = file.thumbnail;
  const key = fileKey(file);
  useEffect(() => {
    setReady(false);
    const target = canvas.current;
    if (!path || !target || !element.current || typeof IntersectionObserver === "undefined" ||
      typeof createImageBitmap === "undefined") return;
    const format = reviewFormat(path);
    if (format?.kind !== "image") return;
    let cancel: (() => void) | undefined;
    let disposed = false;
    const release = () => {
      cancel?.();
      cancel = undefined;
      target.width = target.height = 0;
    };
    const observer = new IntersectionObserver(entries => {
      if (disposed) return;
      if (!entries.at(-1)?.isIntersecting) {
        release();
        setReady(false);
        return;
      }
      if (cancel) return;
      cancel = queue(async signal => {
        const data = await client.file({ ...file, path }, signal);
        signal.throwIfAborted();
        const bitmap = await createImageBitmap(new Blob([data], { type: format.mime }));
        try {
          // The tile can leave the viewport during decoding. Close its bitmap without repainting a stale tile.
          signal.throwIfAborted();
          const scale = Math.min(1, 512 / bitmap.width, 320 / bitmap.height);
          target.width = Math.max(1, Math.round(bitmap.width * scale));
          target.height = Math.max(1, Math.round(bitmap.height * scale));
          const context = target.getContext("2d");
          if (!context) return;
          context.drawImage(bitmap, 0, 0, target.width, target.height);
          target.style.imageRendering = bitmap.width < 192 ? "pixelated" : "auto";
          setReady(true);
        } finally { bitmap.close(); }
      });
    });
    observer.observe(element.current);
    return () => { disposed = true; observer.disconnect(); release(); };
  }, [client, key, path, queue]);
  if (reviewFormat(file.path)?.kind === "studio") return <Suspense fallback={<span className="ar-thumb">Studio recipe</span>}>
    <StudioCover file={file} client={client} queue={queue} />
  </Suspense>;
  return <span className="ar-thumb" ref={element}>
    <canvas ref={canvas} aria-hidden="true" hidden={!ready} width={0} height={0} />
    {!ready && <span className="ar-media-tag">
    {reviewFormat(file.path)?.kind === "audio" && <svg viewBox="0 0 40 32" width="40" height="32" aria-hidden="true">
      <path d="M4 12v8M12 6v20M20 2v28M28 9v14M36 13v6" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>}
    {reviewFormat(file.path)?.kind === "video" && <svg viewBox="0 0 40 32" width="40" height="32" aria-hidden="true">
      <path d="M10 2 33 16 10 30Z" fill="currentColor" />
    </svg>}
    {file.path.split(".").at(-1)?.toUpperCase()}</span>}</span>;
}

/** Select the latest draft explicitly for each asset. A refresh never shifts a pending selection to a different revision. */
export function AssetLibrary({ library, client, open, inspect, save, request }: {
  library: ReviewLibrary; client: ArtifactReviewPort; open: (value: ReviewSelection) => void;
  inspect: (value: ReviewCandidate) => void; save: SaveReview; request: (brief: string) => Promise<boolean>;
}) {
  const [queue] = useState(thumbnailQueue);
  const [selected, setSelected] = useState<ReviewSelection[]>([]);
  const [kind, setKind] = useState<ReviewKind | "">("");
  const [category, setCategory] = useState("");
  const [creating, setCreating] = useState(false);
  const [brief, setBrief] = useState("");
  const [confirm, setConfirm] = useState(false);
  const visible = library.assets.filter(asset => (!kind || asset.kind === kind) && (!category || asset.category === category));
  const incoming = library.candidates.filter(file => !kind || reviewFormat(file.path)?.kind === kind);
  const title = (s: ReviewSelection) => library.assets.find(a => a.id === s.assetId)?.name + " v" + s.revision;
  const choose = (asset: ReviewAsset, revision: number) => {
    setConfirm(false);
    setSelected(items => items.find(item => item.assetId === asset.id) ? items.filter(item => item.assetId !== asset.id)
      : [...items, { assetId: asset.id, revision }]);
  };
  const empty = !library.candidates.length && !library.assets.length;
  return <div className="ar-library">
    <div className="ar-row">
      <h2>Project library</h2>
      <span className="ar-grow" />
      {!!library.assets.length && <select aria-label="Asset category" value={category} onChange={e => setCategory(e.target.value)}>
        <option value="">All categories</option>
        {REVIEW_CATEGORIES.map(value => <option value={value} key={value}>{categories[value]}</option>)}
      </select>}
      {!empty && <button type="button" onClick={() => setCreating(!creating)}>{creating ? "Cancel" : "New asset"}</button>}
    </div>
    <StyleForm key={JSON.stringify(library.style)} style={library.style} save={save} />
    {!empty && <div role="group" aria-label="Filter by type" className="ar-row ar-filters">
      <button type="button" aria-pressed={!kind} onClick={() => setKind("")}>All</button>
      {(Object.keys(kinds) as ReviewKind[]).map(key => <button type="button" key={key}
        aria-pressed={key === kind} onClick={() => setKind(key)}>{kinds[key]}</button>)}
    </div>}
    {(creating || empty) && <form className="ar-brief" onSubmit={async e => {
      e.preventDefault();
      if (brief.trim() && await request(brief.trim())) { setBrief(""); setCreating(false); }
    }}>
      <h2>What would you like to create?</h2>
      <p>Ask for artwork, audio, video, 3D models or a Studio creation. Review the result here before using it in your project.</p>
      <textarea rows={3} aria-label="Asset brief" placeholder="A snowy village with warmly lit cottages and a soft bell chime…"
        value={brief} maxLength={1600} onChange={e => setBrief(e.target.value)} />
      <button className="ar-primary" disabled={!brief.trim()}>Ask the Manager</button>
      <small>Enable creation tools in Settings → MCP. Review media files and editable Studio recipes here.</small>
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
      {confirm && <p>Approve {selected.map(title).join(", ")} for this project? These become the versions for new Tasks.
        {selected.some(s => library.assets.some(a => a.id === s.assetId && a.kind === "studio")) &&
          " Studio approval covers only the editable recipe."}</p>}
    </div>}
    {!empty && !visible.length && !incoming.length && <p>No assets match these filters.</p>}
    {!!visible.length && <>
      <div className="ar-gallery">
        {visible.map(asset => {
          const latest = asset.revisions.at(-1)!;
          const approved = asset.approvedRevision === latest.revision;
          const rejected = asset.rejectedRevisions?.includes(latest.revision);
          const chosen = selected.find(s => s.assetId === asset.id);
          return <article className="ar-tile" key={asset.id}>
            <button type="button" onClick={() => open({ assetId: asset.id, revision: latest.revision })}>
              <Thumbnail file={latest} client={client} queue={queue} />
              <strong>{asset.name}</strong><small>{asset.kind === "studio" ? "Studio recipe" : kinds[asset.kind] + " · " + categories[asset.category]} · v{latest.revision}</small>
            </button>
            {approved ? <span className="ar-approved">✓ Approved</span> :
              rejected ? <span className="ar-declined">Rejected{asset.approvedRevision && " · v" + asset.approvedRevision + " in use"}</span> :
              <label className="ar-check"><input type="checkbox" checked={!!chosen} onChange={() => choose(asset, latest.revision)} />
                {chosen ? "Selected v" + chosen.revision : asset.approvedRevision ? "Draft · v" + asset.approvedRevision + " in use" : "Ready for review"}</label>}
          </article>;
        })}
      </div>
    </>}
    {!!incoming.length && <>
      <h2>From Task Output</h2>
      <p>Open a delivery to save a new asset or add a revision.</p>
      <div className="ar-gallery">
        {incoming.map(file => <article className="ar-tile" key={fileKey(file)}>
          <button type="button" onClick={() => inspect(file)}>
            <Thumbnail file={file} client={client} queue={queue} />
            <strong>{file.title}</strong><small>{reviewFormat(file.path)?.kind === "studio" ? "Review recipe" : file.path}</small>
          </button>
        </article>)}
      </div>
    </>}
    {library.truncated && <small>Some older deliveries are outside this list. Open the Task’s delivery in Chat to review the file.</small>}
  </div>;
}
