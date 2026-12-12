/** Keyboard and pointer behavior of the folder picker beside the composer controls. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import ProjectFolderSelector from "../ProjectFolderSelector.js";

it("UI-106/159 keeps the current folder accessible and dismisses without selecting another project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const choose = vi.fn();
  try {
    await act(async () => root.render(<>
      <ProjectFolderSelector projectId="current" projects={[]} commands={{
        readProjectFolder: async () => ({ label: "Current folder" }), openProjectFolder: choose,
      }} />
      <button type="button">Send</button>
    </>));
    const details = container.querySelector("details")!;
    const trigger = details.querySelector("summary")!;
    const option = details.querySelector("button")!;
    expect(document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent).toBe("Current folder");
    trigger.focus();
    trigger.click();
    option.focus();
    expect(details.open).toBe(true);
    option.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    option.focus();
    container.querySelector<HTMLButtonElement>(":scope > button")!.focus();
    expect(details.open).toBe(false);

    trigger.click();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(details.open).toBe(false);
    expect(choose).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
