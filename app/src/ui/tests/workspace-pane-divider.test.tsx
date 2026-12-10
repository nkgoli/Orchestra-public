/** Checks canvas-pane resize bounds, keyboard controls, pointer movement, and resize-state cleanup. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { WorkspacePaneDivider } from "../WorkspacePaneDivider.js";
import {
  MAX_CANVAS_WIDTH,
  availableCanvasWidth,
} from "../workspace-pane-layout.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Mounts a divider fixture and runs animation-frame callbacks immediately for deterministic resize assertions. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal(
    "requestAnimationFrame",
    (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
  );
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
};

/** Unmounts the divider, clears the body resize marker, and restores animation-frame globals. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
  document.body.classList.remove("factory-pane-resizing");
  vi.unstubAllGlobals();
};

/** Renders the divider at a chosen width and exposes the width-change callback to the case. */
function render(
  width: number,
  onWidth: (width: number) => void = vi.fn(),
): {
  readonly onWidth: (width: number) => void;
} {

  act(() => {
    root.render(
      <WorkspacePaneDivider
        canvasWidth={width}
        onCanvasWidthChange={onWidth}
      />,
    );
  });
  return { onWidth };
}

it("UI-157/NFR-MNT-001: workspace-pane-divider scenario", async () => {
  {
    await assertUICase("derives a fluid pane maximum while reserving usable conversation space", () => {
        expect(availableCanvasWidth(1920, 248)).toBe(1252);
        expect(availableCanvasWidth(900, 248)).toBe(300);
        expect(availableCanvasWidth(4000, 248)).toBe(MAX_CANVAS_WIDTH);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("exposes bounded keyboard resizing and a default-width reset", () => {
        const { onWidth } = render(420);
        const separator = container.querySelector<HTMLElement>(
          "[role=separator]",
        )!;

        expect(separator.getAttribute("aria-valuenow")).toBe("420");

        act(() => separator.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true,
          key: "ArrowLeft",
        })));
        expect(onWidth).toHaveBeenCalledWith(444);

        act(() => separator.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true,
          key: "Home",
        })));
        expect(onWidth).toHaveBeenCalledWith(300);

        act(() => separator.dispatchEvent(new MouseEvent("dblclick", {
          bubbles: true,
        })));
        expect(onWidth).toHaveBeenCalledWith(372);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("resizes from pointer movement without polling the layout", () => {
        const { onWidth } = render(420);
        const separator = container.querySelector<HTMLElement>(
          "[role=separator]",
        )!;

        act(() => separator.dispatchEvent(new MouseEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 600,
        })));

        act(() => window.dispatchEvent(new MouseEvent("pointermove", {
          bubbles: true,
          clientX: 550,
        })));
        expect(onWidth).toHaveBeenCalledWith(470);

        act(() => window.dispatchEvent(new MouseEvent("pointerup")));
        expect(document.body.classList.contains("factory-pane-resizing")).toBe(
          false,
        );
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps resizing from the maximized workspace edge", () => {
        const { onWidth } = render(372);
        const separator = container.querySelector<HTMLElement>(
          "[role=separator]",
        )!;
        const workspace = document.createElement("div");
        workspace.className = "factory-workspace";
        const conversation = document.createElement("section");
        conversation.className = "factory-chat";
        container.parentElement?.insertBefore(workspace, container);
        workspace.appendChild(conversation);
        workspace.appendChild(container);
        workspace.getBoundingClientRect = () =>
          ({
            bottom: 1080,
            height: 1080,
            left: 0,
            right: 1920,
            top: 0,
            width: 1920,
            x: 0,
            y: 0,
            toJSON: () => undefined,
          }) as DOMRect;
        conversation.getBoundingClientRect = () =>
          ({
            bottom: 1080,
            height: 1080,
            left: 248,
            right: 1548,
            top: 0,
            width: 1300,
            x: 248,
            y: 0,
            toJSON: () => undefined,
          }) as DOMRect;

        act(() =>
          separator.dispatchEvent(
            new PointerEvent("pointerdown", {
              bubbles: true,
              button: 0,
              clientX: 1548,
              pointerId: 7,
            }),
          ),
        );

        act(() =>
          window.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              clientX: 1320,
              pointerId: 7,
            }),
          ),
        );

        expect(onWidth).toHaveBeenCalledWith(600);

        act(() =>
          window.dispatchEvent(
            new PointerEvent("pointermove", {
              bubbles: true,
              clientX: 100,
              pointerId: 7,
            }),
          ),
        );
        expect(onWidth).toHaveBeenCalledWith(1252);

        act(() =>
          window.dispatchEvent(
            new PointerEvent("pointerup", { pointerId: 7 }),
          ),
        );
        document.body.appendChild(container);
        workspace.remove();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps only the resize separator in the divider gutter", () => {
        render(420);
        expect(container.querySelector("[role=separator]")).not.toBeNull();
        expect(container.querySelector("button")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
