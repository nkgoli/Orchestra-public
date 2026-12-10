// ADR-406: the chat floating over the Mind map, Design and Plan steps: dragged by its bar or moved with the arrow keys, kept inside
// the canvas, minimized into a bubble that drags and opens it, a dot for what the service projects as waiting on the human, the
// conversation kept mounted throughout, and its place remembered for this viewer.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type { ProjectCockpitProjection } from "@orchestra/schemas/wire";
import { CanvasChat, CHAT_MOVED_EVENT, chatPlace, DEFAULT_CHAT_PLACE, placeAt, waitsOnHuman, type CanvasChatDock, type ChatPlace } from "../CanvasChat.js";
import { useWorkspaceSidebar } from "../use-workspace-sidebar.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: Root;
let originalBox: typeof HTMLElement.prototype.getBoundingClientRect;

/** The canvas the chat floats over, and the window's size: 480 × 240 px of free space to move in. */
const CANVAS = { left: 100, top: 80, width: 1000, height: 700 };
const WINDOW = { width: 488, height: 428 };
const BUBBLE = 52;
const GAP = 16;

const box = (left: number, top: number, width: number, height: number) =>
  ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // Lays the chat out as the styles do: its place across and down the canvas's free space, from the variables it carries.
  originalBox = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("canvas-chat__canvas")) return box(CANVAS.left, CANVAS.top, CANVAS.width, CANVAS.height);
    const size = this.classList.contains("canvas-chat__bubble") ? { width: BUBBLE, height: BUBBLE } : this.classList.contains("canvas-chat") ? WINDOW : undefined;
    if (size === undefined) return box(0, 0, 0, 0);
    const across = Number(this.style.getPropertyValue("--chat-x"));
    const down = Number(this.style.getPropertyValue("--chat-y"));
    return box(CANVAS.left + GAP + (CANVAS.width - size.width - 2 * GAP) * across, CANVAS.top + GAP + (CANVAS.height - size.height - 2 * GAP) * down,
      size.width, size.height);
  };
};

const scenarioFixture1 = () => {
  act(() => root.unmount());
  container.remove();
  HTMLElement.prototype.getBoundingClientRect = originalBox;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};
const fixtures = { before: [scenarioFixture0], after: [scenarioFixture1] };

/** A cockpit with only the fields the bubble's dot reads. */
function cockpit(parts: { readonly waiting?: readonly string[]; readonly questions?: number; readonly item?: Record<string, unknown> } = {}): ProjectCockpitProjection {
  return {
    workHierarchy: { items: [{ id: "task-1", ...parts.item }], plan: { waitingOnYou: parts.waiting ?? [] } },
    agentQuestions: Array.from({ length: parts.questions ?? 0 }, (_, index) => ({ questionId: `question-${index}` })),
  } as unknown as ProjectCockpitProjection;
}

/** The places the chat was moved to, as its owner records them. */
let placed: ChatPlace[] = [];

/** Owns the chat's state as the workspace does, around a message box with a draft. */
function Harness({ floating = true, hidden = false, projection = cockpit(), minimized: startMinimized = false }: {
  readonly floating?: boolean; readonly hidden?: boolean; readonly projection?: ProjectCockpitProjection; readonly minimized?: boolean }) {
  const [place, setPlace] = useState<ChatPlace>(DEFAULT_CHAT_PLACE);
  const [minimized, setMinimized] = useState(startMinimized);
  const dock: CanvasChatDock = { hidden: minimized, onHiddenChange: setMinimized, place, onPlaceChange: (next) => { placed.push(next); setPlace(next); } };
  return <CanvasChat floating={floating} hidden={hidden} dock={dock} cockpit={projection}><textarea aria-label="Message to the Agent" /></CanvasChat>;
}

const frame = () => container.querySelector<HTMLElement>(".factory-workspace__content")!;
const bar = () => container.querySelector<HTMLElement>(".canvas-chat__bar")!;
const bubble = () => container.querySelector<HTMLButtonElement>(".canvas-chat__bubble");
const message = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
const vars = (element: HTMLElement) => [element.style.getPropertyValue("--chat-x"), element.style.getPropertyValue("--chat-y")];

/** Finds a rendered button by its accessible label. */
function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.getAttribute("aria-label") === name);
  if (found === undefined) throw new Error(`Missing button: ${name}`);
  return found;
}

/** A pointer event as a mouse sends it; the main button and one pointer unless a case says otherwise. */
function pointer(target: Element, type: string, x: number, y: number, extra: Record<string, unknown> = {}): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const fields: Record<string, unknown> = { pointerId: 7, pointerType: "mouse", button: 0, clientX: x, clientY: y, ...extra };
  Object.defineProperties(event, Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value }])));
  act(() => { target.dispatchEvent(event); });
  return event;
}

function key(target: Element, name: string, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
}

/** A click as the mouse makes one; Enter and Space on a button make one that counts no clicks. */
function click(target: HTMLElement, detail = 1): void {
  act(() => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })); });
}

/** Counts the chat's moves, as what keeps clear of it hears them. */
function countMoves(): { readonly count: () => number; readonly stop: () => void } {
  let moves = 0;
  const heard = () => { moves += 1; };
  window.addEventListener(CHAT_MOVED_EVENT, heard);
  return { count: () => moves, stop: () => window.removeEventListener(CHAT_MOVED_EVENT, heard) };
}

/** The sidebar's state from inside a rendered component, as the workspace holds it. */
const harness: { sidebar?: ReturnType<typeof useWorkspaceSidebar> } = {};
function SidebarHarness() {
  harness.sidebar = useWorkspaceSidebar("project-1", undefined, undefined);
  return null;
}

/** UI-120/UI-171/UI-172/UI-175/UI-106/UI-157, ADR-406: the chat floats over the three steps. */
export async function verifyCanvasChatContract(): Promise<void> {
  await assertUICase("ADR-406/UI-106: a place is where the chat sits across and down the canvas's free space, kept inside it", () => {
    expect(DEFAULT_CHAT_PLACE).toEqual({ x: 1, y: 1 });
    expect(chatPlace({ x: 0.25, y: 1 })).toEqual({ x: 0.25, y: 1 });
    for (const stored of [null, "1,1", 1, { x: 1 }, { x: "1", y: 0 }, { x: -0.1, y: 0 }, { x: 0, y: 1.5 }, { x: Number.NaN, y: 0 }]) {
      expect(chatPlace(stored)).toBeUndefined();
    }
    const canvas = { width: CANVAS.width, height: CANVAS.height };
    // Half way across and down the free space; past an edge, at that edge.
    expect(placeAt(canvas, WINDOW, GAP + 240, GAP + 120, DEFAULT_CHAT_PLACE)).toEqual({ x: 0.5, y: 0.5 });
    expect(placeAt(canvas, WINDOW, -400, 5_000, DEFAULT_CHAT_PLACE)).toEqual({ x: 0, y: 1 });
    // A canvas narrower than the chat leaves it where it was across, and still moves it down.
    expect(placeAt({ width: 500, height: CANVAS.height }, WINDOW, 0, GAP + 120, { x: 0.3, y: 1 })).toEqual({ x: 0.3, y: 0.5 });
  }, fixtures);

  await assertUICase("ADR-406/UI-157: the dot shows only what the service projects as waiting on the human, counting nothing", () => {
    expect(waitsOnHuman({} as ProjectCockpitProjection)).toBe(false);
    expect(waitsOnHuman(cockpit())).toBe(false);
    expect(waitsOnHuman(cockpit({ waiting: ["Approve Phase 1, or ask for another round"] }))).toBe(true);
    expect(waitsOnHuman(cockpit({ questions: 1 }))).toBe(true);
    expect(waitsOnHuman(cockpit({ item: { takeover: { profileId: "qwen", reason: "Two runs stalled" } } }))).toBe(true);
    expect(waitsOnHuman(cockpit({ item: { recovery: "needsYou" } }))).toBe(true);
    // The human may hand a Task to the Agent, but nothing asks them to.
    expect(waitsOnHuman(cockpit({ item: { agentTakeover: true } }))).toBe(false);
  }, fixtures);

  await assertUICase("ADR-406/UI-171: the window floats over the canvas; its bar drags it within the canvas, and the place is kept once the press ends", () => {
    placed = [];
    const moves = countMoves();
    act(() => root.render(<Harness />));
    // A region at the lower right, with its Move handle and Minimize on the bar, over a canvas that measures the free space.
    expect([frame().className, frame().getAttribute("role"), frame().getAttribute("aria-label"), frame().dataset["minimized"]])
      .toEqual(["factory-workspace__content canvas-chat", "region", "Chat with the Agent", undefined]);
    expect(vars(frame())).toEqual(["1", "1"]);
    expect(container.querySelector(".canvas-chat__canvas")?.getAttribute("aria-hidden")).toBe("true");
    expect(button("Minimize the chat").getAttribute("aria-controls")).toBe(frame().id);
    expect(button("Move the chat").title).toBe("Drag to move the chat; the arrow keys move it too");
    expect(bubble()).toBeNull();
    // A press that hardly moves is not a drag.
    const before = moves.count();
    pointer(bar(), "pointerdown", 700, 350);
    pointer(bar(), "pointermove", 702, 351);
    expect([vars(frame()), moves.count()]).toEqual([["1", "1"], before]);
    // Dragged half way across and down the free space, it follows the pointer and is kept only when the press ends.
    pointer(bar(), "pointermove", 460, 230);
    expect([vars(frame()), placed, moves.count() > before]).toEqual([["0.5", "0.5"], [], true]);
    pointer(bar(), "pointerup", 460, 230);
    expect([placed, vars(frame())]).toEqual([[{ x: 0.5, y: 0.5 }], ["0.5", "0.5"]]);
    // The Move handle drags it too, and it stops at the canvas's edges.
    pointer(button("Move the chat"), "pointerdown", 360, 230);
    pointer(button("Move the chat"), "pointermove", -3_000, -3_000);
    pointer(button("Move the chat"), "pointerup", -3_000, -3_000);
    expect([placed.at(-1), vars(frame())]).toEqual([{ x: 0, y: 0 }, ["0", "0"]]);
    // A cancelled drag puts it back where it was.
    pointer(bar(), "pointerdown", 200, 120);
    pointer(bar(), "pointermove", 700, 500);
    expect(vars(frame())).not.toEqual(["0", "0"]);
    pointer(bar(), "pointercancel", 700, 500);
    expect([vars(frame()), placed.length]).toEqual([["0", "0"], 2]);
    // A capture lost without a release ends the drag where it is, and a later hover moves nothing.
    pointer(bar(), "pointerdown", 200, 120);
    pointer(bar(), "pointermove", 440, 240);
    pointer(bar(), "lostpointercapture", 440, 240);
    pointer(bar(), "pointermove", 900, 600);
    expect([placed.at(-1), vars(frame())]).toEqual([{ x: 0.5, y: 0.5 }, ["0.5", "0.5"]]);
    pointer(button("Move the chat"), "pointerdown", 360, 230);
    pointer(button("Move the chat"), "pointermove", -3_000, -3_000);
    pointer(button("Move the chat"), "pointerup", -3_000, -3_000);
    expect([placed.length, vars(frame())]).toEqual([4, ["0", "0"]]);
    // Minimize keeps its press, another button or another pointer drags nothing.
    pointer(button("Minimize the chat"), "pointerdown", 560, 110);
    pointer(button("Minimize the chat"), "pointermove", 900, 500);
    pointer(bar(), "pointerdown", 200, 120, { button: 2 });
    pointer(bar(), "pointermove", 900, 500, { button: 2 });
    pointer(bar(), "pointerdown", 200, 120);
    pointer(bar(), "pointermove", 900, 500, { pointerId: 8 });
    pointer(bar(), "pointerup", 900, 500, { pointerId: 8 });
    pointer(bar(), "pointerup", 200, 120);
    expect([vars(frame()), placed.length]).toEqual([["0", "0"], 4]);
    moves.stop();
  }, fixtures);

  await assertUICase("ADR-406/UI-172: with the Move handle focused the arrow keys move the window, Shift further, within the canvas", () => {
    placed = [];
    act(() => root.render(<Harness />));
    const handle = button("Move the chat");
    // From the lower right: one step left, then a big step up.
    expect(key(handle, "ArrowLeft").defaultPrevented).toBe(true);
    expect(placed.at(-1)).toEqual({ x: 0.95, y: 1 });
    key(handle, "ArrowUp", true);
    expect([placed.at(-1), vars(frame())]).toEqual([{ x: 0.95, y: 0.5 }, ["0.95", "0.5"]]);
    // It stops at the edge, and other keys are the handle's own.
    key(handle, "ArrowRight");
    key(handle, "ArrowRight");
    expect(placed.at(-1)).toEqual({ x: 1, y: 0.5 });
    expect([key(handle, "Enter").defaultPrevented, placed.length]).toEqual([false, 4]);
  }, fixtures);

  await assertUICase("ADR-406/UI-120: Minimize leaves a bubble that drags, opens the chat where it is, and keeps the conversation and its draft mounted", () => {
    placed = [];
    const moves = countMoves();
    act(() => root.render(<Harness />));
    const conversation = frame();
    const box = message();
    box.value = "A draft for the Agent";
    const before = moves.count();
    button("Minimize the chat").focus();
    click(button("Minimize the chat"));
    // The window is minimized, not removed; the bubble opens it, at the same place, and the keyboard follows to the bubble.
    expect([frame(), frame().dataset["minimized"], message(), message().value]).toEqual([conversation, "true", box, "A draft for the Agent"]);
    expect(document.activeElement).toBe(bubble());
    expect(moves.count()).toBeGreaterThan(before);
    const round = bubble()!;
    expect([round.getAttribute("aria-label"), round.getAttribute("aria-expanded"), round.getAttribute("aria-controls"), round.dataset["waiting"], vars(round)])
      .toEqual(["Open the chat", "false", frame().id, undefined, ["1", "1"]]);
    // Dragged to the upper left, then the click that ends the drag leaves it minimized.
    pointer(round, "pointerdown", 1_050, 730);
    pointer(round, "pointermove", -2_000, -2_000);
    pointer(round, "pointerup", -2_000, -2_000);
    click(round);
    expect([placed, bubble() !== null, frame().dataset["minimized"]]).toEqual([[{ x: 0, y: 0 }], true, "true"]);
    // The arrow keys move it too.
    key(bubble()!, "ArrowDown", true);
    expect(placed.at(-1)).toEqual({ x: 0, y: 120 / (CANVAS.height - BUBBLE - 2 * GAP) });
    // A drag the system cut short leaves no click behind, and Enter still opens the chat.
    pointer(bubble()!, "pointerdown", 130, 230);
    pointer(bubble()!, "pointermove", 600, 400);
    pointer(bubble()!, "pointercancel", 600, 400);
    click(bubble()!, 0);
    expect([bubble(), frame().dataset["minimized"]]).toEqual([null, undefined]);
    click(button("Minimize the chat"));
    // A press that hardly moves is a click: the chat opens where the bubble was, with the same conversation and draft.
    const place = placed.at(-1)!;
    pointer(bubble()!, "pointerdown", 130, 230);
    pointer(bubble()!, "pointermove", 131, 231);
    pointer(bubble()!, "pointerup", 131, 231);
    click(bubble()!);
    expect([bubble(), frame().dataset["minimized"], vars(frame()), frame(), message().value])
      .toEqual([null, undefined, [String(place.x), String(place.y)], conversation, "A draft for the Agent"]);
    // Opened from the bubble, the keyboard goes back to the message box; one that cannot take a message yet leaves it on Minimize.
    expect(document.activeElement).toBe(message());
    message().disabled = true;
    click(button("Minimize the chat"));
    click(bubble()!);
    expect(document.activeElement).toBe(button("Minimize the chat"));
    moves.stop();
  }, fixtures);

  await assertUICase("ADR-406/UI-157: the bubble's dot and label say something waits on the human while the chat is minimized", () => {
    act(() => root.render(<Harness minimized projection={cockpit({ questions: 1 })} />));
    expect([bubble()?.getAttribute("aria-label"), bubble()?.dataset["waiting"], bubble()?.title])
      .toEqual(["Open the chat, something waits on you", "true", "Something waits on you. Open the chat, or drag to move it"]);
    act(() => root.render(<Harness minimized projection={cockpit()} />));
    expect([bubble()?.getAttribute("aria-label"), bubble()?.dataset["waiting"]]).toEqual(["Open the chat", undefined]);
  }, fixtures);

  await assertUICase("ADR-406: outside the three steps the conversation is as it was, the same element with the same draft", () => {
    act(() => root.render(<Harness floating={false} minimized />));
    const conversation = frame();
    message().value = "Keep this";
    // No window, bar, bubble or canvas; a minimized chat shows outside the steps.
    expect([conversation.className, conversation.getAttribute("role"), conversation.getAttribute("style"), conversation.id, conversation.hidden])
      .toEqual(["factory-workspace__content", null, null, "", false]);
    expect([bar(), bubble(), container.querySelector(".canvas-chat__canvas")]).toEqual([null, null, null]);
    // Into a step and out again, the conversation and its draft stay the same; Code mode hides it.
    act(() => root.render(<Harness />));
    expect([frame(), frame().classList.contains("canvas-chat"), message().value]).toEqual([conversation, true, "Keep this"]);
    act(() => root.render(<Harness floating={false} hidden />));
    expect([frame(), frame().hidden, message().value]).toEqual([conversation, true, "Keep this"]);
  }, fixtures);

  await assertUICase("ADR-406/UI-106: the place is remembered for this viewer; a store that fails or holds something else leaves the lower right", () => {
    act(() => root.render(<SidebarHarness />));
    expect(harness.sidebar!.plan.dock.place).toEqual(DEFAULT_CHAT_PLACE);
    act(() => harness.sidebar!.plan.dock.onPlaceChange({ x: 0.25, y: 0.75 }));
    expect([harness.sidebar!.plan.dock.place, window.localStorage.getItem("orchestra.chat.place")]).toEqual([{ x: 0.25, y: 0.75 }, '{"x":0.25,"y":0.75}']);
    // Opened again, the chat is where it was left.
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<SidebarHarness />));
    expect(harness.sidebar!.plan.dock.place).toEqual({ x: 0.25, y: 0.75 });
    for (const stored of ["{not json", '{"x":2,"y":0}', '"lower right"']) {
      window.localStorage.setItem("orchestra.chat.place", stored);
      act(() => root.unmount());
      root = createRoot(container);
      act(() => root.render(<SidebarHarness />));
      expect(harness.sidebar!.plan.dock.place).toEqual(DEFAULT_CHAT_PLACE);
    }
    // A store that cannot be read or written: the lower right, and the chat still moves for this window.
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(<SidebarHarness />));
    expect(harness.sidebar!.plan.dock.place).toEqual(DEFAULT_CHAT_PLACE);
    act(() => harness.sidebar!.plan.dock.onPlaceChange({ x: 0, y: 0 }));
    expect(harness.sidebar!.plan.dock.place).toEqual({ x: 0, y: 0 });
  }, fixtures);

  await assertUICase("ADR-406: minimized lasts while the human moves between the three steps; coming to them from the conversation or Code opens it", () => {
    act(() => root.render(<SidebarHarness />));
    const tab = (next: "chat" | "code" | "map" | "plan" | "design") => act(() => harness.sidebar!.views.onViewChange(next));
    const state = () => [harness.sidebar!.canvasMode, harness.sidebar!.plan.dock.hidden];
    tab("map");
    expect(state()).toEqual([true, false]);
    act(() => harness.sidebar!.plan.dock.onHiddenChange(true));
    tab("design");
    expect(state()).toEqual([true, true]);
    tab("plan");
    expect(state()).toEqual([true, true]);
    // A conversation chosen in the rail opens it and keeps the step.
    act(() => harness.sidebar!.showConversation());
    expect([state(), harness.sidebar!.planActive]).toEqual([[true, false], true]);
    act(() => harness.sidebar!.plan.dock.onHiddenChange(true));
    tab("chat");
    expect(state()[0]).toBe(false);
    tab("map");
    expect(state()).toEqual([true, false]);
    act(() => harness.sidebar!.plan.dock.onHiddenChange(true));
    tab("code");
    expect([harness.sidebar!.chatHidden, state()[0]]).toEqual([true, false]);
    tab("design");
    expect(state()).toEqual([true, false]);
  }, fixtures);
}
