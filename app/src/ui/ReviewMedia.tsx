/** Inspect verified local bytes with native image and media decoders. Feedback belongs to the right-hand version. */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { ReviewAnchor } from "@orchestra/schemas/wire/artifact-review";
import { reviewFormat } from "../client/artifact-review.js";

import type { MotionSession } from "./VideoTimeline.js";

const VideoTimeline = lazy(() => import("./VideoTimeline.js"));
type Props = {
  motion?: MotionSession;
  bytes: ArrayBuffer;
  path: string;
  label: string;
  anchor?: ReviewAnchor;
  save?: (value: ReviewAnchor, frame?: string) => void;
  onReady?: () => void;
  onError?: () => void;
  pixelated: boolean;
  zoom: number;
  background: string;
  playing: { current: HTMLMediaElement | null };
};

/** Collapse decoded samples to fixed-width peak bars. Skip long recordings to avoid keeping a second full copy. */
function Waveform({ bytes, duration, time, seek }: { bytes: ArrayBuffer; duration: number; time: number; seek: (time: number) => void }) {
  const [bars, setBars] = useState("");
  useEffect(() => {
    if (!duration || duration > 300 || typeof OfflineAudioContext === "undefined") return;
    let stale = false;
    void (async () => {
      const decoder = new OfflineAudioContext(1, 1, 8000);
      const decoded = await decoder.decodeAudioData(bytes.slice(0));
      if (stale) return;
      const samples = decoded.getChannelData(0), count = 192;
      let path = "";
      for (let i = 0; i < count; i++) {
        let peak = 0;
        const end = Math.floor((i + 1) * samples.length / count);
        for (let s = Math.floor(i * samples.length / count); s < end; s++) peak = Math.max(peak, Math.abs(samples[s]));
        const height = Math.min(48, Math.max(1, Math.round(peak * 48)));
        path += "M" + (i * 3 + 1) + " " + (50 - height) + "v" + (height * 2);
      }
      setBars(path);
    })().catch(() => { /* The browser's native scrubber remains available without a waveform. */ });
    return () => { stale = true; };
  }, [bytes, duration]);
  if (!bars) return null;
  return <button type="button" className="ar-waveform" aria-label="Seek in waveform" onClick={event => {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width > 0) seek(event.detail ? duration * (event.clientX - box.left) / box.width : duration / 2);
  }}>
    <svg aria-hidden="true" viewBox="0 0 576 100" preserveAspectRatio="none">
      <path d={bars} stroke="currentColor" strokeWidth="2" />
      <path d={"M" + (time / duration * 576) + " 0v100"} stroke="var(--o-ink)" strokeWidth="2" />
    </svg>
  </button>;
}

function MediaPane({ motion, bytes, path, label, anchor, save, onReady, onError, zoom, pixelated, background, playing }: Props) {
  const { kind, mime } = reviewFormat(path)!;
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const [loop, setLoop] = useState(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const player = useRef<HTMLMediaElement | null>(null);
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const source = URL.createObjectURL(new Blob([bytes], { type: mime }));
    setUrl(source);
    return () => { URL.revokeObjectURL(source); };
  }, [bytes, mime]);
  useEffect(() => {
    if (!anchor) return;
    if (anchor.kind === "image") {
      marker.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } else if (player.current && duration > 0) {
      player.current.pause();
      player.current.currentTime = Math.min(duration, anchor.seconds);
    }
  }, [anchor, duration, url]);
  function fail() { setFailed(true); onError?.(); }
  function seek(value: number) {
    const element = player.current;
    if (!element || !duration) return;
    element.currentTime = Math.min(duration, Math.max(0, value));
    setTime(element.currentTime);
  }
  const props = {
    controls: true, loop, src: url, preload: "metadata" as const,
    "aria-label": label,
    onError: fail,
    onLoadedMetadata: () => {
      const length = player.current?.duration;
      if (!length || !Number.isFinite(length)) return fail();
      setDuration(length);
      onReady?.();
    },
    onPlay: () => {
      if (playing.current && playing.current !== player.current) playing.current.pause();
      playing.current = player.current;
    },
    onTimeUpdate: () => setTime(player.current?.currentTime ?? 0),
    onSeeked: () => setTime(player.current?.currentTime ?? 0),
    onPause: () => setTime(player.current?.currentTime ?? 0),
    ref: (node: HTMLMediaElement | null) => { player.current = node; },
  };
  return <section className="ar-media-pane" aria-label={label}>
    <strong>{label}</strong>
    {failed ? <p className="ar-warning" role="alert">This file could not be decoded. Ask for a new export.</p> :
      !url ? <p role="status">Opening file…</p> :
      kind === "image" ? <div className={"ar-image-window ar-" + background}>
        <button type="button" disabled={!save} className="ar-image" aria-label={save ? "Pin a spot on this image" : label}
          style={{ width: zoom + "%" }} onClick={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            if (!save || !rect.width || !rect.height) return;
            const norm = (v: number) => event.detail ? Math.min(1, Math.max(0, v)) : .5;
            save({ kind: "image", x: norm((event.clientX - rect.left) / rect.width), y: norm((event.clientY - rect.top) / rect.height) });
          }}>
          <img alt={label} style={{ imageRendering: pixelated ? "pixelated" : "auto" }} src={url} draggable={false} onLoad={onReady} onError={fail} />
          {anchor?.kind === "image" && <span ref={marker} className="ar-pin" aria-hidden="true"
            style={{ left: anchor.x * 100 + "%", top: anchor.y * 100 + "%" }} />}
        </button>
      </div> : <>
        {kind === "video" ? <video {...props} playsInline /> : <>
          <Waveform bytes={bytes} time={time} duration={duration} seek={seek} />
          <audio {...props} />
        </>}
        <div className="ar-row ar-tools">
          <label className="ar-check"><input type="checkbox" checked={loop} onChange={e => setLoop(e.target.checked)} />Loop</label>
          <span className="ar-grow" />
          {save && <button type="button" disabled={!duration} onClick={() => {
            const element = player.current;
            if (!element) return;
            element.pause();
            save({ kind: "time", seconds: element.currentTime });
          }}>Mark time · {time.toFixed(2)}s</button>}
        </div>
        {motion && save && duration > 0 && <Suspense fallback={<small>Opening timeline…</small>}>
          <VideoTimeline session={motion} playback={{
            duration, time, seek: seconds => { player.current?.pause(); seek(seconds); },
            mark: (seconds, label) => { player.current?.pause(); seek(seconds); save({ kind: "time", seconds }, label); },
          }} />
        </Suspense>}
        {anchor?.kind === "time" && duration > 0 && anchor.seconds > duration &&
          <small>This note is past the end of this version.</small>}
      </>}
  </section>;
}

type Media = { path: string; bytes: ArrayBuffer; label: string };

/** Compare two revisions without autoplay. Selecting an old note can locate a point without changing the draft. */
export default function ReviewMedia({ motion, main, reference, onReady, onError, anchor, save, sprite }: {
  motion?: MotionSession; sprite?: boolean; main: Media; reference?: Media; onReady: () => void; onError: () => void;
  anchor?: ReviewAnchor; save?: Props["save"];
}) {
  const [zoom, setZoom] = useState(100);
  const [pixelated, setPixelated] = useState(!!sprite);
  const [background, setBackground] = useState("grid");
  const playing = useRef<HTMLMediaElement | null>(null);
  const view = { zoom, pixelated, background, playing };
  return <>
    {reviewFormat(main.path)?.kind === "image" && <div className="ar-row ar-tools">
      <label>Zoom <select value={zoom} onChange={e => setZoom(Number(e.target.value))}>
        {[50, 100, 150, 200, 400].map(value => <option key={value} value={value}>{value === 100 ? "Fit width" : value + "%"}</option>)}
      </select></label>
      <label>Background <select value={background} onChange={e => setBackground(e.target.value)}>
        <option value="grid">Transparency</option><option value="white">Light</option><option value="black">Dark</option>
      </select></label>
      <label className="ar-check"><input type="checkbox" checked={pixelated} onChange={e => setPixelated(e.target.checked)} />Pixel art</label>
    </div>}
    <div className="ar-media-grid">
      {reference && <MediaPane {...reference} {...view} />}
      <MediaPane motion={motion} {...main} {...view} anchor={anchor} save={save} onReady={onReady} onError={onError} />
    </div>
  </>;
}
