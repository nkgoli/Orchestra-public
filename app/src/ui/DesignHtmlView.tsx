/**
 * ADR-404 (UI-175, NFR-SEC-001): an HTML design's screen in Design mode. The desktop shell shows it in the isolated design view, a
 * separate native WebView with scripts off that paints above this window; the element here is only the measured hole it docks
 * into, kept clear of the chat floating over the canvas wherever the human puts it (ADR-406). The view follows the design's
 * links as the human clicks them and reports each screen, so the screen bar follows it. Without the native view, the screen
 * shows as the picture Orchestra draws. The design view link is a capability: it goes to the native view only and is never
 * shown, stored or logged.
 */
import { useEffect, useRef, useState } from "react";
import type { ProjectDesignViewLink } from "../core/project-designs.js";
import type { DesignScreenElements, PointableElement } from "../core/pointing.js";
import { PointPicker } from "./PointPicker.js";
import type { DeliveryPreviewWebviewBounds, DesignViewWebviewPort } from "../shell/ports.js";
import { DESIGN_DEVICE_WIDTHS, type DesignPreviewDevice } from "./design-catalog.js";
import { CHAT_MOVED_EVENT } from "./CanvasChat.js";

/** Each mounted view is a session of its own, so a layout from an earlier one never moves the current view. */
let viewSessions = 0;
/** A link this close to expiring is renewed before the view opens another screen with it. */
const RENEW_BEFORE_MS = 60_000;
/** Space kept between the view and the floating chat, and around a device narrower than the canvas. */
const GAP = 8;
const MIN_ZOOM = 0.25;

export interface DesignHtmlViewProps {
  readonly projectId: string;
  readonly name: string;
  readonly revision: number;
  readonly screen: { readonly id: string; readonly title: string };
  /** Web fills the canvas; Desktop, Tablet and Phone lay out at their width, drawn smaller to fit (ADR-402). */
  readonly device: DesignPreviewDevice;
  readonly link?: (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => Promise<ProjectDesignViewLink>;
  readonly image?: (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => Promise<Blob>;
  readonly webview?: DesignViewWebviewPort;
  /** True while a shell dialog or menu is open: the native view hides rather than paint above it. */
  readonly obscured?: boolean;
  /** Changes as the chat minimizes and opens, so the view lays out around it again. */
  readonly dockHidden?: boolean;
  /** The screen the human reached by following a link in the view; undefined for the design's first. */
  readonly onFollow?: (screenId: string | undefined) => void;
  /** ADR-498: the screen's elements, placed on its picture; with `pointing`, the picture and its elements show instead of the live view. */
  readonly elements?: (request: { readonly revision: number; readonly screen: string }, signal: AbortSignal) => Promise<DesignScreenElements>;
  readonly pointing?: boolean;
  /** The path of the element pointed at on this screen, if any. */
  readonly pointed?: string | undefined;
  readonly onPoint?: (element: PointableElement | undefined) => void;
  /** Escape in the picture: back to the live view. */
  readonly onPointDone?: () => void;
}

/** The grant a link carries: the capability address without its screen, for one project's design revision, until it expires. */
interface Grant {
  readonly key: string;
  readonly base: string;
  readonly expiresAtMs: number;
}

/** What the view shows: the revision and the screen of its page, and when the grant it moves within runs out. */
interface Shown {
  readonly key?: string;
  readonly expiresAtMs?: number;
  readonly screen?: string | undefined;
}

/** Whether a grant still serves this revision long enough to open a screen with it. */
function usable(grant: Grant | undefined, key: string): grant is Grant {
  return grant !== undefined && grant.key === key && grant.expiresAtMs - Date.now() > RENEW_BEFORE_MS;
}

/** Docks the isolated design view, or shows the screen's picture where there is none. */
export function DesignHtmlView({ projectId, name, revision, screen, device, link, image, webview, obscured = false, dockHidden, onFollow, elements,
  pointing: pointingAsked = false, pointed, onPoint, onPointDone }: DesignHtmlViewProps) {
  // ADR-498: pointing needs the screen's picture and its elements; the native view gives way to them while it lasts.
  const pointing = pointingAsked && image !== undefined && elements !== undefined && onPoint !== undefined;
  const [session] = useState(() => (viewSessions += 1));
  const host = useRef<HTMLDivElement>(null);
  const key = `${projectId}\n${name}:${revision}`;
  const [grant, setGrant] = useState<Grant>();
  const grantRef = useRef(grant);
  grantRef.current = grant;
  // Asks for a fresh grant after a failed one: Retry.
  const [renewal, setRenewal] = useState(0);
  // Opens the screen again: the listener refused a page the view asked for after its grant ran out.
  const [reload, setReload] = useState(0);
  const [problem, setProblem] = useState<"unavailable" | "failed">();
  const [nativeFailed, setNativeFailed] = useState(false);
  // Counts finished opens, so the view is laid out again once it exists.
  const [openings, setOpenings] = useState(0);
  const shown = useRef<Shown>({});
  const follow = useRef(onFollow);
  follow.current = onFollow;
  const live = webview !== undefined && !nativeFailed;
  const current = usable(grant, key) ? grant : undefined;

  // A grant for this revision; moving between its screens keeps it, and the screen rides on it only for its first page. One that
  // is running out is renewed on the next render, and the page already showing stays as it is.
  useEffect(() => {
    if (!live || usable(grantRef.current, key)) return;
    if (link === undefined) { setNativeFailed(true); return; }
    const abort = new AbortController();
    setProblem(undefined);
    link({ revision, screen: screen.id }, abort.signal).then((made) => {
      if (abort.signal.aborted) return;
      setGrant({ key, base: made.url.slice(0, made.url.indexOf("?")), expiresAtMs: made.expiresAtMs });
    }, (error: unknown) => {
      if (abort.signal.aborted) return;
      setProblem(error instanceof Error && error.message === "DESIGN_RENDER_UNAVAILABLE" ? "unavailable" : "failed");
    });
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, key, link, renewal, current === undefined]);

  // The view's reports of the screens it loads, as the human follows the design's links. A page loaded after the grant the view
  // moves within ran out was refused by the listener, so it opens again with a fresh grant.
  useEffect(() => {
    if (webview === undefined) return;
    return webview.subscribeScreens((event) => {
      if (event.projectId !== projectId || event.sessionGeneration !== session) return;
      const before = shown.current;
      if (before.expiresAtMs !== undefined && before.expiresAtMs <= Date.now()) {
        shown.current = {};
        setReload((value) => value + 1);
      } else {
        shown.current = { ...before, screen: event.screen };
      }
      follow.current?.(event.screen);
    });
  }, [webview, projectId, session]);

  // Opens the screen in the view. A screen of this revision already showing is not loaded again: one the human reached by a link,
  // and one whose grant was renewed while they read it.
  const ready = live && current !== undefined;
  useEffect(() => {
    if (!ready || webview === undefined || current === undefined || host.current === null) return;
    if (shown.current.key === current.key && shown.current.screen === screen.id) return;
    const placed = placement(host.current, device);
    if (placed === undefined) return;
    shown.current = { key: current.key, expiresAtMs: current.expiresAtMs, screen: screen.id };
    webview.open({ projectId, sessionGeneration: session, url: `${current.base}?screen=${screen.id}`, ...placed })
      .then(() => setOpenings((value) => value + 1), () => { shown.current = {}; setNativeFailed(true); });
    // Device, dock and dialogs only lay the view out again, below; they never reload it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, webview, projectId, session, current?.base, screen.id, reload]);

  // Lays the view out at the device's width, kept clear of the floating chat. It hides under dialogs, and while a problem with its
  // grant says why its screens do not open.
  const opened = live && openings > 0;
  useEffect(() => {
    if (!opened || webview === undefined) return;
    let frame: number | undefined;
    const layout = (): void => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const placed = host.current === null ? undefined : placement(host.current, device);
        void webview.layout({ projectId, sessionGeneration: session, ...(placed ?? { bounds: { x: 0, y: 0, width: 1, height: 1 }, zoom: 1 }),
          visible: placed !== undefined && !obscured && problem === undefined && !pointing }).catch(() => undefined);
      });
    };
    layout();
    const resize = new ResizeObserver(layout);
    if (host.current !== null) {
      resize.observe(host.current);
      const dock = dockElement(host.current);
      if (dock !== undefined) resize.observe(dock);
    }
    window.addEventListener("resize", layout);
    window.addEventListener("scroll", layout, true);
    // ADR-406: the chat moves as the human drags it, without changing size.
    window.addEventListener(CHAT_MOVED_EVENT, layout);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener("resize", layout);
      window.removeEventListener("scroll", layout, true);
      window.removeEventListener(CHAT_MOVED_EVENT, layout);
    };
  }, [opened, openings, webview, projectId, session, device, obscured, dockHidden, problem, pointing]);

  // The view closes with Design mode, another design, another project, or when it shows the picture instead.
  useEffect(() => {
    if (webview === undefined || nativeFailed) return;
    return () => { void webview.close(projectId).catch(() => undefined); };
  }, [webview, projectId, nativeFailed]);

  const pointer = pointing ? <DesignScreenPointer revision={revision} screen={screen} image={image} elements={elements} pointed={pointed} onPoint={onPoint}
    {...(onPointDone === undefined ? {} : { onPointDone })} /> : undefined;
  if (!live) return pointer === undefined ? <DesignScreenPicture name={name} revision={revision} screen={screen} device={device} image={image} />
    : <div className="design-html-view design-html-view--picture">{pointer}</div>;
  return (
    <div ref={host} className="design-html-view" aria-label={`${screen.title}, the live design`}>
      {pointer !== undefined ? pointer : problem === "unavailable" ? <p className="design-html-view__state" role="status">Showing HTML designs needs Orchestra’s browser, which isn’t set up on this computer.</p>
        : problem === "failed" ? <p className="design-html-view__state" role="alert">Couldn’t open this design. <button type="button" onClick={() => { setProblem(undefined); setRenewal((value) => value + 1); }}>Retry</button></p>
        : <p className="design-html-view__state" role="status">Opening the design…</p>}
    </div>
  );
}

/** ADR-498: the screen's picture and the elements on it to point at, read together so every box sits on what was drawn. */
function DesignScreenPointer({ revision, screen, image, elements, pointed, onPoint, onPointDone }: {
  readonly revision: number;
  readonly screen: { readonly id: string; readonly title: string };
  readonly image: NonNullable<DesignHtmlViewProps["image"]>;
  readonly elements: NonNullable<DesignHtmlViewProps["elements"]>;
  readonly pointed: string | undefined;
  readonly onPoint: NonNullable<DesignHtmlViewProps["onPoint"]>;
  readonly onPointDone?: () => void;
}) {
  const [drawn, setDrawn] = useState<{ readonly url: string; readonly map: DesignScreenElements } | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setDrawn(undefined);
    const abort = new AbortController();
    let made: string | undefined;
    Promise.all([image({ revision, screen: screen.id }, abort.signal), elements({ revision, screen: screen.id }, abort.signal)]).then(([picture, map]) => {
      if (abort.signal.aborted) return;
      made = URL.createObjectURL(picture);
      setDrawn({ url: made, map });
    }, () => { if (!abort.signal.aborted) setDrawn(null); });
    return () => {
      abort.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [image, elements, revision, screen.id, attempt]);
  if (drawn === undefined) return <p className="design-html-view__state" role="status">Finding what you can point at on {screen.title}…</p>;
  if (drawn === null) {
    return <p className="design-html-view__state" role="alert">Couldn’t draw this screen to point at. <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></p>;
  }
  return <PointPicker imageUrl={drawn.url} width={drawn.map.width} height={drawn.map.height} elements={drawn.map.elements} title={screen.title}
    selected={pointed} onPick={onPoint} {...(onPointDone === undefined ? {} : { onDone: onPointDone })} />;
}

/** ADR-404: the screen as Orchestra draws it, where the isolated view is not available, such as outside the desktop app. */
function DesignScreenPicture({ name, revision, screen, device, image }: Pick<DesignHtmlViewProps, "name" | "revision" | "screen" | "device" | "image">) {
  const [url, setUrl] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (image === undefined) return;
    setUrl(undefined);
    const abort = new AbortController();
    let made: string | undefined;
    image({ revision, screen: screen.id }, abort.signal).then((picture) => {
      if (abort.signal.aborted) return;
      made = URL.createObjectURL(picture);
      setUrl(made);
    }, (error: unknown) => {
      if (abort.signal.aborted) return;
      setUnavailable(error instanceof Error && error.message === "DESIGN_RENDER_UNAVAILABLE");
      setUrl(null);
    });
    return () => {
      abort.abort();
      if (made !== undefined) URL.revokeObjectURL(made);
    };
  }, [image, name, revision, screen.id, attempt]);
  const width = device === "web" ? undefined : DESIGN_DEVICE_WIDTHS[device];
  return (
    <div className="design-html-view design-html-view--picture">
      {image === undefined || unavailable
        ? <p className="design-html-view__state" role="status">Showing HTML designs needs Orchestra’s browser, which isn’t set up on this computer.</p>
        : url === undefined ? <p className="design-html-view__state" role="status">Drawing {screen.title}…</p>
        : url === null ? <p className="design-html-view__state" role="alert">Couldn’t draw this screen. <button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></p>
        : (
          <figure className="design-html-view__figure">
            <img src={url} alt={`${screen.title}, as designed`} {...(width === undefined ? {} : { style: { width: `min(100%, ${width}px)` } })} />
            <figcaption>{screen.title} · a picture of the design; the desktop app shows it live.</figcaption>
          </figure>
        )}
    </div>
  );
}

/** The chat window floating over Design mode's canvas, which keeps its size as it moves (ADR-406). */
function dockElement(host: HTMLElement): HTMLElement | undefined {
  return host.closest(".factory-workspace__stage")?.querySelector<HTMLElement>(":scope > .factory-workspace__content") ?? undefined;
}

/** What the native view must keep clear of: the floating chat window, or its bubble, which a native surface would paint over. */
function keepClear(host: HTMLElement): DOMRect[] {
  const bubble = host.closest(".factory-workspace__stage")?.querySelector<HTMLElement>(":scope > .canvas-chat__bubble") ?? undefined;
  return [dockElement(host), bubble].flatMap((element) => {
    const rect = element?.getBoundingClientRect();
    return rect !== undefined && rect.width > 0 && rect.height > 0 ? [rect] : [];
  });
}

interface Area { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }

/** The area beside a rectangle anywhere over it: the side, left, right, above or below, that keeps the most of it. */
function around(area: Area, clear: Area): Area {
  if (clear.left >= area.right || clear.right <= area.left || clear.top >= area.bottom || clear.bottom <= area.top) return area;
  const sides: readonly Area[] = [
    { ...area, right: Math.min(area.right, clear.left - GAP) },
    { ...area, left: Math.max(area.left, clear.right + GAP) },
    { ...area, bottom: Math.min(area.bottom, clear.top - GAP) },
    { ...area, top: Math.max(area.top, clear.bottom + GAP) },
  ];
  const kept = (value: Area): number => Math.max(0, value.right - value.left) * Math.max(0, value.bottom - value.top);
  return sides.reduce((best, side) => kept(side) > kept(best) ? side : best);
}

/**
 * Where the view goes and how far it is drawn down: Web fills the clear area at full size; a device lays out at its width, centred,
 * drawn smaller to fit and never larger.
 */
export function placement(host: HTMLElement, device: DesignPreviewDevice): { readonly bounds: DeliveryPreviewWebviewBounds; readonly zoom: number } | undefined {
  const rect = host.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1 || rect.bottom <= 0 || rect.right <= 0) return undefined;
  let area: Area = { left: Math.max(0, rect.left), top: Math.max(0, rect.top), right: rect.right, bottom: rect.bottom };
  for (const clear of keepClear(host)) area = around(area, clear);
  const width = area.right - area.left;
  const height = area.bottom - area.top;
  if (width < 1 || height < 1) return undefined;
  if (device === "web") return { bounds: { x: area.left, y: area.top, width, height }, zoom: 1 };
  const designWidth = DESIGN_DEVICE_WIDTHS[device];
  const zoom = Math.max(MIN_ZOOM, Math.min(1, Math.floor(((width - 2 * GAP) / designWidth) * 1_000) / 1_000));
  const drawn = Math.min(width, designWidth * zoom);
  return { bounds: { x: area.left + (width - drawn) / 2, y: area.top, width: drawn, height }, zoom };
}
