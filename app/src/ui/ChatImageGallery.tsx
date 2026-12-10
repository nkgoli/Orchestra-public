/** UI-163/UI-123: browse the service-ordered generated images in cockpit.v1.schema.json through an injected authenticated byte loader. */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { ChatImageGalleryEntry, ChatImageGalleryProjection } from "@orchestra/schemas/wire";
import "./chat-image-gallery.css";

type Preview = { readonly key: string; readonly state: "loading" | "unavailable" | "ready"; readonly url?: string };

/** Selection is presentation-only; the service supplies image identity, order and position/count. Only the selected image owns bytes. */
export function ChatImageGallery({ gallery, loadImage, disabled = false }: {
  readonly gallery: ChatImageGalleryProjection;
  readonly loadImage: (image: ChatImageGalleryEntry, signal?: AbortSignal) => Promise<Blob | undefined>;
  readonly disabled?: boolean;
}) {
  const [selection, setSelection] = useState(() => ({ galleryId: gallery.galleryId, imageId: gallery.images[0]?.imageId }));
  const selected = (selection.galleryId === gallery.galleryId
    ? gallery.images.find((image) => image.imageId === selection.imageId) : undefined) ?? gallery.images[0];
  const key = selected === undefined ? "" : JSON.stringify([gallery.galleryId, selected.imageId, selected.contentDigest, selected.mediaType, selected.byteLength]);
  const [preview, setPreview] = useState<Preview>();
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const loadRef = useRef(loadImage);
  loadRef.current = loadImage;
  const ownedUrl = useRef<string | undefined>(undefined);
  const expandButton = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const swipe = useRef<{ pointerId: number; x: number; y: number } | undefined>(undefined);
  const visiblePreview = disabled || preview?.key !== key ? undefined : preview;

  useEffect(() => {
    setSelection({ galleryId: gallery.galleryId, imageId: selected?.imageId });
  }, [gallery.galleryId, selected?.imageId]);

  useEffect(() => {
    if (selected === undefined || disabled) { setPreview(undefined); return; }
    const abort = new AbortController();
    let active = true;
    let url: string | undefined;
    setPreview({ key, state: "loading" });
    // Identity/digest changes cancel the old read. A late result cannot create or replace a URL.
    void Promise.resolve().then(() => active ? loadRef.current(selected, abort.signal) : undefined).then((blob) => {
      if (!active) return;
      if (blob === undefined || blob.type !== selected.mediaType || blob.size !== selected.byteLength || typeof URL.createObjectURL !== "function") {
        setPreview({ key, state: "unavailable" });
        return;
      }
      url = URL.createObjectURL(blob);
      ownedUrl.current = url;
      setPreview({ key, state: "ready", url });
    }).catch(() => { if (active) setPreview({ key, state: "unavailable" }); });
    return () => {
      active = false;
      abort.abort();
      if (url !== undefined && ownedUrl.current === url) {
        URL.revokeObjectURL(url);
        ownedUrl.current = undefined;
      }
    };
  }, [key, disabled, retry]);

  useEffect(() => {
    if (!expanded) return;
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLButtonElement>("[data-image-gallery-close]")?.focus();
    return () => {
      if (element.open) element.close();
      if (expandButton.current?.isConnected) expandButton.current.focus();
    };
  }, [expanded]);

  const select = (index: number) => {
    const image = gallery.images[index];
    if (image !== undefined) setSelection({ galleryId: gallery.galleryId, imageId: image.imageId });
  };
  const move = (direction: -1 | 1) => {
    if (selected === undefined || gallery.images.length < 2) return;
    const index = gallery.images.findIndex((image) => image.imageId === selected.imageId);
    select((index + direction + gallery.images.length) % gallery.images.length);
  };
  const navigate = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape" && expanded) { event.preventDefault(); event.stopPropagation(); setExpanded(false); return; }
    if (event.key === "ArrowLeft") move(-1);
    else if (event.key === "ArrowRight") move(1);
    else if (event.key === "Home") select(0);
    else if (event.key === "End") select(gallery.images.length - 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const startSwipe = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") swipe.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const finishSwipe = (event: PointerEvent<HTMLDivElement>) => {
    const start = swipe.current;
    swipe.current = undefined;
    if (start === undefined || start.pointerId !== event.pointerId) return;
    const horizontal = event.clientX - start.x;
    const vertical = event.clientY - start.y;
    if (Math.abs(horizontal) >= 48 && Math.abs(horizontal) > Math.abs(vertical) * 1.2) move(horizontal < 0 ? 1 : -1);
  };
  const decodeFailed = () => {
    // A discarded image's late decode event cannot invalidate its replacement.
    if (visiblePreview?.url === undefined || ownedUrl.current !== visiblePreview.url) return;
    URL.revokeObjectURL(visiblePreview.url);
    ownedUrl.current = undefined;
    setPreview({ key, state: "unavailable" });
  };
  const canvas = (
    <div className="chat-image-gallery__canvas" onPointerDown={startSwipe} onPointerUp={finishSwipe}
      onPointerCancel={() => { swipe.current = undefined; }} aria-busy={!disabled && visiblePreview?.state === "loading"}>
      {selected === undefined ? <p>No generated images are available.</p>
        : disabled ? <p role="status">Image preview unavailable while disconnected.</p>
          : visiblePreview?.state === "ready" && visiblePreview.url !== undefined
            ? <img key={key} src={visiblePreview.url} alt={`Generated image: ${selected.safeName}`} decoding="async" draggable={false} onError={decodeFailed} />
            : visiblePreview?.state === "unavailable" ? <div className="chat-image-gallery__unavailable" role="status">
              <span>Image preview unavailable.</span>
              <button className="chat-image-gallery__button" type="button" onClick={() => setRetry((value) => value + 1)}>Retry preview</button>
            </div> : <p role="status">Loading image…</p>}
    </div>
  );
  const controls = (inDialog: boolean) => (
    <div className="chat-image-gallery__controls">
      <div className="chat-image-gallery__transport" role="group" aria-label="Image navigation">
        <button className="chat-image-gallery__button" type="button" aria-label="Previous image" title="Previous image (Left arrow)" disabled={gallery.images.length < 2} onClick={() => move(-1)}><TransportIcon kind="previous" /></button>
        <span className="chat-image-gallery__position" aria-live="polite" aria-atomic="true">{selected?.position ?? 0} / {gallery.totalCount}</span>
        <button className="chat-image-gallery__button" type="button" aria-label="Next image" title="Next image (Right arrow)" disabled={gallery.images.length < 2} onClick={() => move(1)}><TransportIcon kind="next" /></button>
      </div>
      {inDialog ? <button type="button" className="chat-image-gallery__button chat-image-gallery__expand" data-image-gallery-close aria-label="Close expanded image" title="Close (Escape)" onClick={() => setExpanded(false)}><TransportIcon kind="close" /></button>
        : <button ref={expandButton} type="button" className="chat-image-gallery__button chat-image-gallery__expand" aria-label="Expand image" title="Expand image" disabled={selected === undefined} onClick={() => setExpanded(true)}><TransportIcon kind="expand" /></button>}
    </div>
  );

  return <section className="chat-image-gallery" role="region" aria-roledescription="carousel" aria-label="Generated images"
    tabIndex={0} aria-keyshortcuts="ArrowLeft ArrowRight Home End" onKeyDown={navigate}>
    <header className="chat-image-gallery__header"><span>Generated image</span><span title={selected?.safeName}>{selected?.safeName}</span></header>
    {expanded ? <div className="chat-image-gallery__canvas" aria-hidden="true" /> : canvas}
    {controls(false)}
    <dialog ref={dialog} className="chat-image-gallery__dialog" aria-label="Expanded generated image" aria-modal="true"
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); setExpanded(false); }}>
      {expanded && <><header className="chat-image-gallery__header"><span>Generated image</span><span title={selected?.safeName}>{selected?.safeName}</span></header>{canvas}{controls(true)}</>}
    </dialog>
  </section>;
}

/** Fixed transport glyphs carry no tool-generated markup or network dependency. */
function TransportIcon({ kind }: { readonly kind: "previous" | "next" | "expand" | "close" }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
    {kind === "previous" ? <><path d="M7 6v12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /><path d="m18 6-9 6 9 6V6Z" fill="currentColor" /></>
      : kind === "next" ? <><path d="M17 6v12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /><path d="m6 6 9 6-9 6V6Z" fill="currentColor" /></>
        : kind === "expand" ? <path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          : <path d="m6 6 12 12M18 6 6 18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
  </svg>;
}
