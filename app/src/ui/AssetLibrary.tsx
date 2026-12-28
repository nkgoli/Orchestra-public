/** Project library and incoming media. Read thumbnails only when their tiles are visible. */
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { REVIEW_CATEGORIES, type ReviewAsset, type ReviewCandidate, type ReviewKind, type ReviewLibrary, type ReviewStyle,
  type ReviewRevision, type ReviewSelection, type ReviewSource } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat, type ArtifactReviewPort } from "../client/artifact-review.js";
import { FactoryIcon } from "./FactoryWorkspaceShared.js";
import "./asset-library.css";
import { assetPhases, type AssetWork } from "./asset-phases.js";
import type { Layout } from "./scene-layout.js";
import { GameModelGallery } from "./GameModelGallery.js";
import { approvalMessage, categories, oneShotVersion, type SaveReview } from "./ArtifactReviewPanel.js";

const SceneComposer = lazy(() => import("./SceneComposer.js"));
const unlinked = "@unlinked";
const StudioCover = lazy(() => import("./StudioCover.js"));
const kinds: Record<ReviewKind, string> = { studio: "Studio", image: "Images", audio: "Audio", video: "Video", model3d: "3D models" };

const glyphs: Record<ReviewKind, string> = {
  image: "M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6M15 8a1 1 0 1 1 2 0 1 1 0 1 1-2 0",
  audio: "M3 10v4M7 6v12M12 3v18M17 7v10M21 10v4",
  video: "M4 4h16v16H4zM10 8l6 4-6 4Z",
  model3d: "M12 2l9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10",
  studio: "M3 5q4-2 9 1 5-3 9-1v14q-4-2-9 1-5-3-9-1zM12 6v14",
};

function AssetIcon({ kind, size }: { kind: ReviewKind; size: number }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={glyphs[kind]} /></svg>;
}

const examples = [
  ["image", "Artwork", "Illustrate a snowy village at dusk with amber windows and blue shadows."],
  ["audio", "Sound", "Make a soft two-note bell chime for a new message. Keep it under two seconds."],
  ["video", "Video", "Make a 20-second introduction to this project with three scenes and captions."],
  ["model3d", "3D model", "Build a low-poly lantern with a brass handle and frosted glass. Show the model from all sides."],
  ["studio", "Studio lesson", "Teach equal sharing with a worked example and three interactive practice questions."],
] as const;
const briefLimit = 1600;

function AssetBrief({ value, change, submit }: {
  value: string; change: (text: string) => void; submit: (text: string) => Promise<void>;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  return <form className="ar-brief" onSubmit={e => { e.preventDefault(); if (value.trim()) void submit(value.trim()); }}>
    <h2>What would you like to create?</h2>
    <p>Describe your idea or start with an example. Review the result here before it goes into your project.</p>
    <div className="ar-row ar-examples" role="group" aria-label="Add an example to your brief">
      {examples.map(([kind, label, example]) => {
        // Switch examples freely until the user adds their own wording. Always preserve those edits.
        const next = !value || examples.some(([,, text]) => text === value) ? example : value + "\n" + example;
        return <button key={label} type="button" disabled={next.length > briefLimit} title={example} data-current={value === example || undefined}
          onClick={() => { change(next); field.current?.focus(); }}><AssetIcon kind={kind} size={16} />{label}</button>;
      })}
    </div>
    <textarea ref={field} rows={4} aria-label="Asset brief" placeholder="Describe the subject, style and how you’ll use it…"
      value={value} maxLength={briefLimit} onChange={e => change(e.target.value)} />
    <div className="ar-row ar-brief__footer">
      <small>Creation tools are in Settings → MCP.</small>
      <button type="submit" className="ar-primary" disabled={!value.trim()}>Ask the Manager</button>
    </div>
  </form>;
}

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
  const format = reviewFormat(file.path);
  if (format?.kind === "studio") return <Suspense fallback={<span className="ar-thumb">Studio recipe</span>}>
    <StudioCover file={file} client={client} queue={queue} />
  </Suspense>;
  return <span className="ar-thumb" ref={element}>
    <canvas ref={canvas} aria-hidden="true" hidden={!ready} width={0} height={0} />
    {!ready && <span className="ar-media-tag">
      {format && <AssetIcon kind={format.kind} size={32} />}
      {file.path.split(".").at(-1)?.toUpperCase()}</span>}</span>;
}

/** Select the latest draft explicitly for each asset. A refresh never shifts a pending selection to a different revision. */
export function AssetLibrary({ library, client, open, inspect, save, request, feedback, phaseFilter }: {
  phaseFilter?: { work: AssetWork | undefined; value: string; change: (phaseId: string) => void };
  feedback?: (text: string) => Promise<boolean>;
  library: ReviewLibrary; client: ArtifactReviewPort; open: (value: ReviewSelection) => void;
  inspect: (value: ReviewCandidate) => void; save: SaveReview; request: (brief: string) => Promise<boolean>;
}) {
  const [queue] = useState(thumbnailQueue);
  const [batch, setBatch] = useState<{ version: number; picks: Map<string, number> }>();
  const [kind, setKind] = useState<ReviewKind | "">("");
  const [category, setCategory] = useState("");
  const [composing, setComposing] = useState(false);
  const [layout, setLayout] = useState<Layout>({ format: "orchestra-scene-v1", objects: [], light: "Studio" });
  const [creating, setCreating] = useState(false);
  const [brief, setBrief] = useState("");
  const [confirmation, setConfirmation] = useState<string>();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const searchField = useRef<HTMLInputElement>(null);
  const { phases, byTask } = useMemo(() => assetPhases(phaseFilter?.work, library.phaseLinks), [phaseFilter?.work, library.phaseLinks]);
  const phaseId = phaseFilter?.value ?? "";
  if (composing) return <Suspense fallback={<p role="status">Opening 3D Studio…</p>}>
    <SceneComposer library={library} client={client} layout={layout} change={setLayout} feedback={feedback}
      close={() => setComposing(false)} />
  </Suspense>;
  const current = phases.find(phase => phase.id === phaseId);
  const inPhase = (source: { workItemId: string }) =>
    !phaseId || (byTask.get(source.workItemId)?.id ?? unlinked) === phaseId;
  const phaseLabel = (source: ReviewSource) => {
    const phase = byTask.get(source.workItemId);
    return phase && !phaseId ? " · Phase " + phase.number : "";
  };
  const changePhase = (value: string) => { setConfirmation(undefined); phaseFilter?.change(value); };
  const terms = query.toLowerCase().trim().split(/\s+/u).filter(Boolean);
  // Search only the delivered metadata. Studio recipes and other previews stay on the visible-only queue.
  const matches = (title: string, file: ReviewSource) => {
    if (!terms.length) return true;
    const text = [title, file.path, file.workItemId].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  };
  const visible = library.assets.flatMap(asset => {
    if (status === "incoming" || (kind && asset.kind !== kind) || (category && asset.category !== category)) return [];
    // A version available for use may be older than the latest draft. Show and open the exact version.
    const local = oneShotVersion(asset);
    const revision = status === "approved" ? asset.revisions.find(r => r.revision === asset.approvedRevision)
      : status === "local" ? local
      : phaseId ? asset.revisions.findLast(r => inPhase(r) && (status !== "rejected" || asset.rejectedRevisions?.includes(r.revision)))
      : asset.revisions.at(-1);
    if (!revision || !inPhase(revision) || !matches(asset.name, revision)) return [];
    const approved = asset.approvedRevision === revision.revision;
    const rejected = asset.rejectedRevisions?.includes(revision.revision);
    // Only the explicit One shot status may offer a pinned older draft for manual approval.
    const earlier = status !== "local" && revision !== asset.revisions.at(-1);
    if ((status === "draft" && (earlier || approved || rejected)) || (status === "rejected" && !rejected)) return [];
    return [{ asset, revision, approved, rejected, earlier, local }];
  });
  const incoming = (status && status !== "incoming") || category ? [] :
    library.candidates.filter(file => inPhase(file) && (!kind || reviewFormat(file.path)?.kind === kind) && matches(file.title, file));
  const filtered = !!(phaseId || kind || category || status || query);
  const reset = () => { changePhase(""); setKind(""); setCategory(""); setStatus(""); setQuery(""); searchField.current?.focus(); };
  // Keep checked tiles across filters, but never approve a hidden version or carry checks into a changed library.
  const picks = batch?.version === library.version ? batch.picks : new Map<string, number>();
  const eligible = visible.filter(row => !row.earlier && !row.approved && !row.rejected);
  const selected = eligible.filter(({ asset, revision }) => picks.get(asset.id) === revision.revision);
  const hidden = picks.size - selected.length;
  const selections = selected.map(({ asset, revision }) => ({ assetId: asset.id, revision: revision.revision }));
  const token = JSON.stringify([library.version, selections]);
  const confirm = confirmation === token;
  const approvedCount = library.assets.filter(asset => asset.approvedRevision !== undefined).length;
  const select = (items: Map<string, number>) => {
    setConfirmation(undefined);
    setBatch({ version: library.version, picks: items });
  };
  const choose = (asset: ReviewAsset, revision: number) => {
    const items = new Map(picks);
    if (items.get(asset.id) === revision) items.delete(asset.id);
    else items.set(asset.id, revision);
    select(items);
  };
  const empty = !library.candidates.length && !library.assets.length;
  return <div className="ar-library">
    <div className="ar-row ar-library__header">
      <h2>Project library</h2>
      {!empty && <small role="status">{approvedCount} of {library.assets.length} assets approved
        {filtered && " · " + visible.length + " shown"} · {incoming.length} incoming</small>}
      <span className="ar-grow" />
      {(library.assets.some(a => a.kind === "model3d") || layout.objects.length > 0) &&
        <button type="button" onClick={() => setComposing(true)}>3D Studio</button>}
      {!empty && <button type="button" className={creating ? undefined : "ar-primary"} aria-expanded={creating}
        onClick={() => setCreating(!creating)}>{creating ? "Cancel" : "New asset"}</button>}
    </div>
    {(creating || empty) && <AssetBrief value={brief} change={setBrief} submit={async value => {
      if (await request(value)) { setBrief(""); setCreating(false); }
    }} />}
    <StyleForm key={JSON.stringify(library.style)} style={library.style} save={save} />
    {(!empty || phases.length > 0 || phaseId) && <>
      <div className="ar-row ar-find">
        <label className="ar-search">
          <FactoryIcon name="search" size={16} />
          <input type="search" ref={searchField} placeholder="Find by asset name, Task title or path"
            aria-label="Search by asset name, Task title or path" value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape" && query && !e.nativeEvent.isComposing) {
                e.preventDefault(); e.stopPropagation(); setQuery("");
              }
            }} />
        </label>
        {phaseFilter && (phases.length > 0 || phaseId) && <select className="ar-phase" aria-label="Asset phase"
          title={current?.title} value={phaseId} onChange={e => changePhase(e.target.value)}>
          <option value="">All phases</option>
          {phases.map(phase => <option key={phase.id} value={phase.id}>Phase {phase.number} · {phase.title}</option>)}
          {phaseId && !current && phaseId !== unlinked && <option disabled value={phaseId}>Phase unavailable</option>}
          <option value={unlinked}>No linked phase</option>
        </select>}
        {!!library.assets.length && <>
          <select aria-label="Review status" value={status} onChange={e => {
            setStatus(e.target.value);
            if (e.target.value === "incoming") setCategory("");
          }}>
            <option value="">All statuses</option>
            <option value="incoming">From Task Output</option>
            <option value="draft">Ready for review</option>
            {(status === "local" || library.assets.some(oneShotVersion)) && <option value="local">Available locally · One shot</option>}
            <option value="approved">Approved versions</option>
            <option value="rejected">Rejected drafts</option>
          </select>
          {status !== "incoming" && <select aria-label="Asset category" value={category} onChange={e => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {REVIEW_CATEGORIES.map(value => <option value={value} key={value}>{categories[value]}</option>)}
          </select>}
        </>}
        {filtered && <button type="button" onClick={reset}>Reset filters</button>}
      </div>
      <div role="group" aria-label="Filter by type" className="ar-row ar-filters">
        <button type="button" aria-pressed={!kind} onClick={() => setKind("")}>All</button>
        {(Object.keys(kinds) as ReviewKind[]).map(key => <button type="button" key={key}
          aria-pressed={key === kind} onClick={() => setKind(key)}>{kinds[key]}</button>)}
      </div>
    </>}
    {client.games && client.models && <GameModelGallery client={client} query={query} feedback={feedback} inPhase={inPhase}
      hidden={!!(status || category || (kind && kind !== "model3d"))} />}
    {(eligible.length > 0 || picks.size > 0) && <div className="ar-batch">
      <div className="ar-row">
        <strong role="status">{selected.length} of {eligible.length} visible drafts selected
          {hidden > 0 && " · " + hidden + " hidden by filters and excluded"}</strong>
        <span className="ar-grow" />
        {selected.length < eligible.length && <button type="button" onClick={() => {
          const items = new Map(picks);
          for (const { asset, revision } of eligible) items.set(asset.id, revision.revision);
          select(items);
        }}>Select all visible drafts ({eligible.length})</button>}
        {picks.size > 0 && <button type="button" onClick={() => select(new Map())}>Clear</button>}
        {selected.length > 0 && <button type="button" className="ar-primary" onClick={async () => {
          if (!confirm) { setConfirmation(token); return; }
          setConfirmation(undefined);
          if (await save({ action: "approve", selections }, approvalMessage(library.assets, selections))) setBatch(undefined);
        }}>{confirm ? "Confirm and notify Manager" : "Approve collection"}</button>}
      </div>
      {confirm && <p>Approve {selected.map(({ asset, revision }) => asset.name + " v" + revision.revision).join(", ")} for this project?
        These become the versions for new Tasks.
        {selected.some(({ asset }) => asset.kind === "studio") && " Studio approval covers only the editable recipe."}</p>}
    </div>}
    {(!empty || phaseId) && !visible.length && !incoming.length && <p className="ar-missing">
      {phaseId ? "No saved assets or incoming files match this phase and the current filters." : "No assets match these filters. Try another name or reset the filters."}
    </p>}
    {!!visible.length && <>
      <div className="ar-gallery">
        {visible.map(({ asset, revision: latest, approved, rejected, earlier, local }) => {
          const chosen = picks.get(asset.id) === latest.revision && !approved && !rejected;
          return <article className="ar-tile" key={asset.id} data-selected={chosen || undefined}>
            <button type="button" onClick={() => open({ assetId: asset.id, revision: latest.revision })}>
              <Thumbnail file={latest} client={client} queue={queue} />
              <strong>{asset.name}</strong><small>{asset.kind === "studio" ? "Studio recipe" : kinds[asset.kind] + " · " + categories[asset.category]} · v{latest.revision}{phaseLabel(latest)}</small>
              {local && <small className="ar-local-use">{local === latest ? "One shot · Available locally" : "One shot · v" + local.revision + " available locally"}</small>}
            </button>
            {approved ? <span className="ar-approved">✓ Approved</span> :
              rejected ? <span className="ar-declined">Rejected{asset.approvedRevision && " · v" + asset.approvedRevision + " in use"}</span> :
              earlier ? <span className="ar-check">Earlier version</span> :
              <label className="ar-check"><input type="checkbox" aria-label={"Select " + asset.name + " v" + latest.revision} checked={chosen} onChange={() => choose(asset, latest.revision)} />
                {chosen ? "Selected v" + latest.revision : local === latest ? "Select for approval" : asset.approvedRevision ? "Draft · v" + asset.approvedRevision + " in use" : "Ready for review"}</label>}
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
            <strong>{file.title}</strong><small>{reviewFormat(file.path)?.kind === "studio" ? "Review recipe" : file.path}{phaseLabel(file)}</small>
          </button>
        </article>)}
      </div>
    </>}
    {library.truncated && <small>Some older deliveries are outside this list. Open the Task’s delivery in Chat to review the file.</small>}
  </div>;
}
