/** Time-based inspection of a sealed movie and targeted edits for the next draft. The preview always plays original bytes. */
import { useEffect, useMemo, useState } from "react";
import type { ReviewAsset, ReviewRevision } from "@orchestra/schemas/wire/artifact-review";
import type { ArtifactReviewPort } from "../client/artifact-review.js";
import type { SaveReview } from "./ArtifactReviewPanel.js";
import { StoryboardLayers } from "./StoryboardLayers.js";
import { readStoryboard, storyboardRequest, type BoardDraft, type Card, type Scene, type Storyboard } from "./video-storyboard.js";
import "./video-timeline.css";

export type MotionSession = {
  source: ReviewRevision; assetId: string; assets: readonly ReviewAsset[]; drafts: Map<string, BoardDraft>;
  identity: string; client: ArtifactReviewPort; saveReview: SaveReview;
};
type Playback = { duration: number; time: number; seek: (seconds: number) => void; mark: (seconds: number, label: string) => void };

const startOf = (board: Storyboard, n: number) => board.durations.slice(0, n).reduce((sum, d) => sum + d, 0);

function frames(seconds: number, fps: number) {
  // Chromium truncates seeks to microseconds. Apply the tolerance in seconds before converting to frames.
  return Math.floor((seconds + 1e-6) * fps);
}

/** Frame zero starts the movie. Step within the inspected revision, even when the next cut is reordered. */
export default function VideoTimeline({ session, playback }: { session: MotionSession; playback: Playback }) {
  const { duration, time, seek, mark } = playback;
  const { source, client } = session;
  const [rate, setRate] = useState(30);
  const [board, setBoard] = useState<Storyboard>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!source.recipe || !client.storyboard) return;
    const controller = new AbortController();
    setFailed(false);
    void client.storyboard(source, controller.signal).then(value => {
      if (!controller.signal.aborted) setBoard(readStoryboard(value, duration));
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [client, session.identity, duration, attempt]);

  const fps = board ? 30 : rate;
  const last = Math.max(0, Math.round(duration * fps) - 1);
  const frame = Math.min(last, frames(time, fps));
  return <div className="ar-form vt-studio">
    <div className="ar-row vt-playback">
      <button type="button" disabled={frame <= 0} aria-label="Previous frame" title="Previous frame" onClick={() => seek((frame - 1) / fps)}>‹</button>
      <span>Frame {frame}</span>
      <button type="button" disabled={frame >= last} aria-label="Next frame" title="Next frame" onClick={() => seek((frame + 1) / fps)}>›</button>
      {board ? <small>30 fps</small> :
        <select aria-label="Frame stepping rate" value={fps} onChange={e => setRate(Number(e.target.value))}>
          {[23.976, 24, 25, 29.97, 30, 50, 60].map(n => <option key={n} value={n}>{n} fps</option>)}
        </select>}
      <span className="ar-grow" />
      <button type="button" onClick={() => mark(frame / fps, "Frame " + frame + " at " + fps + " fps")}>Mark frame</button>
    </div>
    {board ? <StoryEditor session={session} board={board} time={time} seek={seek} /> :
      failed ? <div className="ar-row"><small>The storyboard could not be matched to this video. Frame notes are still available.</small>
        <button type="button" onClick={() => setAttempt(n => n + 1)}>Retry storyboard</button></div> :
      <small>{source.recipe && client.storyboard ? "Opening storyboard…" :
        "Choose the frame rate for stepping. Export a video bundle with storyboard.json to edit scenes."}</small>}
  </div>;
}

function Tracks({ cards, board, assets, selected, choose, time }: {
  cards: Card[]; board: Storyboard; assets: readonly ReviewAsset[]; selected: number;
  choose: (source: number, offset: number) => void; time: number;
}) {
  const labels = ["Scenes", "Voice", "Art & 3D", "Music", "Effects"];
  const name = (assetId: string) => assets.find(a => a.id === assetId)?.name ?? "Unavailable";
  const durations = cards.map(({ source, scene }) => scene.duration === board.scenes[source].duration &&
    scene.narration === board.scenes[source].narration ? board.durations[source] :
    Number.isFinite(scene.duration) ? Math.min(60, Math.max(3, scene.duration)) : 3);
  const total = durations.reduce((sum, n) => sum + n, 0);
  // Separate simultaneous clips into subrows so every cue, including overlapping effects, can be selected.
  const cells = cards.map(({ source, scene }, i) => {
    const length = durations[i];
    const clip = (title: string, start = 0, duration = length - start) => ({ title, start, duration });
    const audio = (role: "music" | "effect") => (scene.audio ?? []).filter(a => a.role === role)
      .map(a => clip(name(a.assetId), a.start, a.duration));
    return { source, length, rows: [
      [clip((source + 1) + " · " + (scene.title || "Untitled"))],
      scene.narration ? [clip(scene.narration)] : [],
      (scene.layers ?? []).map(l => clip(name(l.assetId), l.start, l.duration)),
      audio("music"), audio("effect"),
    ] };
  });
  const columns = durations.map(d => d + "fr").join(" ");
  return <div className="vt-scroll" role="region" aria-label="Scene timeline" tabIndex={0}>
    <div className="vt-tracks" style={{ minWidth: Math.max(320, total * 15 + 80, cards.length * 124 + 80) }}>
      <div className="vt-axis">Draft</div>
      <div className="vt-lane vt-ruler" style={{ gridTemplateColumns: columns }}>
        {cells.map(({ source }, i) => <span key={source}>{Number(durations.slice(0, i).reduce((sum, n) => sum + n, 0).toFixed(2))}s</span>)}
      </div>
      {labels.flatMap((label, row) => {
        const depth = Math.max(1, ...cells.map(c => c.rows[row].length));
        return [<div className="vt-axis" key={label}>{label}</div>,
          <div className={"vt-lane vt-lane-" + row} style={{ gridTemplateColumns: columns }} key={"lane" + row}>
            {cells.map(({ source, length, rows }) => {
              const elapsed = time - startOf(board, source);
              return <div key={source} className="vt-cell" data-selected={source === selected} style={{ height: depth * 30 }}>
                {rows[row].map(({ title, start, duration }, j) => {
                  const offset = Number.isFinite(start) ? Math.max(0, Math.min(length, start)) : 0;
                  const width = Number.isFinite(duration) ? Math.max(0, Math.min(length - offset, duration)) : 0;
                  return <button type="button" key={j} title={title} aria-label={"Scene " + (source + 1) + ", " + label + ", " + title}
                    aria-pressed={source === selected} onClick={() => choose(source, offset)}
                    style={{ top: j * 30 + 2, left: offset * 100 / length + "%", width: width * 100 / length + "%" }}>{title}</button>;
                })}
                {elapsed >= 0 && elapsed < board.durations[source] &&
                  <i aria-hidden="true" style={{ left: elapsed * 100 / board.durations[source] + "%" }} />}
              </div>;
            })}
          </div>];
      })}
    </div>
  </div>;
}

function StoryEditor({ session, board, time, seek }: {
  session: MotionSession; board: Storyboard; time: number; seek: (seconds: number) => void;
}) {
  const { assets, assetId, source, drafts, identity, saveReview } = session;
  const initial = () => ({ cards: board.scenes.map((scene, i) => ({ scene, source: i, redo: false, note: "" })), selected: 0 });
  // A confirmed Chat retry can update the saved draft from the parent workspace.
  const [local, setDraft] = useState<BoardDraft>(initial);
  const draft = drafts.get(identity) ?? local;
  const { cards, selected } = draft;
  const index = cards.findIndex(c => c.source === selected);
  const card = cards[index], scene = card.scene;
  function remember(next: BoardDraft) {
    drafts.set(identity, next);
    setDraft(next);
  }
  function edit(patch: Partial<Card>) {
    remember({ selected, cards: cards.with(index, { ...card, ...patch }) });
  }
  const change = (patch: Partial<Scene>) => edit({ scene: { ...scene, ...patch } });
  function choose(n: number, offset = 0) {
    remember({ ...draft, selected: n });
    seek(startOf(board, n) + Math.min(offset, board.durations[n] - 1 / 30));
  }
  function move(by: number) {
    const next = [...cards];
    next.splice(index, 1);
    next.splice(index + by, 0, card);
    remember({ selected, cards: next });
  }
  const revision = source.revision;
  const request = useMemo(() => storyboardRequest({ assetId, revision }, board, cards, assets),
    [assetId, revision, board, cards, assets]);
  async function send() {
    if (!request.summary || !request.message || draft.submitted) return;
    const next = await saveReview({ action: "feedback", assetId, revision, text: request.summary,
      ...(board.exact && request.firstEdit && { anchor: { kind: "time", seconds: startOf(board, request.firstEdit - 1) } }) }, {
      text: request.message,
      storyboard: { identity, label: (assets.find(asset => asset.id === assetId)?.name ?? "Video") + " v" + revision },
    });
    if (next) remember({ ...draft, submitted: true });
  }
  return <>
    <div className="ar-row">
      <h2>Storyboard</h2>
      <small>{cards.length} {cards.length === 1 ? "scene" : "scenes"} · v{revision}</small>
      <span className="ar-grow" />
      <button type="button" onClick={() => remember(initial())} disabled={!request.summary && !request.problem}>Reset edits</button>
    </div>
    <Tracks cards={cards} board={board} selected={selected} assets={assets} choose={choose} time={time} />
    <small>{!board.exact && "Scene positions are approximate. "}Select a clip to seek in the original. Changes appear in the next render.</small>
    <div className="ar-row vt-order">
      <select value={selected} aria-label="Edit scene" onChange={e => choose(Number(e.target.value))}>
        {cards.map(c => <option key={c.source} value={c.source}>Scene {c.source + 1} · {c.scene.title}</option>)}
      </select>
      <button type="button" disabled={!index} onClick={() => move(-1)}>Move earlier</button>
      <button type="button" disabled={index === cards.length - 1} onClick={() => move(1)}>Move later</button>
    </div>
    <div className="vt-pair">
      <label>Scene title<input value={scene.title} maxLength={68} onChange={e => change({ title: e.target.value })} /></label>
      <label>Min. length (s)<input type="number" value={Number.isFinite(scene.duration) ? scene.duration : ""} min={3} max={60} step="any"
        onChange={e => change({ duration: e.target.valueAsNumber })} /></label>
    </div>
    <div className="vt-copy">
      <label>On-screen text<textarea rows={3} placeholder="Up to 4 lines" value={scene.lines.join("\n")}
        onChange={e => change({ lines: e.target.value ? e.target.value.split("\n") : [] })} /></label>
      <label>Narration<textarea rows={3} maxLength={440} placeholder="Optional voiceover" value={scene.narration}
        onChange={e => change({ narration: e.target.value })} /></label>
    </div>
    <StoryboardLayers assets={assets} scene={scene} change={change} />
    <label className="ar-check"><input type="checkbox" checked={card.redo} onChange={e => edit({ redo: e.target.checked })} />
      Regenerate scene {selected + 1} even if unchanged</label>
    <label>Direction for scene {selected + 1}<input value={card.note} maxLength={300} placeholder="Optional changes for the Manager"
      onChange={e => edit({ note: e.target.value })} /></label>
    {request.problem && <p role="alert" className="ar-warning">{request.problem}</p>}
    <div className="vt-request">
      <strong>{request.summary || "Edit a scene or change the order"}</strong>
      <small>Edits stay here while Assets is open. Requesting a new draft sends the edits to the Manager and leaves approvals unchanged.</small>
      <button type="button" className="ar-primary" disabled={!request.message || draft.submitted} onClick={() => void send()}>
        {draft.submitted ? "Request sent" : "Request new draft"}</button>
    </div>
  </>;
}
