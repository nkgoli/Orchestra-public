/**
 * ADR-406: in the Mind map, Design and Plan steps the conversation floats over the canvas as a window. Its
 * top bar drags it, its Move handle also takes the arrow keys, and Minimize shrinks it into a chat bubble
 * that drags too and opens it again. Its place is where it sits across and down the canvas's free space, so
 * it stays inside as the canvas changes size. The bubble's dot shows that the service projects something
 * waiting on the human (UI-157). Elsewhere the conversation is as it was; either way its element stays the
 * same, so the chat and its draft stay mounted.
 */
import { lazy, Suspense, useEffect, useId, useRef, type ComponentProps, type CSSProperties, type KeyboardEvent,
  type PointerEvent, type ReactNode } from "react";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { planAttention } from "../core/project-plan.js";
import { ChatGlyph } from "./plan-glyphs.js";

const PlanDockViews = lazy(() => import("./PlanDockViews.js"));

/** Where the chat sits across and down the canvas's free space: 0 at the left or top edge, 1 at the right or bottom. */
export interface ChatPlace {
  readonly x: number;
  readonly y: number;
}

/** The lower right, where the chat first opens. */
export const DEFAULT_CHAT_PLACE: ChatPlace = { x: 1, y: 1 };

/** The floating chat in the three steps: minimized or not, and its place. */
export interface CanvasChatDock {
  readonly hidden: boolean;
  readonly onHiddenChange: (hidden: boolean) => void;
  readonly place: ChatPlace;
  readonly onPlaceChange: (place: ChatPlace) => void;
}

/** Sent on the window whenever the floating chat moves, minimizes or opens, for what must keep clear of it (ADR-404). */
export const CHAT_MOVED_EVENT = "orchestra:chat-moved";

/** The space kept between the chat and the canvas's edges, `--chat-gap` in the styles. */
const GAP = 16;
/** How far one arrow key moves the chat, and with Shift. */
const STEP = 24;
const BIG_STEP = 120;
/** A press that moves less than this is a click. */
const CLICK_SLOP = 4;
/** The bar's own controls keep their presses; the Move handle drags. */
const CONTROLS = "button, a, input, textarea, select, summary, [role='menuitem']";

const clamp = (value: number): number => Math.min(1, Math.max(0, value));

/** A place read back from storage, or nothing when it is not one. */
export function chatPlace(value: unknown): ChatPlace | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { x, y } = value as { readonly x?: unknown; readonly y?: unknown };
  return typeof x === "number" && typeof y === "number" && x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : undefined;
}

/** The place for a box of this size at a left and top within the canvas; an axis with no free space keeps its place. */
export function placeAt(canvas: { readonly width: number; readonly height: number }, size: { readonly width: number; readonly height: number },
  left: number, top: number, current: ChatPlace): ChatPlace {
  const freeX = canvas.width - size.width - 2 * GAP;
  const freeY = canvas.height - size.height - 2 * GAP;
  return { x: freeX > 0 ? clamp((left - GAP) / freeX) : current.x, y: freeY > 0 ? clamp((top - GAP) / freeY) : current.y };
}

/** Whether the service projects something waiting on the human: a phase review, a plan change, their own task, an Agent question or a takeover. */
export function waitsOnHuman(cockpit: ProjectCockpitProjection): boolean {
  return planAttention(cockpit.workHierarchy?.plan, cockpit.humanWaitDefaults).waiting > 0 || (cockpit.agentQuestions?.length ?? 0) > 0
    || cockpit.workHierarchy?.items.some((item) => item.takeover !== undefined || item.recovery === "needsYou") === true;
}

/** Six dots in two columns: the window's Move handle. */
function GripGlyph() {
  return (
    <svg className="canvas-chat__glyph" width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="6" cy="4" r="1.2" /><circle cx="10" cy="4" r="1.2" /><circle cx="6" cy="8" r="1.2" />
      <circle cx="10" cy="8" r="1.2" /><circle cx="6" cy="12" r="1.2" /><circle cx="10" cy="12" r="1.2" />
    </svg>
  );
}

/** A low dash: Minimize. */
function MinimizeGlyph() {
  return (
    <svg className="canvas-chat__glyph" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" aria-hidden="true"><path d="M4 11.5h8" /></svg>
  );
}

/** The conversation's frame: as it was outside the three steps, a floating window or its bubble inside them. */
export function CanvasChat({ floating, hidden, dock, cockpit, views, children }: {
  /** The Mind map, Design or Plan step, where the chat floats. */
  readonly floating: boolean;
  /** Code mode hides the conversation. */
  readonly hidden: boolean;
  readonly dock: CanvasChatDock;
  readonly cockpit: ProjectCockpitProjection;
  /** The Chat and Activity switch for the window's bar, once the project has its Agent. */
  readonly views?: ComponentProps<typeof PlanDockViews> | undefined;
  readonly children: ReactNode;
}) {
  const id = useId();
  const canvas = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLButtonElement>(null);
  // A press on the bar or the bubble: where it started, the box it moves, and where it has moved it so far.
  const press = useRef<{ readonly pointer: number; readonly x: number; readonly y: number; readonly box: DOMRect; readonly area: DOMRect;
    readonly element: HTMLElement; next?: ChatPlace }>(undefined);
  // The bubble's click that ends a drag does not open the chat.
  const dragged = useRef(false);
  // Where the keyboard goes once the human's Minimize or bubble has done its work: the bubble, or back into the window.
  const focusNext = useRef<"bubble" | "window">(undefined);
  const minimized = floating && dock.hidden && !hidden;

  // What keeps clear of the chat lays out again once it settles somewhere new.
  useEffect(() => {
    if (floating) window.dispatchEvent(new Event(CHAT_MOVED_EVENT));
  }, [floating, minimized, dock.place.x, dock.place.y]);

  // The control the human used goes away, so the keyboard follows the chat: to the bubble, or to the message box.
  useEffect(() => {
    const next = focusNext.current;
    focusNext.current = undefined;
    if (next === "bubble" && minimized) bubble.current?.focus();
    // A message box that cannot take a message yet leaves the keyboard on the window's Minimize.
    if (next === "window" && !minimized) (frame.current?.querySelector<HTMLElement>("textarea:not(:disabled)") ?? frame.current?.querySelector<HTMLElement>(".canvas-chat__minimize"))?.focus();
  }, [minimized]);

  const start = (event: PointerEvent<HTMLElement>, element: HTMLElement | null): void => {
    dragged.current = false;
    if (event.button !== 0 || element === null || canvas.current === null) return;
    const control = (event.target as Element).closest(CONTROLS);
    if (control !== null && control !== event.currentTarget && !control.classList.contains("canvas-chat__grip")) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    press.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, box: element.getBoundingClientRect(),
      area: canvas.current.getBoundingClientRect(), element };
  };
  const move = (event: PointerEvent<HTMLElement>): void => {
    const held = press.current;
    if (held === undefined || held.pointer !== event.pointerId) return;
    const dx = event.clientX - held.x;
    const dy = event.clientY - held.y;
    if (held.next === undefined && Math.abs(dx) + Math.abs(dy) < CLICK_SLOP) return;
    held.next = placeAt(held.area, held.box, held.box.left - held.area.left + dx, held.box.top - held.area.top + dy, dock.place);
    // The box follows the pointer without a render; the place is recorded once, when the press ends.
    held.element.style.setProperty("--chat-x", String(held.next.x));
    held.element.style.setProperty("--chat-y", String(held.next.y));
    window.dispatchEvent(new Event(CHAT_MOVED_EVENT));
  };
  const end = (event: PointerEvent<HTMLElement>, cancelled = false): void => {
    const held = press.current;
    if (held === undefined || held.pointer !== event.pointerId) return;
    press.current = undefined;
    if (held.next === undefined) return;
    dragged.current = true;
    if (cancelled) {
      held.element.style.setProperty("--chat-x", String(dock.place.x));
      held.element.style.setProperty("--chat-y", String(dock.place.y));
      window.dispatchEvent(new Event(CHAT_MOVED_EVENT));
    } else dock.onPlaceChange(held.next);
  };
  const nudge = (event: KeyboardEvent<HTMLElement>, element: HTMLElement | null): void => {
    const toward = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, readonly [number, number]>)[event.key];
    if (toward === undefined || element === null || canvas.current === null) return;
    event.preventDefault();
    const step = event.shiftKey ? BIG_STEP : STEP;
    const box = element.getBoundingClientRect();
    const area = canvas.current.getBoundingClientRect();
    const next = placeAt(area, box, box.left - area.left + toward[0] * step, box.top - area.top + toward[1] * step, dock.place);
    // The other axis keeps its place exactly, rather than the place measured back from the box.
    dock.onPlaceChange(toward[0] === 0 ? { x: dock.place.x, y: next.y } : { x: next.x, y: dock.place.y });
  };
  const drags = (element: () => HTMLElement | null) => ({
    onPointerDown: (event: PointerEvent<HTMLElement>) => start(event, element()),
    onPointerMove: move,
    onPointerUp: (event: PointerEvent<HTMLElement>) => end(event),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => end(event, true),
    // A capture lost without a release ends the drag where it is, so a later hover moves nothing.
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => end(event),
  });
  const place = { "--chat-x": dock.place.x, "--chat-y": dock.place.y } as CSSProperties;
  const waiting = minimized && waitsOnHuman(cockpit);

  return (
    <>
      {floating && <div ref={canvas} className="canvas-chat__canvas" aria-hidden="true" />}
      <div ref={frame} className={floating ? "factory-workspace__content canvas-chat" : "factory-workspace__content"} hidden={hidden}
        {...(floating ? { id, role: "region", "aria-label": "Chat with the Agent", style: place, ...(minimized ? { "data-minimized": "true" } : {}) } : {})}>
        {floating && (
          <div className="canvas-chat__bar" {...drags(() => frame.current)}>
            <button type="button" className="canvas-chat__grip" aria-label="Move the chat" title="Drag to move the chat; the arrow keys move it too"
              onKeyDown={(event) => nudge(event, frame.current)}><GripGlyph /></button>
            {views !== undefined && <Suspense fallback={<span className="canvas-chat__title">Chat</span>}><PlanDockViews {...views} /></Suspense>}
            <button type="button" className="canvas-chat__minimize" aria-label="Minimize the chat" title="Minimize the chat" aria-controls={id}
              aria-expanded="true" onClick={() => { focusNext.current = "bubble"; dock.onHiddenChange(true); }}><MinimizeGlyph /></button>
          </div>
        )}
        {children}
      </div>
      {minimized && (
        <button ref={bubble} type="button" className="canvas-chat__bubble" style={place} aria-controls={id} aria-expanded="false"
          aria-label={waiting ? "Open the chat, something waits on you" : "Open the chat"}
          title={waiting ? "Something waits on you. Open the chat, or drag to move it" : "Open the chat, or drag to move it"}
          {...(waiting ? { "data-waiting": "true" } : {})} {...drags(() => bubble.current)}
          onClick={(event) => {
            // The click that ends a drag leaves the chat minimized; Enter and Space, whose clicks count none, always open it.
            const endsDrag = dragged.current && event.detail > 0;
            dragged.current = false;
            if (endsDrag) return;
            focusNext.current = "window";
            dock.onHiddenChange(false);
          }}
          onKeyDown={(event) => nudge(event, bubble.current)}>
          <ChatGlyph />
        </button>
      )}
    </>
  );
}
