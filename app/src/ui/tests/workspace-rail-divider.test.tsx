/** Checks sidebar width limits, keyboard/pointer resizing, and release of the global resize marker. */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { WorkspaceRailDivider } from "../WorkspaceRailDivider.js";
import {
  MAX_WORKSPACE_RAIL_WIDTH,
  availableWorkspaceRailWidth,
} from "../workspace-rail-layout.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;

let root: Root;

/** Mounts the sidebar divider with synchronous animation-frame callbacks. */
const scenarioFixture0 = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
};

/** Unmounts the divider and clears resize state and stubbed globals. */
const scenarioFixture1 = () => {

  act(() => root.unmount());
  container.remove();
  document.body.classList.remove("factory-rail-resizing");
  vi.unstubAllGlobals();
};

/** Renders the sidebar divider and returns the callback used to inspect proposed widths. */
function render(
  width: number,
  onWidth: (width: number) => void = vi.fn(),
): (width: number) => void {

  act(() => {
    root.render(
      <WorkspaceRailDivider
        railWidth={width}
        onRailWidthChange={onWidth}
      />,
    );
  });
  return onWidth;
}

it("UI-157/NFR-MNT-001: workspace-rail-divider scenario", async () => {
  {
    await assertUICase("reserves usable primary content when deriving the maximum", () => {
        expect(availableWorkspaceRailWidth(1_920)).toBe(MAX_WORKSPACE_RAIL_WIDTH);
        expect(availableWorkspaceRailWidth(720)).toBe(300);
        expect(availableWorkspaceRailWidth(480)).toBe(208);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("supports keyboard expansion, contraction, and default reset", () => {
        const onWidth = render(224);
        const separator = container.querySelector<HTMLElement>("[role=separator]")!;

        act(() => separator.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true,
          key: "ArrowRight",
        })));
        expect(onWidth).toHaveBeenCalledWith(248);

        act(() => separator.dispatchEvent(new KeyboardEvent("keydown", {
          bubbles: true,
          key: "ArrowLeft",
        })));
        expect(onWidth).toHaveBeenCalledWith(208);

        act(() => separator.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
        expect(onWidth).toHaveBeenCalledWith(224);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("expands from pointer movement and releases the resize state", () => {
        const onWidth = render(224);
        const separator = container.querySelector<HTMLElement>("[role=separator]")!;

        act(() => separator.dispatchEvent(new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          clientX: 224,
          pointerId: 4,
        })));

        act(() => window.dispatchEvent(new PointerEvent("pointermove", {
          clientX: 344,
          pointerId: 4,
        })));
        expect(onWidth).toHaveBeenCalledWith(344);

        act(() => window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 4 })));
        expect(document.body.classList.contains("factory-rail-resizing")).toBe(false);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }
}, 120_000);
