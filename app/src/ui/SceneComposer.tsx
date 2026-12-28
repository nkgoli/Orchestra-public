/** Arrange copies of approved project models. Only explicit Save and Send gestures let a layout leave this editor. */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { ReviewLibrary } from "@orchestra/schemas/wire/artifact-review";
import type { ArtifactReviewPort } from "../client/artifact-review.js";
import { downloadStudioFile } from "./StudioDownload.js";
import {
  finishes, initialTransform, layoutSources, maxCoordinate, maxInstances, maxLayoutBytes, resolveSource, sceneRequest,
  sceneSources, type Layout, type Placement, type Source,
} from "./scene-layout.js";
import { useSceneStage } from "./use-scene-stage.js";
import "./asset-viewport.css";
import "./scene-composer.css";

type Props = {
  client: ArtifactReviewPort; library: ReviewLibrary; feedback?: (text: string) => Promise<boolean>;
  layout: Layout; change: (value: Layout) => void; close: () => void;
};
type Position = { x: number; z: number };
const round = (n: number) => Math.max(-maxCoordinate, Math.min(maxCoordinate, +n.toFixed(3)));
const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] };
const original = { tint: "", finish: "Original", texture: "Original" } as const;

/** A numeric edit may briefly be blank or a minus sign. Commit only finite, bounded values. */
function Field({ label, value, edit, min, max, step }: {
  label: string; value: number; edit: (value: number) => void; min: number; max: number; step: number;
}) {
  const [draft, setDraft] = useState<string>();
  return <label>{label}<input type="number" step={step} min={min} max={max} value={draft ?? value}
    onChange={e => {
      setDraft(e.target.value);
      const n = e.target.valueAsNumber;
      if (Number.isFinite(n) && n >= min && n <= max) edit(n);
    }} onBlur={() => setDraft(undefined)} /></label>;
}

function Transform({ item, edit }: { item: Placement; edit: (patch: Partial<Placement>) => void }) {
  return <>
    <div className="sc-group">
      <strong>Position · m</strong>
      <div className="sc-coordinates">{(["x", "y", "z"] as const).map(k =>
        <Field label={k.toUpperCase()} key={k} value={item[k]} min={-maxCoordinate} max={maxCoordinate}
          step={.1} edit={n => edit({ [k]: n })} />)}</div>
    </div>
    <div className="sc-group">
      <strong>Rotation · °</strong>
      <div className="sc-coordinates">{(["pitch", "yaw", "roll"] as const).map((k, i) =>
        <Field label={["Pitch", "Yaw", "Roll"][i]} key={k} value={item[k]} min={-360} max={360}
          step={5} edit={n => edit({ [k]: n })} />)}</div>
      <div className="ar-row">
        <Field label="Scale" min={.001} max={1000} step={.1} value={item.scale} edit={scale => edit({ scale })} />
        <button type="button" onClick={() => edit(initialTransform)}>Reset transform</button>
      </div>
    </div>
  </>;
}

/** Keep edits in the open library. Reading a layout validates every pin and never replaces an unrelated approval. */
export default function SceneComposer({ library, layout, change, client, feedback, close }: Props) {
  const sources = useMemo(() => sceneSources(library.assets), [library.assets]);
  const models = sources.filter(s => s.kind === "model3d"), images = sources.filter(s => s.kind === "image");
  const [index, select] = useState(0), [search, find] = useState("");
  const [note, write] = useState(""), [issue, warn] = useState("");
  const [busy, wait] = useState(false);
  const [opening, setOpening] = useState<Layout>();
  const pending = busy || !!opening;
  const [sent, setSent] = useState("");
  const importFile = useRef<HTMLInputElement>(null);
  const dragged = useRef<Source | undefined>(undefined);
  const sending = useRef<AbortController | undefined>(undefined);
  const { objects } = layout;
  const item = objects[index];
  const replace = (next: Layout) => { warn(""); change(next); };
  const edit = (patch: Partial<Placement>, target = index) =>
    replace({ ...layout, objects: objects.map((old, i) => i === target ? { ...old, ...patch } : old) });
  const view = useSceneStage(client, sources, opening ?? layout, opening ? 0 : index, select, (i, point) => edit(point, i), !!opening);
  const current = item && view.files?.models.get(item.assetId);
  const ready = !!view.files && !view.error;
  const full = objects.length >= maxInstances;
  const encoded = JSON.stringify(layout);
  const stamp = JSON.stringify([encoded, note]);
  const available = models.filter(source => source.name.toLowerCase().includes(search.trim().toLowerCase()));
  const add = (source: Source, point?: Position, copy?: Placement) => {
    if (full || pending) return;
    const next: Placement = copy ?? { ...source.pin, ...initialTransform, ...original, clip: -1 };
    const width = view.files?.models.get(next.assetId)?.size.x ?? 1;
    const x = point?.x ?? (copy ? copy.x + width * copy.scale + .3 : objects.length ?
      Math.max(...objects.map(obj => obj.x + (view.files?.models.get(obj.assetId)?.size.x ?? 1) * obj.scale / 2)) + .5 + width / 2 : 0);
    const draft = { ...layout, objects: [...objects, { ...next, x: round(x), z: round(point?.z ?? next.z) }] };
    try { layoutSources(draft, sources); } catch (error) { warn((error as Error).message); return; }
    select(objects.length);
    replace(draft);
  };
  const remove = () => {
    select(Math.max(0, Math.min(index, objects.length - 2)));
    replace({ ...layout, objects: objects.filter((_, i) => i !== index) });
  };
  const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.currentTarget.closest("fieldset:disabled")) return;
    if (!item || pending || event.altKey || event.ctrlKey || event.metaKey || !Object.hasOwn(directions, event.key)) return;
    event.preventDefault();
    const [dx, dz] = directions[event.key as keyof typeof directions];
    const step = event.shiftKey ? 1 : .1;
    edit({ x: round(item.x + step * dx), z: round(item.z + step * dz) });
  };

  useEffect(() => () => sending.current?.abort(), [client, library, layout]);
  // Keep the original layout, selection and instructions until the candidate’s first successful draw.
  useEffect(() => {
    if (!opening) return;
    if (sending.current?.signal.aborted) { setOpening(undefined); return; }
    if (view.error) warn("Couldn’t open this layout. The current layout is unchanged. " + view.error);
    else if (view.rendered) {
      replace(opening);
      select(0);
      view.scrub(0);
    } else return;
    setOpening(undefined);
  }, [opening, view.error, view.rendered, client, library, layout]);
  const load = async (file: File) => {
    const controller = new AbortController();
    sending.current = controller;
    wait(true);
    try {
      if (file.size > maxLayoutBytes) throw new Error();
      const value = JSON.parse(await file.text()) as Layout;
      if (controller.signal.aborted) return;
      layoutSources(value, sources);
      if (!value.objects.length) throw new Error();
      warn("");
      setOpening(value);
    } catch {
      if (!controller.signal.aborted) warn("Choose a 3D Studio layout with approved versions in this project. The current layout is unchanged.");
    } finally { wait(false); }
  };
  const send = async () => {
    if (!feedback || pending || !ready || !objects.length) return;
    const controller = new AbortController();
    sending.current = controller;
    wait(true);
    warn("");
    try {
      // Recheck current approval, including textures, before sending. A stale layout is never silently upgraded.
      const latest = await client.list(controller.signal);
      if (controller.signal.aborted) return;
      const text = sceneRequest(layout, latest.assets, note);
      if (await feedback(text)) setSent(stamp);
      else warn("Delivery unconfirmed. Check Chat before trying again.");
    } catch {
      if (!controller.signal.aborted) warn("Couldn’t confirm the approved versions. Refresh Assets before trying again.");
    } finally { wait(false); }
  };
  const selected = item && resolveSource(sources, item, "model3d");
  return <fieldset className="sc-studio" disabled={pending} aria-label="3D Studio">
    <header className="ar-row ar-tools">
      <button type="button" onClick={close}>Back to assets</button>
      <h2>3D Studio</h2>
      <small>{objects.length} / {maxInstances} objects</small>
      <button type="button" onClick={() => importFile.current?.click()}>Open layout</button>
      <input type="file" hidden ref={importFile} aria-label="Open 3D layout" accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (file) void load(file);
      }} />
      <button type="button" disabled={!ready || !objects.length} onClick={() => {
        try { downloadStudioFile("scene.orchestra.json", new TextEncoder().encode(encoded)); }
        catch { warn("Couldn’t download the layout. Keep this view open and try again."); }
      }}>Save layout</button>
    </header>
    {issue && <p role="alert" className="ar-warning">{issue}</p>}
    <div className="ar-inspector">
      <div className="ar-scene">
        <div className="sc-shelf ar-tools">
          <div className="ar-row">
            <strong>Approved models</strong>
            <small>Drag onto the grid or click to add.</small>
            {models.length > 3 && <input type="search" placeholder="Find a model" aria-label="Find a model"
              value={search} onChange={e => find(e.target.value)} />}
          </div>
          <div className="sc-models">
            {!models.length ? <small>Approve a 3D model in Assets to start a scene.</small> :
              !available.length ? <small>No matching models.</small> : available.map(source =>
                <button key={source.pin.assetId} type="button" disabled={full} draggable={!full} title={source.name}
                  onDragStart={e => {
                    dragged.current = source;
                    e.dataTransfer.effectAllowed = "copy";
                    e.dataTransfer.setData("application/x-orchestra-model", "model");
                  }} onDragEnd={() => { dragged.current = undefined; }} onClick={() => add(source)}>
                  <span aria-hidden="true">＋</span> {source.name} · v{source.pin.revision}
                </button>)}
          </div>
        </div>
        <section className="asset-viewport" aria-label="Scene layout">
          <div className="av-controls">
            <label>Light<select value={layout.light} onChange={e => replace({ ...layout, light: e.target.value as Layout["light"] })}>
              <option>Studio</option><option>Daylight</option><option>Sunset</option>
            </select></label>
            <button type="button" onClick={() => view.stage.current?.frame()}>Fit scene</button>
            <button type="button" onClick={() => view.stage.current?.frame("Top")}>Top view</button>
            <button type="button" aria-label="Zoom out" onClick={() => view.stage.current?.zoom(false)}>−</button>
            <button type="button" aria-label="Zoom in" onClick={() => view.stage.current?.zoom(true)}>+</button>
          </div>
          <div className="av-area" onDragOver={e => { if (dragged.current) e.preventDefault(); }}
            onDrop={e => {
              const source = dragged.current;
              if (!source || e.currentTarget.closest("fieldset:disabled")) return;
              e.preventDefault();
              dragged.current = undefined;
              const point = view.stage.current?.ground(e.clientX, e.clientY);
              if (point) add(source, point);
              else warn("Drop the model on the grid or click its name.");
            }}>
            <div className="av-stage" ref={view.host} role="group" aria-label="3D scene. Arrow keys move the selected object."
              tabIndex={0} onKeyDown={keyboard} hidden={!ready} />
            {!ready && <div className="av-loading" role={view.error ? "alert" : "status"}>
              {view.error || "Opening scene…"}
              {view.error && <button type="button" onClick={view.reopen}>Reopen scene</button>}
            </div>}
          </div>
          {view.duration > 0 && ready && <div className="av-player">
            <button type="button" onClick={() => view.play(!view.playing)}>{view.playing ? "Pause" : "Play"}</button>
            <input type="range" aria-label="Scene time in seconds" min={0} max={view.duration} step={.01}
              value={view.time} onChange={e => view.scrub(Number(e.target.value))} />
            <span>{view.time.toFixed(2)} / {view.duration.toFixed(2)} s</span>
          </div>}
          <div className="av-actions">1 m grid · Drag objects to move, empty space to orbit. Arrows move 10 cm, Shift + arrows move 1 m.</div>
        </section>
      </div>
      <aside aria-label="Scene inspector">
        <div className="ar-form">
          {item ? <>
            <label>Selected object<select value={index} onChange={e => select(Number(e.target.value))}>
              {objects.map((obj, i) => <option key={i} value={i}>
                {i + 1} · {resolveSource(sources, obj, "model3d")?.name || "Unavailable"} · v{obj.revision}
              </option>)}
            </select></label>
            <div className="ar-row">
              <button type="button" disabled={full || !selected} onClick={() => selected && add(selected, undefined, item)}>Duplicate</button>
              <button type="button" onClick={remove}>Remove</button>
            </div>
            <Transform key={index} item={item} edit={edit} />
            <div className="sc-group">
              <div className="ar-row"><strong>Material</strong><span className="ar-grow" />
                <button type="button" className="ar-link" onClick={() => edit(original)}>Reset material</button></div>
              <div className="sc-material">
                <label>Tint<input type="color" value={item.tint || "#ffffff"} onChange={e => edit({ tint: e.target.value })} /></label>
                <label>Finish<select value={item.finish} onChange={e => edit({ finish: e.target.value as Placement["finish"] })}>
                  {finishes.map(value => <option key={value}>{value}</option>)}
                </select></label>
              </div>
              <label>Texture<select value={typeof item.texture === "object" ? "image:" + item.texture.assetId + ":" + item.texture.revision : item.texture}
                onChange={e => {
                  const value = e.target.value;
                  edit({ texture: value === "Original" || value === "None" ? value :
                    images.find(s => "image:" + s.pin.assetId + ":" + s.pin.revision === value)!.pin });
                }}>
                <option>Original</option><option>None</option>
                {typeof item.texture === "object" && !resolveSource(sources, item.texture, "image") &&
                  <option disabled value={"image:" + item.texture.assetId + ":" + item.texture.revision}>Unavailable texture · v{item.texture.revision}</option>}
                {images.map(({ name, pin }) => <option key={pin.assetId} value={"image:" + pin.assetId + ":" + pin.revision}>{name} · v{pin.revision}</option>)}
              </select></label>
              {typeof item.texture === "object" && <small>Only surfaces with texture coordinates use this image.</small>}
            </div>
            {(!!current?.clips.length || item.clip >= 0) && <label>Animation<select value={item.clip}
              onChange={e => { view.scrub(0); edit({ clip: Number(e.target.value) }); }}>
              <option value={-1}>Rest pose</option>
              {item.clip >= 0 && !current?.clips[item.clip] && <option disabled value={item.clip}>Unavailable clip</option>}
              {current?.clips.map((clip, i) => <option key={i} value={i}>{clip.name}</option>)}
            </select></label>}
          </> : <h2>Start with a model</h2>}
          <small>Edits affect only this layout. Save a JSON file to reopen it with the same approved assets.</small>
          {feedback && item && <div className="sc-group">
            <label>Scene instructions<textarea rows={2} maxLength={1600} placeholder="How should the Manager use this layout?"
              value={note} onChange={e => write(e.target.value)} /></label>
            <button type="button" className="ar-primary" disabled={!ready || stamp === sent} onClick={() => void send()}>
              {stamp === sent ? "Sent to Manager" : "Send scene to Manager"}
            </button>
            <small>Sends the layout and instructions to Chat for a new draft. Existing approvals stay unchanged.</small>
          </div>}
        </div>
      </aside>
    </div>
  </fieldset>;
}
