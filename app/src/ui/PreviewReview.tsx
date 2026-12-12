/** Local, user-initiated review of a single visible frame. The original bytes never enter the composer. */
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { PreviewDesigns, PreviewInViewContext } from "./point-context.js";
import { PreviewDesignReference } from "./PreviewDesignReference.js";
import { drawReview, imageBounds, rectangle, type Mark, type Position, type Tool } from "./preview-markup.js";
import "./preview-review.css";

interface Props {
  readonly frame: Blob | undefined;
  readonly at: number;
  readonly revision: string | undefined;
}

const tools: readonly Tool[] = ["Highlight", "Redact", "Crop"];
const clamp = (value: number, max: number) => Math.max(0, Math.min(Math.round(value), max));

export default function PreviewReview({ frame, at, revision }: Props) {
  const [manual, setManual] = useState<File>();
  const [image, setImage] = useState<ImageBitmap | null>();
  const source = manual ?? frame;
  useEffect(() => {
    let active = true;
    let loaded: ImageBitmap | undefined;
    setImage(undefined);
    if (source === undefined || source.size > 16 * 1024 * 1024 || !["image/png", "image/jpeg"].includes(source.type)) {
      setImage(null);
      return;
    }
    void (async () => {
      const bitmap = await createImageBitmap(source);
      if (!active || !bitmap.width || !bitmap.height || bitmap.width > 8192 || bitmap.height > 8192 ||
        bitmap.width * bitmap.height > 16_777_216) {
        bitmap.close();
        if (active) setImage(null);
        return;
      }
      loaded = bitmap;
      setImage(bitmap);
    })().catch(() => { if (active) setImage(null); });
    return () => { active = false; loaded?.close(); };
  }, [source]);
  const [compare, setCompare] = useState(false);
  const live = manual === undefined;
  return <section className="frame-review" aria-label="Annotate Preview">
    <header className="frame-review__bar">
      <strong>Review locally</strong>
      <button type="button" aria-pressed={compare} onClick={() => setCompare(!compare)}>Compare design</button>
    </header>
    <div className="frame-review__pair" data-compare={compare}>
      {compare && <PreviewDesignReference />}
      {image === undefined ? <p role="status">Opening image…</p> : image === null
        ? <div>
          <p role="status">{live ? "The visible Preview could not be captured." : "This screenshot could not be opened."}</p>
          <label>Choose a manual screenshot
            <input type="file" accept="image/png,image/jpeg" onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) setManual(file);
              event.target.value = "";
            }} />
          </label>
          <p>PNG or JPEG, up to 16 MiB and 16 megapixels. No page will be reloaded.</p>
        </div>
        : <Editor image={image} live={live} label={live ? "Visible Preview · " + new Date(at).toLocaleTimeString()
          + (revision ? " · output " + revision.slice(0, 10) : "") : "Manual screenshot"} />}
    </div>
  </section>;
}

function Editor({ image, label, live }: { image: ImageBitmap; label: string; live: boolean }) {
  const report = useContext(PreviewInViewContext);
  const { attach } = useContext(PreviewDesigns);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [tool, setTool] = useState<Tool>("Highlight");
  const [marks, setMarks] = useState<Mark[]>([]);
  const [drag, setDrag] = useState<Mark>();
  const origin = useRef<Position | undefined>(undefined);
  const [cursor, setCursor] = useState<Position>();
  const [staged, setStaged] = useState(false);
  const [encoding, setEncoding] = useState(false);
  const [error, setError] = useState("");
  const bounds = imageBounds(image, marks);
  const token = useRef<symbol | undefined>(undefined);
  const discard = () => {
    token.current = undefined;
    report?.(undefined);
    setStaged(false);
    setError("");
    setEncoding(false);
  };
  useLayoutEffect(() => () => { token.current = undefined; report?.(undefined); }, [report]);
  useLayoutEffect(() => {
    if (canvas.current && !drawReview(canvas.current, image, marks, drag)) setError("This image cannot be edited here.");
  }, [image, marks, drag]);
  const clearDrag = () => { origin.current = undefined; setDrag(undefined); setCursor(undefined); };
  const coordinate = (event: PointerEvent<HTMLCanvasElement>): Position => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: bounds.x + clamp((event.clientX - rect.left) * bounds.width / rect.width, bounds.width),
      y: bounds.y + clamp((event.clientY - rect.top) * bounds.height / rect.height, bounds.height),
    };
  };
  const finish = (end: Position) => {
    if (origin.current) {
      const mark = rectangle(origin.current, end, tool);
      if (mark.width >= 2 && mark.height >= 2) {
        discard();
        setMarks([...marks, mark]);
      }
    }
    clearDrag();
  };
  const keyboard = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === "Escape") { clearDrag(); return; }
    const current = cursor ?? { x: bounds.x, y: bounds.y };
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (origin.current) finish(current);
      else { discard(); origin.current = current; setCursor(current); }
    } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      const step = event.shiftKey ? 1 : 10;
      const next = {
        x: bounds.x + clamp(current.x - bounds.x + (event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0), bounds.width),
        y: bounds.y + clamp(current.y - bounds.y + (event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0), bounds.height),
      };
      setCursor(next);
      if (origin.current) setDrag(rectangle(origin.current, next, tool));
    }
  };
  const stage = () => {
    if (!report || !canvas.current || origin.current || encoding || staged || error) return;
    const key = Symbol();
    token.current = key;
    setEncoding(true);
    canvas.current.toBlob((png) => {
      if (token.current !== key) return;
      setEncoding(false);
      if (!png) { setError("Could not prepare the image. Try cropping it."); return; }
      const frame = new File([png], live ? "preview-review.png" : "manual-screenshot.png", { type: "image/png" });
      setStaged(true);
      report({
        key: "preview-frame:" + crypto.randomUUID(),
        label: (live ? "Preview image" : "Manual screenshot") + " · " + bounds.width + " × " + bounds.height,
        subject: "the reviewed image", privateImage: true,
        prepare: async () => token.current === key
          ? { frame, sent: () => { if (token.current === key) discard(); } }
          : { refused: "The Preview image changed. Review and attach it again." },
      });
    }, "image/png");
  };
  return <figure>
    <div>
      <div className="frame-review__bar">
        {tools.map((item) => <button type="button" key={item} aria-pressed={tool === item}
          onClick={() => { clearDrag(); setTool(item); }}>{item}</button>)}
        <button type="button" disabled={!marks.length} onClick={() => {
          clearDrag(); discard(); setMarks(marks.slice(0, -1));
        }}>Undo</button>
      </div>
      <p>Drag a rectangle, or use arrow keys and Enter to set two corners. Esc cancels.</p>
    </div>
    <figcaption>{label} · {image.width} × {image.height} px
      {(bounds.width !== image.width || bounds.height !== image.height) && " · cropped to " + bounds.width + " × " + bounds.height}
    </figcaption>
    <div>
      <div className="frame-review__marking">
      <canvas ref={canvas} tabIndex={0} aria-label={tool + " image area. Use arrows to move, Shift for one pixel, Enter to mark two corners."}
        onKeyDown={keyboard} onBlur={clearDrag}
        onPointerDown={(event) => {
          if (event.button !== 0 || origin.current) return;
          discard();
          event.currentTarget.setPointerCapture(event.pointerId);
          origin.current = coordinate(event);
        }}
        onPointerMove={(event) => {
          if (origin.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
            setDrag(rectangle(origin.current, coordinate(event), tool));
          }
        }}
        onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) finish(coordinate(event)); }}
        onPointerCancel={clearDrag} onLostPointerCapture={clearDrag} />
      {cursor && <svg viewBox={"0 0 " + bounds.width + " " + bounds.height} aria-hidden="true">
        <circle cx={cursor.x - bounds.x} cy={cursor.y - bounds.y} r={Math.max(6, bounds.width / 70)}
          fill="#185de0" stroke="#ffffff" strokeWidth={2} />
      </svg>}
      </div>
      <p role="status">{cursor && "Cursor " + cursor.x + ", " + cursor.y + ". "}{marks.length} {marks.length === 1 ? "edit" : "edits"}
        {marks.length > 0 && " · Last edit — " + marks.at(-1)!.tool}</p>
      {error && <p role="alert">{error}</p>}
      {report && attach ? <>
        <button type="button" className="frame-review__action" disabled={encoding || !!error || !!drag}
          onClick={staged ? discard : stage}>
          {staged ? "Remove from draft" : encoding ? "Preparing…" : "Attach to chat"}
        </button>
        <p role="status">{staged
          ? "Add a message and press Send in Project Chat. Closing this review or editing the image removes it from the draft."
          : "Redact private details first. Only the marked image is attached, and only when you send your message."}</p>
      </> : <p>Image attachments are unavailable in this view.</p>}
    </div>
  </figure>;
}
