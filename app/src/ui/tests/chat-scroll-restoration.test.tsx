/** Checks bottom following and message-anchor restoration across content growth and navigation, with priority for user scrolling. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { useChatScrollRestoration } from "../use-chat-scroll-restoration.js";
import {
  chatScrollKey, MAX_CHAT_SCROLL_POSITIONS, rememberChatScrollPosition,
  sanitizeChatScrollPositions, type ChatScrollPosition,
} from "../chat-scroll-position.js";
import { assertUICase, assertUICases } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

let positions: Map<string, ChatScrollPosition>;

let layoutReady: boolean;

let rowHeight: number;

let offsets: WeakMap<Element, number>;

const resizes = new Set<FakeResizeObserver>();

const projectKey = chatScrollKey("project-1", "auth-1", "project:chat-1", false);

/** Tracks observed elements; resize callbacks run only when the case explicitly invokes resized(). */
class FakeResizeObserver {
  readonly callback: ResizeObserverCallback;
  readonly observed = new Set<Element>();

  /** Registers this observer so the fixture can deliver resize callbacks and detect leaks. */
  constructor(callback: ResizeObserverCallback) { this.callback = callback; resizes.add(this); }

  /** Adds the target to this observer's tracked elements. */
  observe(element: Element) { this.observed.add(element); }

  /** Removes one observed target. */
  unobserve(element: Element) { this.observed.delete(element); }

  /** Clears targets and removes this observer from the fixture registry. */
  disconnect() { this.observed.clear(); resizes.delete(this); }
}

/** Mounts the scroll-restoration hook on rows with stable anchor identifiers, with Jump to latest while away from them. */
function View({ viewKey, rows }: { viewKey: string; rows: readonly string[] }) {
  const { timeline, awayFromLatest, jumpToLatest } = useChatScrollRestoration({ key: viewKey, positions });
  return <>
    <ol ref={timeline} className="test-timeline">
      {rows.map((id) => <li key={id} data-scroll-anchor={id}>{id}</li>)}
    </ol>
    {awayFromLatest && <button type="button" onClick={jumpToLatest}>Jump to latest</button>}
  </>;
}

/** The Jump to latest button, while it shows. */
const jumpButton = () => container.querySelector<HTMLButtonElement>("button");

/** Renders a selected conversation and returns the timeline element for scroll assertions. */
function render(rows = ["a", "b", "c", "d", "e"], viewKey = projectKey) {

  act(() => root.render(<View key={viewKey} viewKey={viewKey} rows={rows} />));
  return container.querySelector<HTMLOListElement>("ol")!;
}

/** Sets the timeline offset and dispatches its scroll event inside React act. */
function scroll(timeline: HTMLElement, top: number) {

  act(() => {
    timeline.scrollTop = top;
    timeline.dispatchEvent(new Event("scroll"));
  });
}

/** Explicitly delivers resize callbacks after the case changes the simulated layout. */
function resized() {

  act(() => {
    for (const observer of resizes) observer.callback([], observer as unknown as ResizeObserver);
  });
}

/** Installs deterministic row geometry, clamped scroll offsets, and explicit resize observation for the mounted timeline. */
const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  positions = new Map();
  offsets = new WeakMap();
  rowHeight = 100;
  layoutReady = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.className === "test-timeline" && layoutReady ? 120 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.children.length * rowHeight;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function (this: HTMLElement) {
    return offsets.get(this) ?? 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (this: HTMLElement, value: number) {
    offsets.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const index = this.parentElement === null ? 0 : [...this.parentElement.children].indexOf(this);
    const top = this.dataset.scrollAnchor === undefined ? 20 :
      20 + index * rowHeight - (this.parentElement?.scrollTop ?? 0);
    const height = this.dataset.scrollAnchor === undefined ? 120 : rowHeight;
    return { top, bottom: top + height, left: 0, right: 500, x: 0, y: top, width: 500, height, /** Returns the fixture observer's serializable bounds. */ toJSON() {} };
  });
};

/** Unmounts the timeline, verifies all observers disconnected, and restores DOM spies and globals. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  expect(resizes.size).toBe(0);
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};

it("UI-157/NFR-MNT-001: chat-scroll-restoration scenario", async () => {
  {
    await assertUICase("REQ-1: follows arrivals and incremental row growth from the bottom", async () => {
        const timeline = render();
        scroll(timeline, 380);
        await act(async () => { render(["a", "b", "c", "d", "e", "newer"]); });
        expect(timeline.scrollTop).toBe(480);
        rowHeight = 160;
        resized();
        expect(timeline.scrollTop).toBe(840);
        act(() => timeline.dispatchEvent(new Event("scroll")));
        rowHeight = 180;
        resized();
        expect(timeline.scrollTop).toBe(960);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: follows near the bottom but preserves scrollback until the reader returns", async () => {
        const timeline = render();
        scroll(timeline, 350);
        await act(async () => { render(["a", "b", "c", "d", "e", "f"]); });
        expect(timeline.scrollTop).toBe(480);
        scroll(timeline, 135);
        await act(async () => { render(["a", "b", "c", "d", "e", "f", "g"]); });
        rowHeight = 160;
        resized();
        expect(timeline.scrollTop).toBe(135);
        scroll(timeline, 1000);
        rowHeight = 180;
        resized();
        expect(timeline.scrollTop).toBe(1140);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("Away from the newest message, Jump to latest goes back to it and follows arrivals again", async () => {
        const timeline = render();
        scroll(timeline, 380);
        expect(jumpButton()).toBeNull();
        scroll(timeline, 135);
        expect(jumpButton()?.textContent).toBe("Jump to latest");
        // A newer message leaves the reader where they are, and the button stays.
        await act(async () => { render(["a", "b", "c", "d", "e", "f"]); });
        expect([timeline.scrollTop, jumpButton() !== null]).toEqual([135, true]);
        act(() => jumpButton()!.click());
        expect([timeline.scrollTop, jumpButton()]).toEqual([480, null]);
        // Following again: the next arrival stays in view.
        await act(async () => { render(["a", "b", "c", "d", "e", "f", "g"]); });
        expect([timeline.scrollTop, jumpButton()]).toEqual([580, null]);
        expect(positions.get(projectKey)?.scrollTop).toBe(580);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("A smooth jump's own steps keep following and keep the button away", async () => {
        const timeline = render();
        scroll(timeline, 135);
        const smooth = vi.fn();
        Object.defineProperty(timeline, "scrollTo", { configurable: true, value: smooth });
        act(() => jumpButton()!.click());
        expect(smooth).toHaveBeenCalledWith({ top: 500, behavior: "smooth" });
        expect(jumpButton()).toBeNull();
        scroll(timeline, 250);
        expect(jumpButton()).toBeNull();
        // A message arriving during the jump lands in view.
        await act(async () => { render(["a", "b", "c", "d", "e", "f"]); });
        expect([timeline.scrollTop, jumpButton()]).toEqual([480, null]);
        // The reader's own move up afterwards brings the button back.
        scroll(timeline, 100);
        expect(jumpButton()).not.toBeNull();
        // Their wheel during a jump hands control back at once.
        act(() => jumpButton()!.click());
        act(() => timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 })));
        scroll(timeline, 90);
        expect(jumpButton()).not.toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: follows the first arrival into an empty conversation", async () => {
        const timeline = render([]);
        await act(async () => { render(); });
        expect(timeline.scrollTop).toBe(380);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: follows growth after restoring a position still at the bottom", () => {
        scroll(render(), 380);
        act(() => root.render(null));
        const returned = render();
        expect(returned.scrollTop).toBe(380);
        rowHeight = 160;
        resized();
        expect(returned.scrollTop).toBe(680);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: observes nested streaming text even without ResizeObserver", async () => {
        vi.stubGlobal("ResizeObserver", undefined);
        const timeline = render();
        scroll(timeline, 380);
        await act(async () => {
          rowHeight = 160;
          timeline.lastElementChild!.firstChild!.textContent = "Streaming content";
        });
        expect(timeline.scrollTop).toBe(680);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["wheel", "keydown"], "REQ-1: upward %s input wins over growth before a scroll event", (event) => {
        const timeline = render();
        scroll(timeline, 380);
        act(() => timeline.dispatchEvent(event === "wheel"
          ? new WheelEvent("wheel", { deltaY: -100 })
          : new KeyboardEvent("keydown", { key: "PageUp" })));
        rowHeight = 160;
        resized();
        expect(timeline.scrollTop).toBe(380);
        scroll(timeline, 680);
        rowHeight = 180;
        resized();
        expect(timeline.scrollTop).toBe(780);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: clicking at the bottom does not disable follow", () => {
        const timeline = render();
        scroll(timeline, 380);
        act(() => timeline.dispatchEvent(new Event("pointerdown")));
        rowHeight = 160;
        resized();
        expect(timeline.scrollTop).toBe(680);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("REQ-1: preserves a saved offset even just above the bottom", () => {
        scroll(render(), 350);
        act(() => root.render(null));
        expect(render().scrollTop).toBe(350);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("restores the same message and offset after the chat is unmounted", () => {
        const first = render();
        scroll(first, 135);
        expect(positions.get(projectKey)).toEqual({ scrollTop: 135, anchorId: "b", anchorOffset: -35 });

        act(() => root.render(null));
        const returned = render();
        expect(returned).not.toBe(first);
        expect(returned.scrollTop).toBe(135);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps the reading anchor when earlier and newer messages arrive while away", () => {
        scroll(render(), 135);

        act(() => root.render(null));
        const returned = render(["earlier", "a", "b", "c", "d", "e", "newer"]);
        expect(returned.scrollTop).toBe(235);
        expect(returned.querySelector<HTMLElement>('[data-scroll-anchor="b"]')!.getBoundingClientRect().top).toBe(-15);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not jump from the old end to new messages on return", () => {
        scroll(render(), 380);

        act(() => root.render(null));
        expect(render(["a", "b", "c", "d", "e", "newer"]).scrollTop).toBe(380);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("isolates projects, channel identities, authority generations and view filters", () => {
        scroll(render(), 135);
        const alternatives = [
          chatScrollKey("project-2", "auth-1", "project:chat-1", false),
          chatScrollKey("project-1", "auth-1", "thread:task-1", false),
          chatScrollKey("project-1", "auth-2", "project:chat-1", false),
          chatScrollKey("project-1", "auth-1", "project:chat-1", true),
        ];
        for (const key of alternatives) {
          expect(render(undefined, key).scrollTop).toBe(0);
          scroll(container.querySelector("ol")!, 250);
        }
        expect(render().scrollTop).toBe(135);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("preserves an intentionally selected top position", () => {
        const timeline = render();
        scroll(timeline, 135);
        scroll(timeline, 0);

        act(() => root.render(null));
        expect(render().scrollTop).toBe(0);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("clamps a removed anchor's offset to the remaining authorized content", () => {
        scroll(render(), 335);

        act(() => root.render(null));
        expect(render(["a", "b"]).scrollTop).toBe(80);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("restores after lazy layout becomes measurable without overwriting the saved point", () => {
        scroll(render(), 135);

        act(() => root.render(null));
        layoutReady = false;
        const returned = render();
        expect(returned.scrollTop).toBe(0);
        expect(positions.get(projectKey)?.scrollTop).toBe(135);
        layoutReady = true;
        resized();
        expect(returned.scrollTop).toBe(135);
        rowHeight = 160;
        resized();
        expect(returned.scrollTop).toBe(195);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICases(["wheel", "pointerdown", "keydown"], "yields to %s and never pulls the reader back on later resize", (event) => {
        scroll(render(), 135);

        act(() => root.render(null));
        const returned = render();

        act(() => returned.dispatchEvent(new Event(event)));
        scroll(returned, 20);
        rowHeight = 160;
        resized();
        expect(returned.scrollTop).toBe(20);
        expect(positions.get(projectKey)?.scrollTop).toBe(20);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("does not replace the anchor when restoration itself fires a scroll event", () => {
        scroll(render(), 135);
        const before = positions.get(projectKey);

        act(() => root.render(null));
        const returned = render();
        const restored = positions.get(projectKey);

        act(() => returned.dispatchEvent(new Event("scroll")));
        expect(positions.get(projectKey)).toBe(restored);
        expect(restored).toEqual(before);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("restores synchronously when ResizeObserver is unavailable", () => {
        vi.stubGlobal("ResizeObserver", undefined);
        scroll(render(), 135);

        act(() => root.render(null));
        expect(render().scrollTop).toBe(135);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  {
    await assertUICase("keeps the most recently visited conversations within the cache bound", () => {
        for (let index = 0; index < 40; index++) rememberChatScrollPosition(positions, String(index), { scrollTop: index });
        expect(positions.size).toBe(MAX_CHAT_SCROLL_POSITIONS);
        expect(positions.has("0")).toBe(false);
        rememberChatScrollPosition(positions, "16", { scrollTop: 0 });
        rememberChatScrollPosition(positions, "40", { scrollTop: 40 });
        expect(positions.has("16")).toBe(true);
        expect(positions.has("17")).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("retains only bounded coordinates and drops malformed keys and private extra fields", () => {
        expect(sanitizeChatScrollPositions({
          [projectKey]: { scrollTop: 12.5, anchorId: "event-1", anchorOffset: -4, body: "do not store message text" },
          invalid: { scrollTop: 12 },
          [chatScrollKey("p", "auth", "negative", false)]: { scrollTop: -1 },
          [chatScrollKey("p", "auth", "nan", false)]: { scrollTop: NaN },
          [chatScrollKey("p", "auth", "infinite", false)]: { scrollTop: Infinity },
        })).toEqual({ [projectKey]: { scrollTop: 12.5, anchorId: "event-1", anchorOffset: -4 } });
        expect(sanitizeChatScrollPositions(null)).toEqual({});
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
