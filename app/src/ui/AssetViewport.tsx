/** Interactive portion of an artifact review. Retains no file authority and never sends a note on its own. */
import { useEffect, useRef, useState } from "react";
import type { ReviewPoint } from "@orchestra/schemas/wire/artifact-review";
import { openReviewModel, partMaterial, type ReviewModel } from "./asset-glb.js";
import type { createReviewStage, AssetAngle, AssetLight, StagePick } from "./asset-review-stage.js";
import { ModelReference, type References } from "./ModelReference.js";
import "./asset-viewport.css";

type Companion = { name: string; model: ArrayBuffer };
interface Props {
  readonly references?: References;
  readonly model: ArrayBuffer;
  readonly comparison?: ArrayBuffer;
  readonly labels?: { reference: number; reviewing: number };
  readonly companions?: readonly Companion[];
  readonly onPick: StagePick;
  readonly focus?: ReviewPoint | null;
  readonly onReady?: () => void;
  readonly onError?: (message: string) => void;
}

const empty: readonly Companion[] = [];
const length = (metres: number) => Number(metres.toPrecision(3)).toString();
const views: AssetAngle[] = ["Perspective", "Front", "Side", "Top"];
const lighting: AssetLight[] = ["Studio", "Daylight", "Sunset"];
const failedModel = "This model could not be opened. Choose a self-contained GLB with uncompressed meshes and embedded textures.";

/** Load exactly the supplied review revision and release its renderer, captures and models when the selection changes. */
export default function AssetViewport({ references, model, comparison, labels, companions = empty, focus, onPick, onReady, onError }: Props) {
  const host = useRef<HTMLDivElement>(null), stage = useRef<ReturnType<typeof createReviewStage> | undefined>(undefined);
  const events = useRef({ onPick, onReady, onError });
  const files = useRef(companions);
  // A parent re-render during typing must not reset the orbit or re-decode the same sealed bytes.
  if (files.current.length !== companions.length || companions.some((item, i) => files.current[i]?.model !== item.model)) {
    files.current = companions;
  }
  const group = files.current;
  const [active, setActive] = useState<ReviewModel>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [reference, setReference] = useState(false);
  const [game, setGame] = useState(false);
  const [angle, setAngle] = useState<AssetAngle>("Perspective");
  const [light, setLight] = useState<AssetLight>("Studio");
  const [part, setPart] = useState(-1), [material, setMaterial] = useState(0);
  const [clip, setClip] = useState(-1);
  const [frame, setFrame] = useState({ time: 0, playing: false });
  const [notice, setNotice] = useState("");
  useEffect(() => { events.current = { onPick, onReady, onError }; }, [onPick, onReady, onError]);
  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let closed = false;
    const owned: ReviewModel[] = [];
    const clean = () => {
      stage.current?.close();
      stage.current = undefined;
      for (const item of owned.splice(0)) item.dispose();
    };
    const fail = (message: string) => {
      if (closed) return;
      clean();
      setActive(undefined);
      setError(message);
      events.current.onError?.(message);
    };
    setActive(undefined);
    setNotice("");
    setError("");
    setLight("Studio");
    setAngle("Perspective");
    setGame(group.length > 0);
    setClip(-1);
    setFrame({ time: 0, playing: false });
    setPart(-1);
    setMaterial(0);
    void (async () => {
      // Decode sequentially to avoid concurrent memory spikes and unowned results on partial failure.
      const sources = [model, ...(comparison ? [comparison] : []), ...group.map(item => item.model)];
      for (const [i, bytes] of sources.entries()) {
        let item: ReviewModel;
        try { item = await openReviewModel(bytes); }
        catch {
          fail(i === 0 ? failedModel : i === 1 && comparison ?
            "The comparison model could not be opened. Close comparison or choose another revision." :
            "A companion model could not be opened. Remove it to continue reviewing.");
          return;
        }
        if (closed) { item.dispose(); return; }
        owned.push(item);
      }
      // Unsupported or refused models should never initialize the WebGL runtime.
      const { createReviewStage } = await import("./asset-review-stage.js");
      if (closed) return;
      stage.current = createReviewStage(target, {
        current: owned[0], previous: comparison ? owned[1] : undefined, companions: owned.slice(comparison ? 2 : 1),
      }, {
        pick: (point, image) => events.current.onPick(point, image),
        selected: (index, slot) => { setNotice(""); setPart(index); setMaterial(slot); },
        frame: (time, playing) => setFrame({ time, playing }),
        lost: () => fail("The graphics device disconnected. Reopen the viewer to continue."),
      });
      setActive(owned[0]);
      events.current.onReady?.();
    })().catch(() => fail("The 3D viewer needs WebGL 2. Check graphics support and reopen the viewer."));
    return () => { closed = true; clean(); };
  }, [model, comparison, group, retry]);

  useEffect(() => {
    if (!stage.current || !active || focus === undefined) return;
    if (focus === null) { stage.current.clearSelection(); return; }
    const restored = stage.current.restore(focus);
    setClip(restored.index);
    setGame(restored.game);
    setLight(focus.light ?? "Studio");
    setNotice(!restored.found ? "The marked part is missing from this revision." :
      focus.clip && restored.index < 0 ? "The saved clip is missing from this revision." : "");
  }, [focus, active]);

  const selected = active?.parts[part], surface = selected && partMaterial(selected, material);
  const animation = active?.clips[clip];
  const switchMode = (next: boolean) => {
    setGame(next);
    setAngle("Perspective");
    stage.current?.game(next);
  };
  return <section className="asset-viewport" aria-label="3D inspection">
    {active && <div className="av-controls">
      <div role="group" aria-label="Scene">
        <button type="button" aria-pressed={!game} onClick={() => switchMode(false)}>Studio</button>
        <button type="button" aria-pressed={game} onClick={() => switchMode(true)}>Game view</button>
      </div>
      <label>Light
        <select aria-label="Light" value={light} onChange={e => {
          const next = e.target.value as AssetLight;
          setLight(next); stage.current?.light(next);
        }}>{lighting.map(name => <option key={name}>{name}</option>)}</select>
      </label>
      <label>Camera
        <select aria-label="Camera" value={angle} onChange={e => {
          const next = e.target.value as AssetAngle;
          setAngle(next); stage.current?.frame(next);
        }}>{views.map(name => <option key={name}>{name}</option>)}</select>
      </label>
      {references && <button type="button" aria-pressed={reference} onClick={() => setReference(!reference)}>Compare image</button>}
      <button type="button" className="av-mark" onClick={() => stage.current?.capture(-1)}>Comment on view</button>
    </div>}
    <div className="av-pair">
      {reference && references && <ModelReference {...references} />}
      <div className="av-area">
        <div className="av-stage" ref={host} />
        {!active && <div className="av-loading" role={error ? "alert" : "status"}>
          {error || "Opening model…"}
          {error && <button type="button" onClick={() => setRetry(value => value + 1)}>Reopen viewer</button>}
        </div>}
        {active && comparison && <div className="av-labels">
          <span>Reference{labels && " · v" + labels.reference}</span><span>Reviewing{labels && " · v" + labels.reviewing}</span>
        </div>}
      </div>
    </div>
    {active && <>
      <div className="av-actions">
        <span>{game ? "1 m grid · 1.8 m figure" : comparison ? "Drag to orbit · Comment on the right model" : "Drag to orbit · Select a part to comment"}</span>
        <div role="group" aria-label="Move camera">
          <button type="button" aria-label="Turn left" onClick={() => stage.current?.turn(.39)}>↶</button>
          <button type="button" aria-label="Turn right" onClick={() => stage.current?.turn(-.39)}>↷</button>
          <button type="button" aria-label="Zoom out" onClick={() => stage.current?.zoom(false)}>−</button>
          <button type="button" aria-label="Zoom in" onClick={() => stage.current?.zoom(true)}>+</button>
          <button type="button" onClick={() => { setAngle("Perspective"); stage.current?.frame(); }}>Reset view</button>
        </div>
      </div>
      {game && companions.length > 0 && <div className="av-context">
        Beside {companions.map(item => item.name).join(", ")}{comparison && " (review pane only)"}
      </div>}
      {active.clips.length > 0 && <div className="av-player">
        <select value={clip} aria-label="Animation" onChange={e => {
          setClip(Number(e.target.value)); stage.current?.selectClip(Number(e.target.value));
        }}>
          <option value={-1}>Rest pose</option>
          {active.clips.map((item, index) => <option key={item.name} value={index}>{item.name}</option>)}
        </select>
        {animation && <>
          <button type="button" onClick={() => frame.playing ? stage.current?.pause() : stage.current?.play()}>
            {frame.playing ? "Pause" : "Play"}
          </button>
          <input type="range" aria-label="Clip time in seconds" step="0.01" max={animation.clip.duration}
            min="0" value={frame.time} onChange={e => stage.current?.scrub(Number(e.target.value))} />
          <span>{frame.time.toFixed(2)} / {animation.clip.duration.toFixed(2)} s</span>
        </>}
      </div>}
      <div className="av-details">
        <label>Part
          <select aria-label="Part" value={part} onChange={e => stage.current?.choosePart(Number(e.target.value))}>
            <option value={-1}>Whole model</option>
            {active.parts.map((item, index) => <option key={item.id} value={index}>{item.name}</option>)}
          </select>
        </label>
        <span>{surface ? [surface.name, surface.finish].filter(Boolean).join(" · ") :
          [active.parts.length + (active.parts.length === 1 ? " mesh" : " meshes"), active.triangles.toLocaleString() + " triangles",
            active.size.toArray().map(length).join(" × ") + " m"].join(" · ")}</span>
      </div>
      {notice && <p className="av-context" role="status">{notice}</p>}
    </>}
  </section>;
}
