/** Scene-relative tracks for the local video renderer. Only the current approved asset version can be added. */
import type { ReviewAsset } from "@orchestra/schemas/wire/artifact-review";
import type { Scene, Layer, Sound } from "./video-storyboard.js";

function NumberField({ label, value, min, max, set, unit = false, fallback }: {
  label: string; value?: number; min: number; max: number; set: (n: number) => void; unit?: boolean; fallback?: string;
}) {
  return <label>{label}<input type="number" min={min} max={max} step={unit ? 1 : "any"}
    placeholder={fallback} value={Number.isFinite(value) ? value : ""}
    onChange={e => set(e.target.valueAsNumber)} /></label>;
}

function ArtMotion({ layer, asset, update }: { layer: Layer; asset?: ReviewAsset; update: (v: Layer) => void }) {
  const grid = asset?.kind === "image" && (asset.category === "sprite" || layer.columns || layer.rows);
  return <>
    <label>Motion<select value={layer.animation ?? "still"}
      onChange={e => update({ ...layer, animation: e.target.value as Layer["animation"] })}>
      <option value="still">Still</option><option value="float">Float</option>
      <option value="walk">Walk</option><option value="spin">Spin</option>
    </select></label>
    <NumberField label="Width %" min={1} max={150} value={layer.width ?? 35} set={width => update({ ...layer, width })} />
    {(["x", "y", "endX", "endY"] as const).map((key, i) =>
      <NumberField key={key} label={["Start X %", "Start Y %", "End X %", "End Y %"][i]}
        value={layer[key] ?? (key === "endX" ? layer.x : key === "endY" ? layer.y : undefined) ?? 50}
        min={0} max={100} set={v => update({ ...layer, [key]: v })} />)}
    {grid ? <>
      <NumberField unit label="Columns" min={1} max={64} value={layer.columns ?? 1} set={columns => update({ ...layer, columns })} />
      <NumberField unit label="Rows" min={1} max={64} value={layer.rows ?? 1} set={rows => update({ ...layer, rows })} />
      <NumberField unit label="Frames" min={1} max={(layer.columns ?? 1) * (layer.rows ?? 1)}
        value={layer.frames ?? (layer.columns ?? 1) * (layer.rows ?? 1)} set={frames => update({ ...layer, frames })} />
      <NumberField unit label="Sprite FPS" min={1} max={30} value={layer.fps ?? 12} set={fps => update({ ...layer, fps })} />
    </> : null}
  </>;
}

/** Keep approved revisions pinned across library refreshes, including while an older selection is unavailable. */
export function StoryboardLayers({ scene, assets, change }: {
  scene: Scene; assets: readonly ReviewAsset[]; change: (patch: Partial<Scene>) => void;
}) {
  const approved = assets.filter(a => a.approvedRevision && a.revisions.some(v => v.revision === a.approvedRevision));
  return <div className="vt-layers">
    {(["layers", "audio"] as const).map(key => {
      const clips: (Layer | Sound)[] = scene[key] ?? [];
      const audio = key === "audio";
      const label = audio ? "Audio" : "Art & 3D";
      const choices = approved.filter(a => audio ? a.kind === "audio" : a.kind === "image" || a.kind === "model3d");
      const set = (next: (Layer | Sound)[]) => change({ [key]: next });
      return <div className="vt-group" key={key}>
        <div className="ar-row">
          <strong>{label}</strong>
          <small>{clips.length} / 4</small>
          <span className="ar-grow" />
          <select aria-label={"Add approved " + label} value="" disabled={clips.length >= 4 || !choices.length}
            onChange={e => {
              const asset = choices.find(a => a.id === e.target.value);
              if (!asset) return;
              const binding = { assetId: asset.id, revision: asset.approvedRevision! };
              set([...clips, audio ? { ...binding, role: asset.category === "music" ? "music" : "effect" } : binding]);
            }}>
            <option value="">{choices.length ? "+ Add approved asset" : "No approved assets"}</option>
            {choices.map(asset => <option key={asset.id} value={asset.id}>{asset.name} · v{asset.approvedRevision}</option>)}
          </select>
        </div>
        {audio && clips.length > 0 && <small>Music loops to the end of the clip. Each effect plays once.</small>}
        {clips.map((clip, i) => {
          const asset = choices.find(a => a.id === clip.assetId && a.approvedRevision === clip.revision);
          const update = (v: Layer | Sound) => set(clips.with(i, v));
          return <fieldset key={i} className="vt-clip">
            <legend>{i + 1} · {asset?.name ?? "Unavailable asset"} · v{clip.revision}</legend>
            <div className="vt-fields">
              <NumberField label="Start (s)" min={0} max={scene.duration} value={clip.start ?? 0}
                set={start => update({ ...clip, start })} />
              <NumberField label="Length (s)" min={.04} max={scene.duration - (clip.start ?? 0)} fallback="To end"
                value={clip.duration} set={duration => {
                  const next = { ...clip, duration } as Layer | Sound;
                  if (Number.isNaN(duration)) delete next.duration;
                  update(next);
                }} />
              {"role" in clip ? <>
                <label>Role<select value={clip.role} onChange={e => update({ ...clip, role: e.target.value as Sound["role"] })}>
                  <option value="music">Music</option><option value="effect">Effect</option>
                </select></label>
                <NumberField label="Gain" min={0} max={2} value={clip.gain ?? (clip.role === "music" ? .32 : 1)}
                  set={gain => update({ ...clip, gain })} />
                <NumberField label="Skip intro (s)" min={0} max={3600} value={clip.offset ?? 0}
                  set={offset => update({ ...clip, offset })} />
              </> : <ArtMotion layer={clip} asset={asset} update={update} />}
              <button type="button" onClick={() => set(clips.filter((_, index) => i !== index))}>Remove</button>
            </div>
          </fieldset>;
        })}
      </div>;
    })}
    {scene.kind === "title" && !scene.lines.length && !scene.visual && (!!scene.layers?.length || scene.backdrop) &&
      <label className="ar-check"><input type="checkbox" checked={!!scene.backdrop}
        onChange={e => change({ backdrop: e.target.checked })} />Show art without a title</label>}
  </div>;
}
