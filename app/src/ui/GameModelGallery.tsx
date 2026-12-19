/** Show code-generated game models without running project code in the desktop. A review is pinned
 * to the exact build and camera. Comparing or commenting never approves a file or switches Preview. */
import { useEffect, useRef, useState } from "react";
import type { ArtifactReviewPort, GameBuild, GameModel } from "../client/artifact-review.js";

const angles = ["Top", "Angled", "Side"];

function Sheet({ model, angle }: { model: GameModel; angle: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    const canvas = ref.current!;
    canvas.hidden = false;
    canvas.width = 640;
    canvas.height = 400;
    void createImageBitmap(model.image).then(bitmap => {
      try {
        if (!cancelled) canvas.getContext("2d")?.drawImage(bitmap, 0, angle * 400, 640, 400, 0, 0, 640, 400);
      } finally { bitmap.close(); }
    }).catch(() => { if (!cancelled) canvas.hidden = true; });
    return () => { cancelled = true; };
  }, [model, angle]);
  return <canvas role="img" ref={ref} aria-label={model.name + " · " + angles[angle] + " view"} />;
}

function label(build: GameBuild) {
  return "v" + build.version + " · " + new Date(build.submittedAt).toLocaleString() + " · " + build.title;
}

function useSheets(client: ArtifactReviewPort, build: GameBuild | undefined, retry: number) {
  const [result, set] = useState<{ revision: string; models: GameModel[] | null }>();
  const revision = build?.outputRevision;
  useEffect(() => {
    if (!revision || !client.models) return;
    const controller = new AbortController();
    set(undefined);
    void client.models(revision, controller.signal).then(models => {
      if (!controller.signal.aborted) set({ revision, models });
    }, () => { if (!controller.signal.aborted) set({ revision, models: null }); });
    return () => controller.abort();
  }, [client, revision, retry]);
  return result?.revision === revision ? result?.models : undefined;
}

/** Load only submitted playtests. Selecting an older build leaves the live game and its approvals alone. */
export function GameModelGallery({ client, query, hidden, feedback, inPhase }: {
  inPhase?: (build: GameBuild) => boolean;
  client: ArtifactReviewPort; query: string; hidden: boolean;
  feedback: ((text: string) => Promise<boolean>) | undefined;
}) {
  const [builds, setBuilds] = useState<GameBuild[]>([]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [selected, select] = useState("");
  const [compare, setCompare] = useState("");
  const [focus, setFocus] = useState("");
  const [angle, setAngle] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sent, setSent] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [show, setShow] = useState(true);
  useEffect(() => {
    const ctrl = new AbortController();
    void client.games?.(ctrl.signal).then(items => {
      if (!ctrl.signal.aborted) { setBuilds(items); setFailed(false); }
    }, () => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [client, retry]);
  const matching = inPhase ? builds.filter(inPhase) : builds;
  const build = matching.find(b => b.outputRevision === selected) ?? matching[0];
  const previous = matching.find(b => b.outputRevision === compare && b !== build);
  const models = useSheets(client, hidden ? undefined : build, retry);
  const prior = useSheets(client, hidden ? undefined : previous, retry);
  if (hidden || (!build && !failed)) return null;
  const visible = models?.filter(m => (m.name + " " + build?.title).toLowerCase().includes(query.toLowerCase().trim())) ?? [];
  const current = visible.find(m => m.name === focus);
  const match = prior?.find(m => m.name === current?.name);
  const key = JSON.stringify([build?.outputRevision, current?.name]);
  const draft = drafts[key] ?? "";
  const refresh = <button type="button" onClick={() => setRetry(i => i + 1)}>Refresh models</button>;
  if (!build) return <div className="ar-row">Couldn’t load game builds. {refresh}</div>;
  const choices = (items: GameBuild[]) => items.map(b => <option key={b.outputRevision} value={b.outputRevision}>{label(b)}</option>);
  return <section className="ar-game" aria-label="In-game models">
    <div className="ar-row">
      <h2>In-game models</h2>
      <button type="button" aria-expanded={show} onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</button>
      <small>Three.js · {build === builds[0] ? "Latest playtest" : "Earlier playtest"} · v{build.version}</small>
      <span className="ar-grow" />{refresh}
    </div>
    {show && <>
      <div className="ar-row">
        <select aria-label="Game build" value={build.outputRevision} onChange={e => { select(e.target.value); setCompare(""); }}>
          {choices(matching)}
        </select>
        {models && models.length > 0 && angles.map((name, i) => <button type="button" aria-pressed={angle === i}
          key={name} onClick={() => setAngle(i)}>{name}</button>)}
      </div>
      {failed || models === null ? <p role="alert">The model views couldn’t load. Refresh models to try again.</p> :
        !models ? <p role="status">Drawing the game’s models…</p> :
        !models.length ? <p>No named models were detected in this build.</p> :
        current ? <>
          <div className="ar-row">
            <button type="button" onClick={() => { setFocus(""); setCompare(""); }}>All models</button>
            <strong>{current.name} · {current.count}</strong>
            {matching.length > 1 && <select aria-label="Compare with" value={previous?.outputRevision ?? ""}
              onChange={e => setCompare(e.target.value)}><option value="">Compare with…</option>
              {choices(matching.filter(b => b !== build))}</select>}
          </div>
          <div className="ar-game-comparison">
            <figure><Sheet model={current} angle={angle} /><figcaption>{label(build)}</figcaption></figure>
            {previous && <figure>{match ? <Sheet model={match} angle={angle} /> :
              <p role="status">{prior === null ? "Couldn’t load that build." : !prior ? "Drawing comparison…" :
                "No model with this name in the comparison."}</p>}<figcaption>{label(previous)}</figcaption></figure>}
          </div>
          {feedback && <form className="ar-row" onSubmit={async e => {
            e.preventDefault();
            if (draft.trim() && await feedback("Feedback on in-game model “" + current.name + "”, " + angles[angle] +
              " view, " + build.workItemId + ", Output " + build.outputRevision + " (v" + build.version + ").\n" + draft.trim())) {
              setDrafts(all => ({ ...all, [key]: "" }));
              setSent(key);
            }
          }}>
            <textarea aria-label="Model feedback" placeholder="What should change?" rows={2} value={draft} maxLength={1600}
              onChange={e => { setSent(""); setDrafts({ ...drafts, [key]: e.target.value }); }} />
            <button type="submit" disabled={!draft.trim()}>Send feedback</button>
            {sent === key && <small role="status">Sent to the Manager</small>}
          </form>}
        </> : <>
          <div className="ar-gallery">{visible.slice(0, expanded ? undefined : 4).map(m =>
            <button type="button" key={m.name} onClick={() => setFocus(m.name)}>
              <Sheet model={m} angle={angle} /><strong>{m.name}</strong> · {m.count}
            </button>)}</div>
          <div className="ar-row"><small>Rendered from game code · Up to 15 examples per group</small>
            {visible.length > 4 && <button type="button" onClick={() => setExpanded(!expanded)}>
              {expanded ? "Show fewer" : "Show all " + visible.length + " groups"}</button>}</div>
        </>}
    </>}
  </section>;
}
